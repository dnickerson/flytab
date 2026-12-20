/**
 * Flight debrief replay: pure data helpers (no DOM, no Leaflet).
 * Works on a FlightPlotsData.parseCsv result: { times (ms, increasing), columns: {name: Float64Array} }.
 * Needs the global FlightPlotsData (flight-plots-data.js loads first). File contents are untrusted
 * numbers only; nothing here touches live data sources.
 */
class FlightReplayData {
    static FROZEN_MS = 5000;
    static FROZEN_MIN_KT = 30;
    static MAX_JUMP_KT = 400;
    static MAX_DRAW_POINTS = 3000;

    static _usable(lat, lon) {
        return Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0);
    }

    /** Great-circle distance in nautical miles (haversine). */
    static _distNm(lat1, lon1, lat2, lon2) {
        const r = Math.PI / 180;
        const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
        return 3440.065 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
    }

    /**
     * { segments }: increasing lists of row indices with a usable position. A break (new segment)
     * is: a step of more than GAP_MS between rows; a row without a usable position (not finite, or
     * lat and lon both 0); a frozen position (lat/lon unchanged for more than FROZEN_MS while
     * speed_kts > FROZEN_MIN_KT - rows after the first FROZEN_MS of the stretch are left out;
     * unknown speed is not above the limit); a step implying more than MAX_JUMP_KT.
     */
    static track(data) {
        const lat = data.columns.latitude, lon = data.columns.longitude, gs = data.columns.speed_kts;
        const segments = [];
        if (!lat || !lon) return { segments };
        const times = data.times;
        let seg = null, anchor = -1;
        const close = () => { seg = null; };
        for (let i = 0; i < times.length; i++) {
            if (!FlightReplayData._usable(lat[i], lon[i])) { close(); anchor = -1; continue; }
            if (i > 0 && times[i] - times[i - 1] > FlightPlotsData.GAP_MS) { close(); anchor = -1; }
            if (seg && FlightReplayData._distNm(lat[i - 1], lon[i - 1], lat[i], lon[i])
                / ((times[i] - times[i - 1]) / 3600000) > FlightReplayData.MAX_JUMP_KT) {
                close(); anchor = -1;
            }
            if (anchor >= 0 && lat[i] === lat[anchor] && lon[i] === lon[anchor]) {
                if (times[i] - times[anchor] > FlightReplayData.FROZEN_MS && gs && gs[i] > FlightReplayData.FROZEN_MIN_KT) {
                    close();   // frozen: leave the row out, break the track
                    continue;
                }
            } else {
                anchor = i;
            }
            if (!seg) { seg = []; segments.push(seg); }
            seg.push(i);
        }
        return { segments };
    }

    static hasPosition(data) {
        return FlightReplayData.track(data).segments.some((s) => s.length >= 2);
    }

    /** At most max indices: first and last kept, the rest evenly strided. */
    static decimate(segment, max) {
        const n = segment.length;
        if (n <= max) return segment;
        if (max < 2) return [segment[0]];
        const out = new Array(max);
        for (let k = 0; k < max; k++) out[k] = segment[Math.round(k * (n - 1) / (max - 1))];
        return out;
    }

    static _finiteOrNull(v) { return Number.isFinite(v) ? v : null; }

    /** { idx, lat, lon, course, noFix } at ms; noFix rows hold the last good position. */
    static positionAt(data, trackObj, ms) {
        const segs = trackObj.segments;
        if (!segs.length) return { idx: -1, lat: null, lon: null, course: null, noFix: true };
        const idx = FlightPlotsData.indexAt(data.times, ms);
        const times = data.times;
        let inSeg = segs.some((s) => idx >= s[0] && idx <= s[s.length - 1]);
        let bound = idx - 1;   // last row eligible as the held position
        const lo = times[idx] <= ms ? idx : idx - 1;   // last row at or before ms
        if (lo >= 0 && lo + 1 < times.length && times[lo] < ms && ms < times[lo + 1]
            && times[lo + 1] - times[lo] > FlightPlotsData.GAP_MS) {
            inSeg = false;   // inside a time gap: no fix, hold the row before it
            bound = lo;
        }
        let row = idx;
        if (!inSeg) {
            row = segs[0][0];   // none before ms: the first segment row
            for (const s of segs) for (const r of s) if (r <= bound) row = r;   // else the last one before
        }
        const course = data.columns.course ? FlightReplayData._finiteOrNull(data.columns.course[row]) : null;
        return { idx, lat: data.columns.latitude[row], lon: data.columns.longitude[row], course, noFix: !inSeg };
    }

    /** Playback clock: ms + wallMs * speed; a gap over GAP_MS is crossed, not waited out; { ms, ended }. */
    static advance(data, ms, wallMs, speed) {
        const times = data.times;
        if (!times.length) return { ms, ended: true };
        const last = times[times.length - 1];
        let next = ms + wallMs * speed;
        if (next >= last) return { ms: last, ended: true };
        const i = FlightPlotsData.indexAt(times, next);
        const lo = times[i] <= next ? i : i - 1;   // last row at or before next
        if (lo >= 0 && lo + 1 < times.length && times[lo] < next && times[lo + 1] - times[lo] > FlightPlotsData.GAP_MS) {
            next = times[lo + 1];
        }
        return { ms: next, ended: false };
    }

    /** The bar's numbers at row idx; null when blank or the column is missing. */
    static barValues(data, idx) {
        const c = data.columns;
        const at = (name) => (c[name] ? FlightReplayData._finiteOrNull(c[name][idx]) : null);
        let maxCht = { value: null, cyl: null };
        for (let k = 1; k <= 4; k++) {
            const v = at('CHT ' + k);
            if (v != null && (maxCht.value == null || v > maxCht.value)) maxCht = { value: v, cyl: k };
        }
        const cht = [1, 2, 3, 4].map((k) => at('CHT ' + k));
        const egt = [1, 2, 3, 4].map((k) => at('EGT ' + k));   // 0 stays 0: the recorder writes 0 for an unfitted probe
        let maxEgt = { value: null, cyl: null };
        egt.forEach((v, i) => { if (v != null && (maxEgt.value == null || v > maxEgt.value)) maxEgt = { value: v, cyl: i + 1 }; });
        return {
            zulu: FlightPlotsData.formatZulu(data.times[idx]),
            altFt: at('altitude_ft'), gsKt: at('speed_kts'), rpm: at('RPM'), mp: at('MP'), ff: at('Fuel Flow'),
            maxCht, cht, egt, maxEgt, pctPwr: at('Final_Percent_Power'),
            mixture: FlightReplayData.MIXTURE[data.text?.Operating_Condition?.[idx]] ?? null
        };
    }

    /**
     * The Pi's recorded Operating_Condition as the bar shows it. The Pi estimates it each second from fuel
     * flow against the flow expected at best power / best economy for the MP and RPM (engine_monitor.py
     * calculate_power_and_mode); it is not a measured EGT peak. Anything else ('', '---') shows nothing.
     */
    static MIXTURE = Object.freeze({ LEAN: 'LOP', RICH: 'ROP', PEAK: 'PEAK' });
}
