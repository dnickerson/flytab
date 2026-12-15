/**
 * FlightNormalStore / FlightNormalCache: an IndexedDB cache of one small summary per flight
 * recording (sums, cruise sums, 60 s series), so the Flight Data page can fit "normal" and mark
 * stretches without re-reading every CSV. Own database ('flytab-flight-normal'); never touches
 * 'flypi-flights'. Recording text is dropped right after FlightNormal.summarize.
 */
class FlightNormalStore {
    static DB_NAME = 'flytab-flight-normal';
    static STORE = 'recordings';
    static DB_VERSION = FlightNormal.FEATURE_VERSION;

    /**
     * A transaction that has not completed after this long is aborted and rejected, so a stuck
     * IndexedDB (CLAUDE.md "IDB transaction hang") fails the cache run instead of leaving the page
     * on "Learning normal…" until restart. Generous: getAll of every record must never hit it.
     */
    static TX_TIMEOUT_MS = 30000;

    /** A version change (a FEATURE_VERSION bump) deletes and recreates the store. */
    constructor(version = FlightNormalStore.DB_VERSION, txTimeoutMs = FlightNormalStore.TX_TIMEOUT_MS) {
        this._version = version;
        this._txTimeoutMs = txTimeoutMs;
        this._db = null;
    }

    open() {
        return new Promise((resolve, reject) => {
            if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
            let req;
            try { req = indexedDB.open(FlightNormalStore.DB_NAME, this._version); } catch (e) { reject(e); return; }
            req.onupgradeneeded = () => {
                const db = req.result;
                if (db.objectStoreNames.contains(FlightNormalStore.STORE)) db.deleteObjectStore(FlightNormalStore.STORE);
                db.createObjectStore(FlightNormalStore.STORE, { keyPath: 'name' });
            };
            req.onsuccess = () => {
                const db = this._db = req.result;
                // Let a newer or older build (or a delete) take the database: close, don't block it.
                db.onversionchange = () => { db.close(); if (this._db === db) this._db = null; };
                resolve();
            };
            req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
            req.onblocked = () => reject(new Error('IndexedDB open blocked'));
        });
    }

    _tx(mode, fn) {
        return new Promise((resolve, reject) => {
            if (!this._db) { reject(new Error('store not open')); return; }
            let timer = null;
            const done = (f) => (v) => { clearTimeout(timer); f(v); };
            const tx = this._db.transaction(FlightNormalStore.STORE, mode);
            const req = fn(tx.objectStore(FlightNormalStore.STORE));
            tx.oncomplete = done(() => resolve(req ? req.result : undefined));
            tx.onerror = done(() => reject(tx.error || new Error('IndexedDB transaction failed')));
            tx.onabort = done(() => reject(tx.error || new Error('IndexedDB transaction aborted')));
            timer = setTimeout(() => {
                try { tx.abort(); } catch (_) { /* already finished */ }
                reject(new Error('IndexedDB transaction timed out'));
            }, this._txTimeoutMs);
        });
    }

    getAll() { return this._tx('readonly', (s) => s.getAll()); }
    put(rec) { return this._tx('readwrite', (s) => { s.put(rec); }); }
    delete(name) { return this._tx('readwrite', (s) => { s.delete(name); }); }
    close() { if (this._db) { this._db.close(); this._db = null; } }
}

class FlightNormalCache {
    static ROUTE_RE = /^(\d{8})_([A-Z0-9]+)-([A-Z0-9]+)(?:_(\d+))?\.csv$/;
    static MIN_AIRBORNE = 10;

    /** @param store FlightNormalStore (open); @param fetchText (name) => Promise<string> */
    constructor(store, fetchText) {
        this._store = store;
        this._fetchText = fetchText;
    }

    /**
     * A record read back from IndexedDB is current when it has this build's FEATURE_VERSION and,
     * unless it is a stored parse error, finite sums and cruise sums of the right array lengths
     * a row step in [1000, 4000] ms and a well-formed series.limits.
     */
    static _valid(rec) {
        if (!rec || rec.version !== FlightNormal.FEATURE_VERSION) return false;
        if (rec.error) return true;
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const LEN = { xtx: NT * NT, xty: NT * NO, sx: NT, sy: NO, syy: NO };
        for (const s of [rec.sums, rec.cruise]) {
            if (!s || !Number.isFinite(s.n)) return false;
            for (const k of Object.keys(LEN)) {
                const a = s[k];
                // toString tag, not instanceof: a structured clone can come from another JS realm
                if (Object.prototype.toString.call(a) !== '[object Float64Array]' || a.length !== LEN[k]) return false;
                for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false;
            }
        }
        if (!(rec.rowStepMs >= 1000 && rec.rowStepMs <= 4000)) return false;
        return !!rec.series && FlightNormalCache._validLimits(rec.series.limits);
    }

    /**
     * series.limits (ruling R16): t a Float64Array of finite times; cht and egt Float32Array of
     * 4 x t.length, oilT and oilP of t.length, each value finite or NaN (never infinite).
     */
    static _validLimits(L) {
        if (!L) return false;
        const tag = (a) => Object.prototype.toString.call(a);
        if (tag(L.t) !== '[object Float64Array]') return false;
        const m = L.t.length;
        for (let i = 0; i < m; i++) if (!Number.isFinite(L.t[i])) return false;
        for (const [k, len] of [['cht', 4 * m], ['egt', 4 * m], ['oilT', m], ['oilP', m]]) {
            const a = L[k];
            if (tag(a) !== '[object Float32Array]' || a.length !== len) return false;
            for (let i = 0; i < len; i++) if (a[i] === Infinity || a[i] === -Infinity) return false;
        }
        return true;
    }

    _summarise(entry, text) {
        const base = { name: entry.name, size: entry.size_bytes, modified: entry.modified_ms,
            version: FlightNormal.FEATURE_VERSION, marks: null };
        try {
            if (text.length > FlightPlotsData.MAX_BYTES) throw new Error('file too big');
            const s = FlightNormal.summarize(FlightPlotsData.parseCsv(text));
            return { ...base, firstMs: s.firstMs, lastMs: s.lastMs, maxSpeed: s.maxSpeed, airborne: s.airborne,
                rowStepMs: s.rowStepMs, sums: s.sums, cruise: s.cruise, series: s.series, error: null };
        } catch (e) {
            return { ...base, firstMs: null, lastMs: null, maxSpeed: 0, airborne: false,
                sums: null, cruise: null, series: null, error: String((e && e.message) || e) };
        }
    }

    /**
     * Brings the cache in line with the listing ([{ name, size_bytes, modified_ms }]): reads the
     * recordings that are new or whose size or modified time changed, one at a time, and puts each
     * alone once summarised; deletes records of files no longer eligible. Returns all current records.
     * A fetch failure stores nothing (the file is tried again next sync). A listing that is not an
     * array throws TypeError before anything is read or deleted, and an empty listing deletes
     * nothing (a failed or unreadable listing must never empty the cache).
     */
    async sync(listing, { skipName = null, onProgress = null, isCancelled = null } = {}) {
        if (!Array.isArray(listing)) throw new TypeError('listing must be an array');
        // TileServer answers [] both for an empty folder and for one it cannot read (storage
        // permission revoked after a reinstall): an empty listing deletes nothing.
        const trustAbsence = listing.length > 0;
        const wanted = new Map();
        for (const e of listing) {
            if (!e || typeof e.name !== 'string') continue;
            if (!FlightPlotsData.RECORDING_RE.test(e.name) || FlightPlotsData.NOT_RECORDING_RE.test(e.name)) continue;
            if (e.name === skipName) continue;
            if (!Number.isFinite(e.size_bytes) || e.size_bytes > FlightPlotsData.MAX_BYTES) continue;
            wanted.set(e.name, e);
        }
        const have = new Map();
        for (const rec of await this._store.getAll()) {
            if (!wanted.has(rec.name)) { if (trustAbsence) await this._store.delete(rec.name); continue; }
            have.set(rec.name, rec);
        }
        const todo = [];
        for (const e of wanted.values()) {
            const rec = have.get(e.name);
            if (rec && FlightNormalCache._valid(rec) && rec.size === e.size_bytes && rec.modified === e.modified_ms) continue;
            todo.push(e);
        }
        let done = 0;
        for (const e of todo) {
            if (isCancelled && isCancelled()) break;
            let text;
            try { text = await this._fetchText(e.name); } catch (_) { text = null; }
            if (typeof text === 'string') {
                const rec = this._summarise(e, text);
                text = null;
                await this._store.put(rec);
                have.set(e.name, rec);
            }
            done++;
            if (onProgress) onProgress(done, todo.length);
        }
        return (await this._store.getAll()).filter((r) => wanted.has(r.name));
    }

    /**
     * One recording per flight: same size, firstMs and lastMs is a duplicate; the route-named file
     * wins, then the smaller name. A record with an error has no times (R20, R21): it is a copy only
     * of a file of the same size and date prefix (YYYYMMDD) where exactly one of the two is
     * route-named (the recorder's start-time file and its route-named copy). Each route-named error
     * record hides at most one start-time-named one (the smallest name first); two start-time-named
     * or two route-named files are never merged (five header-only start attempts of one day are
     * five), and an error record never merges with a readable one.
     */
    static dedupe(records) {
        const byKey = new Map(), keep = [], hidden = new Set();
        const errors = new Map();                     // size|date -> { route: [], time: [] }
        for (const r of records) {
            if (r.error) {
                const key = `${r.size}|${String(r.name).slice(0, 8)}`;
                if (!errors.has(key)) errors.set(key, { route: [], time: [] });
                errors.get(key)[FlightNormalCache.ROUTE_RE.test(r.name) ? 'route' : 'time'].push(r);
                continue;
            }
            const key = `${r.size}|${r.firstMs}|${r.lastMs}`;
            const cur = byKey.get(key);
            if (!cur) { byKey.set(key, r); continue; }
            const a = FlightNormalCache.ROUTE_RE.test(cur.name), b = FlightNormalCache.ROUTE_RE.test(r.name);
            const winner = (b && !a) || (a === b && r.name < cur.name) ? r : cur;
            hidden.add((winner === r ? cur : r).name);
            byKey.set(key, winner);
        }
        const byName = (x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0);
        for (const { route, time } of errors.values()) {
            route.sort(byName);
            time.sort(byName);
            keep.push(...route);
            time.forEach((r, k) => { if (k < route.length) hidden.add(r.name); else keep.push(r); });
        }
        keep.push(...byKey.values());
        keep.sort((x, y) => (x.firstMs ?? Infinity) - (y.firstMs ?? Infinity) || (x.name < y.name ? -1 : 1));
        return { keep, hidden };
    }

    /** Fits the kept airborne recordings with fit rows; reason 'few' under 10, 'singular' when the fit fails. */
    static model(records) {
        const use = FlightNormalCache.dedupe(records).keep.filter((r) => !r.error && r.airborne && r.sums && r.sums.n > 0);
        const airborne = use.length;
        if (airborne < FlightNormalCache.MIN_AIRBORNE) return { model: null, airborne, reason: 'few' };
        const idSource = use.map((r) => `${r.name}|${r.size}|${r.modified}`).sort().join('\n');
        const model = FlightNormal.fit(use.map((r) => r.sums), idSource);
        if (!model) return { model: null, airborne, reason: 'singular' };
        model.sd60 = FlightNormal.spread60(model, use.map((r) => r.series));
        return { model, airborne, reason: null };
    }

    /** Puts marks = { modelId, count } on every kept record whose marks are for another model. */
    async recount(records, model, limits, isCancelled) {
        const modelId = model ? model.id : 'none';
        for (const rec of FlightNormalCache.dedupe(records).keep) {
            if (rec.error || !rec.series) continue;
            if (rec.marks && rec.marks.modelId === modelId) continue;
            if (isCancelled && isCancelled()) return;
            rec.marks = { modelId, count: FlightAttention.marks(model, rec.series, limits).length };
            await this._store.put(rec);
        }
    }
}
