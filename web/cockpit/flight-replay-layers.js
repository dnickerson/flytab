/**
 * Flight debrief replay: recorded traffic, ADS-B radar and METARs (pure; no DOM, Leaflet or fetch).
 * Parses the lines of a flight's *_traffic.ndjson / *_weather.ndjson files and answers "what was
 * in effect at replay moment ms". File contents are untrusted: every field is validated here.
 * Needs the globals FlightReplayData (_distNm) and FisbNexrad (REGIONAL_HOLD_MS, CONUS_HOLD_MS,
 * _productOf) at call time.
 */
class FlightReplayLayers {
    static TRAFFIC_MAX_AGE_MS = 15000;
    static WEATHER_MAX_BYTES = 120 * 1048576;
    static TRAFFIC_MAX_BYTES = 40 * 1048576;
    static STALL_MS = 15000;

    static BASE = 'http://localhost:9090/flights/';

    /** Companion file names for a CSV name, or null if the name is not a plain accepted CSV name. */
    static companionNames(csvName) {
        if (typeof csvName !== 'string' || !/^[A-Za-z0-9_-]+\.csv$/.test(csvName)) return null;
        const stem = csvName.slice(0, -4);
        return { traffic: stem + '_traffic.ndjson', weather: stem + '_weather.ndjson' };
    }

    // A companion file that kept its start-time name is accepted when that name time lies from 3 minutes
    // before to 30 seconds after the flight's first recorded time.
    static FALLBACK_BEFORE_MS = 180000;
    static FALLBACK_AFTER_MS = 30000;

    /** Epoch ms (UTC) of a YYYYMMDD_HHMMZ_<kind>.ndjson name, or null for any other name, kind or an invalid date/time. */
    static timeNamedMs(name, kind) {
        if (typeof name !== 'string' || (kind !== 'weather' && kind !== 'traffic')) return null;
        const m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})Z_(weather|traffic)\.ndjson$/.exec(name);
        if (!m || m[6] !== kind) return null;
        const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
        if (mo < 1 || mo > 12 || h > 23 || mi > 59) return null;
        const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
        const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
        if (d < 1 || d > days) return null;
        const t = new Date(0);
        t.setUTCFullYear(y, mo - 1, d);   // not Date.UTC: it maps years 0-99 to 1900-1999
        t.setUTCHours(h, mi, 0, 0);
        return t.getTime();
    }

    /**
     * Which file to load for one kind. The exact companion name wins when listed; otherwise the time-named file
     * of that kind nearest to startMs inside the fallback window (a tie: the earlier); otherwise the exact name
     * (it loads as none). Returns { name, matched: 'exact' | 'time' | null }; never 'time' without a finite startMs.
     */
    static pickCompanion(logNames, csvName, kind, startMs) {
        const names = FlightReplayLayers.companionNames(csvName);
        const exact = names && (kind === 'weather' || kind === 'traffic') ? names[kind] : null;
        const list = Array.isArray(logNames) ? logNames : [];
        if (exact && list.includes(exact)) return { name: exact, matched: 'exact' };
        if (!exact || !Number.isFinite(startMs)) return { name: exact, matched: null };
        let best = null, bestT = 0, bestDist = Infinity;
        for (const n of list) {
            const t = FlightReplayLayers.timeNamedMs(n, kind);
            if (t === null) continue;
            const off = t - startMs;
            if (off < -FlightReplayLayers.FALLBACK_BEFORE_MS || off > FlightReplayLayers.FALLBACK_AFTER_MS) continue;
            const dist = Math.abs(off);
            if (dist < bestDist || (dist === bestDist && t < bestT)) { best = n; bestT = t; bestDist = dist; }
        }
        return best !== null ? { name: best, matched: 'time' } : { name: exact, matched: null };
    }

    /**
     * Names of the weather/traffic files on the tablet (TileServer GET /flights/logs), or null when the listing
     * fails, stalls for stallMs or is aborted. Never throws.
     */
    static async listLogs({ signal, stallMs } = {}) {
        if (signal && signal.aborted) return null;
        const ms = Number.isFinite(stallMs) && stallMs > 0 ? stallMs : FlightReplayLayers.STALL_MS;
        const ac = new AbortController();
        let timer = null;
        let onAbort = null;
        try {
            // Resolves 'stop' on stall or abort; the listing request is then aborted too.
            const stopP = new Promise((r) => {
                timer = setTimeout(() => r('stop'), ms);
                if (signal) {
                    onAbort = () => r('stop');
                    signal.addEventListener('abort', onAbort, { once: true });
                }
            });
            const work = (async () => {
                const res = await fetch(FlightReplayLayers.BASE + 'logs', { signal: ac.signal, cache: 'no-store' });
                if (!res || !res.ok) return null;
                const list = await res.json();
                if (!Array.isArray(list)) return null;
                return list.map((f) => (f && typeof f === 'object' ? f.name : undefined))
                    // Matches flight-upload.js; fetch URLs are limited by companionNames / timeNamedMs, not by this filter.
                    .filter((n) => typeof n === 'string' && !n.includes('..')
                        && /^[A-Za-z0-9_.-]+_(weather|traffic)\.ndjson$/.test(n));
            })();
            work.catch(() => {});   // a request that lost the race to stopP may still reject later
            const got = await Promise.race([work, stopP]);
            if (got === 'stop') { try { ac.abort(); } catch (_) { /* ignore */ } return null; }
            return got;
        } catch (_) {
            try { ac.abort(); } catch (_e) { /* ignore */ }
            return null;
        } finally {
            clearTimeout(timer);
            if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        }
    }

    static _log(msg) {
        try { if (typeof DiagLog !== 'undefined') DiagLog.log('debrief', msg); } catch (_) { /* logging must not fail a load */ }
    }

    /**
     * Streams url line by line into onLine. Resolves { status: 'ok' | 'part' | 'none', bytes }; never throws.
     * 'part' = stopped early (size cap, stall, abort): what was read is kept. A trailing fragment cut off by
     * an early stop is not delivered. 'none' = no response (404, network error).
     */
    static async streamLines(url, { maxBytes, stallMs, signal, onLine }) {
        let bytes = 0;
        let reader = null;
        const timers = new Set();
        try {
            if (signal && signal.aborted) return { status: 'part', bytes };
            const res = await fetch(url, signal ? { signal } : undefined);
            if (!res || !res.ok || !res.body) return { status: 'none', bytes };
            const len = Number(res.headers && res.headers.get('content-length'));
            if (Number.isFinite(len) && len > maxBytes) {
                FlightReplayLayers._log(`${url}: Content-Length ${len} is over the ${maxBytes} byte cap, reading the first part only`);
            }
            reader = res.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            let aborted = false;
            let onAbort = null;
            let status = 'ok';
            let ended = false;   // set once the loop and the trailing line are done without a throw
            if (signal) {
                // Abort cancels the reader, so a pending read() resolves done; the checks below then report
                // 'part'. No promise is raced against the abort: one long-lived abort promise in every race
                // kept each read's chunk reachable until the load ended (the byte caps bounded nothing).
                onAbort = () => {
                    aborted = true;
                    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) { /* ignore */ }
                };
                signal.addEventListener('abort', onAbort, { once: true });
                if (signal.aborted) onAbort();
            }
            try {
                for (;;) {
                    let timer;
                    const stallP = new Promise((r) => { timer = setTimeout(() => r('stall'), stallMs); timers.add(timer); });
                    const got = await Promise.race([reader.read(), stallP]);
                    clearTimeout(timer); timers.delete(timer);
                    if (got === 'stall' || aborted || (signal && signal.aborted)) { status = 'part'; break; }
                    if (got.done) break;
                    bytes += got.value.length;
                    buf += dec.decode(got.value, { stream: true });
                    let nl;
                    while ((nl = buf.indexOf('\n')) >= 0) {
                        const line = buf.slice(0, nl);
                        buf = buf.slice(nl + 1);
                        if (line.trim()) onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
                        if (signal && signal.aborted) break;
                    }
                    if (signal && signal.aborted) { status = 'part'; break; }
                    if (bytes > maxBytes) { status = 'part'; break; }
                    await new Promise((r) => setTimeout(r, 0));
                    if (signal && signal.aborted) { status = 'part'; break; }
                }
                if (status === 'ok') {
                    buf += dec.decode();
                    const last = buf.endsWith('\r') ? buf.slice(0, -1) : buf;
                    if (last.trim()) onLine(last);
                }
                ended = true;
            } finally {
                if (signal && onAbort) signal.removeEventListener('abort', onAbort);
                // An early stop, or a throw (onLine, decode): release the stream.
                if (status !== 'ok' || !ended) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch (_) { /* ignore */ } }
            }
            return { status, bytes };
        } catch (e) {
            if (signal && signal.aborted) return { status: 'part', bytes };
            FlightReplayLayers._log(`${url}: read failed: ${e && e.message}`);
            return { status: bytes > 0 ? 'part' : 'none', bytes };
        } finally {
            for (const t of timers) clearTimeout(t);
        }
    }

    /**
     * Loads both companion files of a flight at once. Resolves { traffic, weather, status }; never rejects.
     * onStatus(kind, status) fires per file when it ends. With a finite startMs (epoch ms of the flight's first
     * recorded time) a kind whose exact companion name is not on the tablet falls back to a time-named file
     * (pickCompanion); without one, or when the listing fails, the exact names are used.
     */
    static async load(csvName, { signal, onStatus, startMs } = {}) {
        const w = FlightReplayLayers.newWeather();
        const out = { traffic: [], weather: w, status: { traffic: 'none', weather: 'none' } };
        const names = FlightReplayLayers.companionNames(csvName);
        if (!names) return out;
        const done = (kind, status, bytes, extra) => {
            out.status[kind] = status;
            FlightReplayLayers._log(`${kind}: ${status}, ${bytes} bytes${extra || ''}`);
            try { if (onStatus) onStatus(kind, status); } catch (_) { /* a listener must not fail a load */ }
        };
        if (Number.isFinite(startMs)) {
            const logs = await FlightReplayLayers.listLogs({ signal, stallMs: FlightReplayLayers.STALL_MS });
            if (signal && signal.aborted) {
                done('traffic', 'none', 0, ', aborted before reading');
                done('weather', 'none', 0, ', aborted before reading');
                return out;
            }
            if (!logs) FlightReplayLayers._log('file list unavailable, using route names');
            if (logs) {
                for (const kind of ['traffic', 'weather']) {
                    const p = FlightReplayLayers.pickCompanion(logs, csvName, kind, startMs);
                    if (p.matched !== 'time') continue;
                    FlightReplayLayers._log(`${kind}: ${names[kind]} not on the tablet, using ${p.name} (start-time name)`);
                    names[kind] = p.name;
                }
            }
        }
        let tBad = 0;
        const snaps = [];
        const loadTraffic = async () => {
            try {
                const r = await FlightReplayLayers.streamLines(FlightReplayLayers.BASE + names.traffic, {
                    maxBytes: FlightReplayLayers.TRAFFIC_MAX_BYTES, stallMs: FlightReplayLayers.STALL_MS, signal,
                    onLine: (l) => { const s = FlightReplayLayers.parseTrafficLine(l); if (s) snaps.push(s); else tBad++; },
                });
                out.traffic = snaps.map((s, i) => [s, i]).sort((a, b) => a[0].ms - b[0].ms || a[1] - b[1]).map((p) => p[0]);
                done('traffic', r.status === 'ok' && !snaps.length ? 'none' : r.status, r.bytes, `, ${tBad} bad lines`);
            } catch (e) {
                out.traffic = [];
                done('traffic', 'none', 0, `, error: ${e && e.message}`);
            }
        };
        let wBytes = 0;
        const loadWeather = async () => {
            try {
                const r = await FlightReplayLayers.streamLines(FlightReplayLayers.BASE + names.weather, {
                    maxBytes: FlightReplayLayers.WEATHER_MAX_BYTES, stallMs: FlightReplayLayers.STALL_MS, signal,
                    onLine: (l) => FlightReplayLayers.addWeatherLine(w, l),
                });
                wBytes = r.bytes;
                FlightReplayLayers.finishWeather(w);
                const empty = !w.radar.length && !w.metars.size;
                out.status.weather = r.status === 'ok' && empty ? 'none' : r.status;
            } catch (e) {
                out.status.weather = 'none';
                FlightReplayLayers._log(`weather: error: ${e && e.message}`);
            }
        };
        await Promise.all([loadTraffic(), loadWeather()]);
        // Drift indicator only (not a correction): weather t0 against the first traffic snapshot time.
        let drift = '';
        if (w.t0 !== null && out.traffic.length) drift = `, t0-first-traffic ${w.t0 * 1000 - out.traffic[0].ms} ms`;
        done('weather', out.status.weather, wBytes, `, ${w.bad} bad lines${drift}`);
        return out;
    }

    static _CATS = ['VFR', 'MVFR', 'IFR', 'LIFR'];
    static _DECODED = ['wind_dir', 'wind_speed', 'wind_gust', 'wind_variable', 'visibility_sm',
        'visibility_plus', 'ceiling_ft', 'temp_c', 'dewpoint_c', 'altimeter', 'cb_skies', 'observed_at'];

    /** One traffic snapshot line -> { ms, targets } or null. */
    static parseTrafficLine(line) {
        let o;
        try { o = JSON.parse(line); } catch (_) { return null; }
        if (!o || typeof o !== 'object' || typeof o.ts !== 'number' || !Number.isFinite(o.ts)) return null;
        const targets = [];
        if (Array.isArray(o.targets)) {
            for (const t of o.targets) {
                if (!t || typeof t !== 'object') continue;
                if (typeof t.icao !== 'string' || !/^[0-9A-F]{6}$/i.test(t.icao)) continue;
                if (typeof t.lat !== 'number' || typeof t.lon !== 'number'
                    || !Number.isFinite(t.lat) || !Number.isFinite(t.lon)) continue;
                const cs = typeof t.cs === 'string' && /^[A-Z0-9-]{1,8}$/i.test(t.cs.trim()) ? t.cs.trim() : '';
                const hdg = (typeof t.hdg === 'number' && Number.isFinite(t.hdg)) ? ((t.hdg % 360) + 360) % 360 : 0;
                const altFt = (typeof t.altFt === 'number' && Number.isFinite(t.altFt) && t.altFt !== 0) ? t.altFt : null;
                targets.push({ icao: t.icao, cs, lat: t.lat, lon: t.lon, altFt, hdg });
            }
        }
        return { ms: o.ts, targets };
    }

    static newWeather() {
        return { t0: null, radar: [], metars: new Map(), seen: new Set(), bad: 0 };
    }

    /** A string of at most max characters, else null. */
    static _str(v, max) { return typeof v === 'string' && v.length <= max ? v : null; }

    /** One recorded METAR field coerced by type: finite number, boolean, short string, or capped cb_skies. */
    static _field(k, v) {
        if (k === 'cb_skies') {
            if (!Array.isArray(v)) return null;
            const out = [];
            for (const s of v.slice(0, 10)) {
                if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
                out.push({ coverage: FlightReplayLayers._str(s.coverage, 16),
                    height_ft: FlightReplayLayers._num(s.height_ft) ? s.height_ft : null,
                    type: FlightReplayLayers._str(s.type, 16) });
            }
            return out;
        }
        if (FlightReplayLayers._num(v) || typeof v === 'boolean') return v;
        return FlightReplayLayers._str(v, 64);
    }

    static _num(v) { return typeof v === 'number' && Number.isFinite(v); }

    /** Adds one weather-file line to w. */
    static addWeatherLine(w, line) {
        const isNexrad = line.includes('"type":"nexrad"');
        const isMetar = !isNexrad && line.includes('"type":"metar"');
        const isHeader = !isNexrad && !isMetar && line.includes('"version"');
        if (!isNexrad && !isMetar && !isHeader) {
            // Other types (notam, pirep, ...) are ignored unparsed. A truncated line is not
            // recognisable by type, so it only counts as bad when it looks like a cut-off object.
            const s = line.trim();
            if (s && !(s.startsWith('{') && s.endsWith('}'))) w.bad++;
            return;
        }
        let o;
        try { o = JSON.parse(line); } catch (_) { w.bad++; return; }
        if (!o || typeof o !== 'object') { w.bad++; return; }
        if (isHeader) {
            if (o.version === undefined) return; // another type that merely mentions "version"
            if (FlightReplayLayers._num(o.t0)) w.t0 = o.t0; else w.bad++;
            return;
        }
        if (w.t0 === null || !FlightReplayLayers._num(o.t)) { w.bad++; return; }
        const ms = (w.t0 + o.t) * 1000;
        if (isNexrad) {
            if (!Array.isArray(o.blocks)) return;
            const blocks = [];
            for (const b of o.blocks) {
                if (!b || typeof b !== 'object' || !Array.isArray(b.intensity) || b.intensity.length !== 128) continue;
                const nums = [b.lat, b.lon, b.h, b.w, b.radarType, b.scale];
                if (!nums.every(FlightReplayLayers._num) || !(b.h > 0) || !(b.w > 0)) continue;
                if (!b.intensity.every(FlightReplayLayers._num)) continue;
                blocks.push({ latN: b.lat, lonW: b.lon, height: b.h, width: b.w,
                    intensity: Uint8Array.from(b.intensity), radarType: b.radarType, scale: b.scale, received_at: ms });
            }
            if (blocks.length) w.radar.push({ ms, blocks });
            return;
        }
        // metar
        if (typeof o.icao !== 'string' || !/^[A-Z0-9]{3,4}$/.test(o.icao)) return;
        const obs = FlightReplayLayers._str(o.observed_at, 64);
        const raw = typeof o.raw === 'string' ? o.raw.slice(0, 1000) : '';
        // Dedupe on the observation time; without one (the recorder writes null) on the raw text.
        const key = o.icao + '|' + (obs !== null && obs !== '' ? 'o:' + obs : 'r:' + raw);
        if (w.seen.has(key)) return;
        w.seen.add(key);
        const cat = FlightReplayLayers._CATS.includes(o.cat) ? o.cat : null;
        const src = (o.decoded && typeof o.decoded === 'object' && !Array.isArray(o.decoded)) ? o.decoded : o;
        const decoded = {};
        for (const k of FlightReplayLayers._DECODED) decoded[k] = FlightReplayLayers._field(k, src[k] !== undefined ? src[k] : o[k]);
        decoded.observed_at = obs;
        decoded.flight_category = cat;
        const rec = { ms, icao: o.icao, raw, observedAt: obs, cat, decoded };
        let arr = w.metars.get(o.icao);
        if (!arr) { arr = []; w.metars.set(o.icao, arr); }
        let i = arr.length;
        while (i > 0 && arr[i - 1].ms > ms) i--;
        arr.splice(i, 0, rec);
    }

    /** Sorts the radar records by ms (stable). */
    static finishWeather(w) {
        w.radar = w.radar.map((r, i) => [r, i]).sort((a, b) => a[0].ms - b[0].ms || a[1] - b[1]).map((p) => p[0]);
        return w;
    }

    /** Targets of the latest snapshot at or before ms, if no older than TRAFFIC_MAX_AGE_MS. */
    static trafficAt(snaps, ms) {
        let lo = 0, hi = snaps.length - 1, found = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (snaps[mid].ms <= ms) { found = mid; lo = mid + 1; } else hi = mid - 1;
        }
        if (found < 0 || ms - snaps[found].ms > FlightReplayLayers.TRAFFIC_MAX_AGE_MS) return [];
        return snaps[found].targets;
    }

    /** Colour and label per target, as the live map does (CockpitMap._trafficColor / _updateTraffic). */
    static styleTraffic(targets, own, band) {
        const ownAlt = own && FlightReplayLayers._num(own.altFt) && own.altFt > 0 ? own.altFt : null;
        const hasPos = own && FlightReplayLayers._num(own.lat) && FlightReplayLayers._num(own.lon);
        const above = band && FlightReplayLayers._num(band.maxAboveAlt) ? band.maxAboveAlt : Infinity;
        const below = band && FlightReplayLayers._num(band.maxBelowAlt) ? band.maxBelowAlt : Infinity;
        const out = [];
        for (const t of targets) {
            let color = '#ffffff', altLabel = '';
            if (ownAlt !== null && t.altFt !== null) {
                const d = t.altFt - ownAlt;
                if (d > above || d < -below) continue;
                altLabel = (d >= 0 ? '+' : '') + Math.round(d);
                if (hasPos) {
                    const dist = FlightReplayData._distNm(own.lat, own.lon, t.lat, t.lon);
                    const ad = Math.abs(d);
                    if (dist <= 1 && ad <= 500) color = '#ff4444';
                    else if (dist <= 3 && ad <= 1000) color = '#ffaa00';
                }
            }
            out.push({ icao: t.icao, cs: t.cs, lat: t.lat, lon: t.lon, hdg: t.hdg, color, altLabel });
        }
        return out;
    }

    /** The latest METAR for icao received at or before ms, or null. */
    static metarAt(w, icao, ms) {
        const arr = w.metars.get(icao);
        if (!arr) return null;
        let lo = 0, hi = arr.length - 1, found = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (arr[mid].ms <= ms) { found = mid; lo = mid + 1; } else hi = mid - 1;
        }
        return found < 0 ? null : arr[found];
    }

    /** icao -> cat for every station with a report in effect at ms and a known category. */
    static stationCats(w, ms) {
        const m = new Map();
        for (const icao of w.metars.keys()) {
            const r = FlightReplayLayers.metarAt(w, icao, ms);
            if (r && r.cat) m.set(icao, r.cat);
        }
        return m;
    }
}

/** The radar block set in effect at a moment, built incrementally and rebuilt on a backward seek. */
class FlightReplayRadar {
    constructor(records) {
        this._records = records;
        this._idx = 0;
        this._lastMs = -Infinity;
        this._map = new Map(); // key -> block
    }

    at(ms) {
        if (!Number.isFinite(ms)) return { blocks: this._map, changed: false };
        let changed = false;
        if (ms < this._lastMs) {
            // A backward seek rebuilds from the start; clearing a non-empty map is a change even when no
            // record applies yet (a seek to before the first record).
            if (this._map.size) changed = true;
            this._idx = 0; this._map = new Map();
        }
        this._lastMs = ms;
        while (this._idx < this._records.length && this._records[this._idx].ms <= ms) {
            for (const b of this._records[this._idx].blocks) {
                this._map.set(`${FisbNexrad._productOf(b)},${b.latN},${b.lonW}`, b);
            }
            this._idx++;
            changed = true;
        }
        for (const [k, b] of this._map) {
            const hold = k.startsWith('conus,') ? FisbNexrad.CONUS_HOLD_MS : FisbNexrad.REGIONAL_HOLD_MS;
            if (ms - b.received_at > hold) { this._map.delete(k); changed = true; }
        }
        return { blocks: this._map, changed };
    }
}
