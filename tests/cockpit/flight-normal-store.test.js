/**
 * FlightNormalStore / FlightNormalCache: IndexedDB cache of per-recording summaries, sync,
 * dedupe, refit and recount (web/cockpit/flight-normal-store.js).
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
const FPD = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const FN = globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
const { FlightNormalStore, FlightNormalCache } = new Function(
    readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')();

const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);

function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const pad = (v) => String(v).padStart(2, '0');
/**
 * A 1 Hz airborne recording as CSV text; seed varies every column (and the Pi's LEAN / PEAK /
 * RICH state, ruling R19) so fits are well conditioned.
 */
function csv(seed, { n = 400, t0 = T0, speed = 125, carb = null } = {}) {
    const r = rng(seed);
    const ph = (k) => seed * 1.7 + k;
    const state = (i) => { const v = Math.sin(i / 43 + ph(7)); return v > 0.3 ? 'LEAN' : v < -0.4 ? 'RICH' : 'PEAK'; };
    const cols = ['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts', 'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4',
        'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'Oil Temp', 'Oil Pressure'];
    const lines = ['date,Zulu_Time,' + cols.join(',') + ',Operating_Condition'];
    for (let i = 0; i < n; i++) {
        const d = new Date(t0 + i * 1000);
        const mp = 22 + 3 * Math.sin(i / 37 + ph(1)) + r(), rpm = 2300 + 120 * Math.sin(i / 53 + ph(2)) + 20 * r();
        const ff = 8 + 2 * Math.sin(i / 29 + ph(3)) + r(), alt = 5000 + 2500 * Math.sin(i / 91 + ph(4));
        const cb = carb != null ? carb : 55 + 12 * Math.sin(i / 97 + ph(5)) + 2 * r();
        const sp = speed + 18 * Math.sin(i / 71 + ph(6)) + 3 * r();
        const base = 300 + 4 * mp + 0.01 * rpm + 3 * ff;
        const v = [mp, rpm, ff, alt, cb, sp,
            base + 2 * r(), base - 8 + 2 * r(), base - 12 + 2 * r(), base - 4 + 2 * r(),
            1300 + 20 * ff + 6 * r(), 1290 + 20 * ff + 6 * r(), 1280 + 20 * ff + 6 * r(), 1310 + 20 * ff + 6 * r(),
            190 + 3 * r(), 70 + r()];
        lines.push(`${d.toISOString().slice(0, 10)},${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())},` +
            v.map((x) => x.toFixed(2)).join(',') + ',' + state(i));
    }
    return lines.join('\n');
}

let seq = 0;
const entry = (name, size = 1000, modified = 1) => ({ name, size_bytes: size, modified_ms: modified });
const nm = (k) => `20261${String(k).padStart(3, '0')}_KAAA-KBBB.csv`;

function fakeFetch(files) {
    const calls = [];
    const fn = async (name) => { calls.push(name); if (!(name in files)) throw new Error('404'); return files[name]; };
    fn.calls = calls;
    return fn;
}

let store;
beforeEach(async () => {
    await new Promise((res) => { const q = indexedDB.deleteDatabase(FlightNormalStore.DB_NAME); q.onsuccess = q.onerror = q.onblocked = () => res(); });
    store = new FlightNormalStore();
    await store.open();
});

afterEach(() => { store.close(); });

describe('sync', () => {
    it('first sync reads all, second reads none', async () => {
        const files = { [nm(1)]: csv(1), [nm(2)]: csv(2), [nm(3)]: csv(3) };
        const listing = Object.keys(files).map((n) => entry(n));
        const f = fakeFetch(files);
        const cache = new FlightNormalCache(store, f);
        const recs = await cache.sync(listing, {});
        expect(recs.length).toBe(3);
        expect(f.calls.length).toBe(3);
        const r = recs.find((x) => x.name === nm(1));
        expect(r.version).toBe(FN.FEATURE_VERSION);
        expect(r.size).toBe(1000);
        expect(r.modified).toBe(1);
        expect(r.error).toBeNull();
        expect(r.airborne).toBe(true);
        expect(r.sums.n).toBeGreaterThan(100);
        expect(r.marks).toBeNull();
        await new FlightNormalCache(store, f).sync(listing, {});
        expect(f.calls.length).toBe(3);
    });

    it('a changed size or modified time is re-read; an unlisted file is deleted', async () => {
        const files = { [nm(1)]: csv(1), [nm(2)]: csv(2) };
        const f = fakeFetch(files);
        const cache = new FlightNormalCache(store, f);
        await cache.sync([entry(nm(1)), entry(nm(2))], {});
        f.calls.length = 0;
        let recs = await cache.sync([entry(nm(1), 1001), entry(nm(2), 1000, 2)], {});
        expect(f.calls.sort()).toEqual([nm(1), nm(2)]);
        expect(recs.find((x) => x.name === nm(1)).size).toBe(1001);
        expect(recs.find((x) => x.name === nm(2)).modified).toBe(2);
        recs = await cache.sync([entry(nm(2), 1000, 2)], {});
        expect(recs.map((x) => x.name)).toEqual([nm(2)]);
        expect((await store.getAll()).map((x) => x.name)).toEqual([nm(2)]);
    });

    it('an empty listing deletes nothing: TileServer answers [] when it cannot read the folder (PR #221 review)', async () => {
        const files = { [nm(1)]: csv(1), [nm(2)]: csv(2) };
        const cache = new FlightNormalCache(store, fakeFetch(files));
        await cache.sync([entry(nm(1)), entry(nm(2))], {});
        const recs = await cache.sync([], {});
        expect(recs).toEqual([]);                                     // nothing listed, nothing returned
        expect((await store.getAll()).map((x) => x.name).sort()).toEqual([nm(1), nm(2)]);   // but kept
        // A readable folder that lists only non-recordings is believed: the records go.
        await cache.sync([entry('20261207_1500Z_traffic.csv')], {});
        expect(await store.getAll()).toEqual([]);
    });

    it('never reads or stores skipName, traffic logs, Savvy exports, non-recordings or files over MAX_BYTES', async () => {
        const files = { [nm(1)]: csv(1), [nm(2)]: csv(2), '20261201_KAAA_traffic.csv': 'x', '20261201_1500Z_savvy.csv': 'x', 'engineml_1.csv': 'x', [nm(9)]: csv(9) };
        const f = fakeFetch(files);
        const recs = await new FlightNormalCache(store, f).sync([
            entry(nm(1)), entry(nm(2)), entry('20261201_KAAA_traffic.csv'), entry('20261201_1500Z_savvy.csv'), entry('engineml_1.csv'),
            entry(nm(9), FPD.MAX_BYTES + 1),
        ], { skipName: nm(2) });
        expect(f.calls).toEqual([nm(1)]);
        expect(recs.map((x) => x.name)).toEqual([nm(1)]);
        expect((await store.getAll()).map((x) => x.name)).toEqual([nm(1)]);
    });

    it('cancel after 3 files leaves exactly 3 complete records; a new cache reads only the rest', async () => {
        const files = {};
        for (let k = 1; k <= 6; k++) files[nm(k)] = csv(k);
        const listing = Object.keys(files).map((n) => entry(n));
        const f = fakeFetch(files);
        let cancelled = false;
        const progress = [];
        await new FlightNormalCache(store, f).sync(listing, {
            isCancelled: () => cancelled,
            onProgress: (done, total) => { progress.push([done, total]); if (done === 3) cancelled = true; },
        });
        const stored = await store.getAll();
        expect(stored.length).toBe(3);
        for (const r of stored) { expect(r.error).toBeNull(); expect(r.sums.n).toBeGreaterThan(0); expect(r.series.t.length).toBeGreaterThan(0); }
        expect(progress.at(-1)).toEqual([3, 6]);
        const f2 = fakeFetch(files);
        const recs = await new FlightNormalCache(store, f2).sync(listing, {});
        expect(f2.calls.length).toBe(3);
        expect(recs.length).toBe(6);
    });

    it('a parse error is stored once with error set and not re-read', async () => {
        const f = fakeFetch({ [nm(1)]: 'not,a,flight\n1,2,3' });
        const cache = new FlightNormalCache(store, f);
        const recs = await cache.sync([entry(nm(1))], {});
        expect(recs.length).toBe(1);
        expect(typeof recs[0].error).toBe('string');
        expect(recs[0].sums).toBeNull();
        await cache.sync([entry(nm(1))], {});
        expect(f.calls.length).toBe(1);
    });

    it('a fetch failure stores nothing, so the file is tried again next sync', async () => {
        const f = fakeFetch({});
        const cache = new FlightNormalCache(store, f);
        expect(await cache.sync([entry(nm(1))], {})).toEqual([]);
        await cache.sync([entry(nm(1))], {});
        expect(f.calls.length).toBe(2);
    });

    it('records with bad sums, wrong array lengths or another version are re-read', async () => {
        const files = { [nm(1)]: csv(1), [nm(2)]: csv(2), [nm(3)]: csv(3), [nm(4)]: csv(4) };
        const listing = Object.keys(files).map((n) => entry(n));
        const cache = new FlightNormalCache(store, fakeFetch(files));
        const recs = await cache.sync(listing, {});
        const by = (k) => recs.find((x) => x.name === nm(k));
        by(1).sums.xtx[5] = NaN;
        by(2).cruise.syy = new Float64Array(7);
        by(3).version = 99;
        for (const k of [1, 2, 3]) await store.put(by(k));
        const f = fakeFetch(files);
        const again = await new FlightNormalCache(store, f).sync(listing, {});
        expect(f.calls.sort()).toEqual([nm(1), nm(2), nm(3)]);
        expect(again.every((r) => r.version === FN.FEATURE_VERSION && Number.isFinite(r.sums.xtx[5]))).toBe(true);
    });
});

describe('_valid and series.limits (ruling R16)', () => {
    async function one() {
        const [r] = await new FlightNormalCache(store, fakeFetch({ [nm(1)]: csv(1) })).sync([entry(nm(1))], {});
        return r;
    }
    it('FEATURE_VERSION is 3, so every record cached before R19 (16 terms) is re-read', async () => {
        expect(FN.FEATURE_VERSION).toBe(3);
        const r = await one();
        expect(FlightNormalCache._valid(r)).toBe(true);
        expect(FlightNormalCache._valid({ ...r, version: 2 })).toBe(false);
        expect(FlightNormalCache._valid({ ...r, version: 1 })).toBe(false);
    });
    it('sums sized for 18 terms are valid; 16-term sums are not, whatever the version says (ruling R19)', async () => {
        const r = await one();
        expect(r.sums.xtx.length).toBe(18 * 18);
        expect(r.sums.xty.length).toBe(18 * 8);
        expect(r.sums.sx.length).toBe(18);
        expect(r.series.xbar.length).toBe(r.series.t.length * 18);
        const old = (s) => ({ ...s, xtx: new Float64Array(256), xty: new Float64Array(128), sx: new Float64Array(16) });
        expect(FlightNormalCache._valid({ ...r, sums: old(r.sums) })).toBe(false);
        expect(FlightNormalCache._valid({ ...r, cruise: old(r.cruise) })).toBe(false);
    });
    it('a record carries its row step; a missing or out-of-range one is invalid', async () => {
        const r = await one();
        expect(r.rowStepMs).toBe(1000);
        expect(FlightNormalCache._valid({ ...r, rowStepMs: undefined })).toBe(false);
        expect(FlightNormalCache._valid({ ...r, rowStepMs: 500 })).toBe(false);
        expect(FlightNormalCache._valid({ ...r, rowStepMs: NaN })).toBe(false);
    });
    it('a fresh record carries a limits series that survives the IndexedDB round trip', async () => {
        await one();
        const [r] = await store.getAll();
        const L = r.series.limits;
        expect(L.t.length).toBeGreaterThan(10);
        expect(Object.prototype.toString.call(L.t)).toBe('[object Float64Array]');
        for (const k of ['cht', 'egt', 'oilT', 'oilP']) expect(Object.prototype.toString.call(L[k])).toBe('[object Float32Array]');
        expect(FlightNormalCache._valid(r)).toBe(true);
    });
    it('a missing, mis-sized, mis-typed or infinite limits series is invalid; NaN values are fine', async () => {
        const r = await one();
        const L = r.series.limits;
        const withL = (lim) => ({ ...r, series: { ...r.series, limits: lim } });
        expect(FlightNormalCache._valid(withL(undefined))).toBe(false);
        expect(FlightNormalCache._valid(withL({ ...L, cht: new Float32Array(L.cht.length - 1) }))).toBe(false);
        expect(FlightNormalCache._valid(withL({ ...L, egt: new Float32Array(L.egt.length + 4) }))).toBe(false);
        expect(FlightNormalCache._valid(withL({ ...L, oilT: new Float32Array(L.t.length + 1) }))).toBe(false);
        expect(FlightNormalCache._valid(withL({ ...L, oilP: Float64Array.from(L.oilP) }))).toBe(false);
        expect(FlightNormalCache._valid(withL({ ...L, t: Float32Array.from(L.t) }))).toBe(false);
        const inf = Float32Array.from(L.cht); inf[3] = Infinity;
        expect(FlightNormalCache._valid(withL({ ...L, cht: inf }))).toBe(false);
        const badT = Float64Array.from(L.t); badT[0] = NaN;
        expect(FlightNormalCache._valid(withL({ ...L, t: badT }))).toBe(false);
        const nan = Float32Array.from(L.egt); nan[0] = NaN;
        expect(FlightNormalCache._valid(withL({ ...L, egt: nan }))).toBe(true);
    });
    it('a record whose limits series is broken is re-read on the next sync', async () => {
        const r = await one();
        r.series.limits = { ...r.series.limits, cht: new Float32Array(1) };
        await store.put(r);
        const f = fakeFetch({ [nm(1)]: csv(1) });
        const [again] = await new FlightNormalCache(store, f).sync([entry(nm(1))], {});
        expect(f.calls).toEqual([nm(1)]);
        expect(again.series.limits.cht.length).toBe(again.series.limits.t.length * 4);
    });
});

describe('dedupe', () => {
    const rec = (name, size, firstMs, lastMs, extra = {}) => ({ name, size, firstMs, lastMs, error: null, ...extra });
    it('keeps the route-named twin and hides the HHMMZ twin', () => {
        const a = rec('20261207_1500Z.csv', 5, 10, 20), b = rec('20261207_KLKR-KCAE.csv', 5, 10, 20);
        const { keep, hidden } = FlightNormalCache.dedupe([a, b]);
        expect(keep.map((r) => r.name)).toEqual([b.name]);
        expect([...hidden]).toEqual([a.name]);
    });
    it('both or neither matching keeps the smaller name', () => {
        const a = rec('20261207_KLKR-KCAE.csv', 5, 10, 20), b = rec('20261207_KLKR-KCAE_2.csv', 5, 10, 20);
        expect(FlightNormalCache.dedupe([b, a]).keep.map((r) => r.name)).toEqual([a.name]);
        const c = rec('20261207_1500Z.csv', 5, 10, 20), d = rec('20261207_1400Z.csv', 5, 10, 20);
        expect(FlightNormalCache.dedupe([c, d]).keep.map((r) => r.name)).toEqual([d.name]);
    });
    it('a _2 file with a different lastMs or size is kept', () => {
        const a = rec('20261207_KLKR-KCAE.csv', 5, 10, 20), b = rec('20261207_KLKR-KCAE_2.csv', 5, 10, 30);
        const c = rec('20261207_KLKR-KCAE_3.csv', 6, 10, 20);
        const { keep, hidden } = FlightNormalCache.dedupe([a, b, c]);
        expect(keep.length).toBe(3);
        expect(hidden.size).toBe(0);
    });
    it('error records with the same size and date prefix count as one; the route name wins (R20)', () => {
        const a = rec('20261018_2225Z.csv', 19856, null, null, { error: 'too many rows' });
        const b = rec('20261018_KN52-20NR.csv', 19856, null, null, { error: 'too many rows' });
        for (const order of [[a, b], [b, a]]) {
            const { keep, hidden } = FlightNormalCache.dedupe(order);
            expect(keep.map((r) => r.name)).toEqual([b.name]);
            expect([...hidden]).toEqual([a.name]);
        }
    });
    it('distinct unreadable files are never merged: two time-named or two route-named files of one size and date stay (R21 fix)', () => {
        const five = ['1449Z', '1451Z', '1453Z', '1455Z', '1458Z'].map((t) => rec(`20261027_${t}.csv`, 405, null, null, { error: 'no data' }));
        const r5 = FlightNormalCache.dedupe(five);
        expect(r5.keep).toHaveLength(5);
        expect(r5.hidden.size).toBe(0);
        const a = rec('20261018_KN52-KN52.csv', 2621, null, null, { error: 'x' }), b = rec('20261018_KN52-KN52_2.csv', 2621, null, null, { error: 'x' });
        expect(FlightNormalCache.dedupe([a, b]).keep).toHaveLength(2);
    });
    it('each route-named error file hides one time-named file of its size and date, at most', () => {
        const t1 = rec('20261018_2243Z.csv', 7, null, null, { error: 'x' }), t2 = rec('20261018_2246Z.csv', 7, null, null, { error: 'x' });
        const r1 = rec('20261018_KN52-KN52.csv', 7, null, null, { error: 'x' });
        const { keep, hidden } = FlightNormalCache.dedupe([t2, r1, t1]);
        expect(keep.map((r) => r.name).sort()).toEqual([t2.name, r1.name].sort());
        expect([...hidden]).toEqual([t1.name]);
    });
    it('error records with another size or another date are kept apart', () => {
        const a = rec('20261018_2225Z.csv', 19856, null, null, { error: 'x' });
        const b = rec('20261018_KN52-KN52.csv', 2621, null, null, { error: 'x' });
        const c = rec('20261019_KN52-20NR.csv', 19856, null, null, { error: 'x' });
        const { keep, hidden } = FlightNormalCache.dedupe([a, b, c]);
        expect(keep.length).toBe(3);
        expect(hidden.size).toBe(0);
    });
    it('an error record is never merged with a readable one of the same size and date', () => {
        const a = rec('20261018_2225Z.csv', 5, null, null, { error: 'x' }), b = rec('20261018_KN52-20NR.csv', 5, 10, 20);
        const { keep, hidden } = FlightNormalCache.dedupe([a, b]);
        expect(keep.map((r) => r.name).sort()).toEqual([a.name, b.name].sort());
        expect(hidden.size).toBe(0);
    });
});

describe('model and recount', () => {
    async function synced(k, opts = {}) {
        const files = {};
        for (let i = 1; i <= k; i++) files[nm(i)] = csv(i, opts);
        const cache = new FlightNormalCache(store, fakeFetch(files));
        const recs = await cache.sync(Object.keys(files).map((n) => entry(n, 1000 + Object.keys(files).indexOf(n))), {});
        return { cache, recs };
    }

    it('9 airborne recordings give reason few; 10 give a model with sd60', async () => {
        const nine = await synced(9);
        const r9 = FlightNormalCache.model(nine.recs);
        expect(r9).toEqual({ model: null, airborne: 9, reason: 'few' });
        const ten = await synced(10);
        const r10 = FlightNormalCache.model(ten.recs);
        expect(r10.reason).toBeNull();
        expect(r10.airborne).toBe(10);
        expect(r10.model.n).toBeGreaterThan(160);
        expect(r10.model.sd60.length).toBe(8);
        expect(r10.model.sd60.every(Number.isFinite)).toBe(true);
        expect(r10.model.id).toBe(FN.hashId(ten.recs.map((r) => `${r.name}|${r.size}|${r.modified}`).sort().join('\n')));
    });

    it('ground-only and error recordings are not counted', async () => {
        const { recs } = await synced(10);
        const ground = { ...recs[0], name: '20261299_X-Y.csv', airborne: false, firstMs: 1, lastMs: 2, size: 7 };
        const bad = { ...recs[0], name: '20261298_X-Y.csv', error: 'x', sums: null, size: 8 };
        expect(FlightNormalCache.model([...recs, ground, bad]).airborne).toBe(10);
    });

    it('a singular fit (constant carb temp) gives reason singular', async () => {
        const { recs } = await synced(10, { carb: 50 });
        expect(FlightNormalCache.model(recs)).toEqual({ model: null, airborne: 10, reason: 'singular' });
    });

    it('recount writes marks with the model id and skips records already current', async () => {
        const { cache, recs } = await synced(10);
        const { model } = FlightNormalCache.model(recs);
        await cache.recount(recs, model, EngineLimits.DEFAULTS, () => false);
        let stored = await store.getAll();
        expect(stored.length).toBe(10);
        for (const r of stored) {
            expect(r.marks.modelId).toBe(model.id);
            expect(r.marks.count).toBe(FlightAttention.marks(model, r.series, EngineLimits.DEFAULTS).length);
        }
        // current records are not written again
        let puts = 0;
        const orig = store.put.bind(store);
        store.put = async (r) => { puts++; return orig(r); };
        await cache.recount(stored, model, EngineLimits.DEFAULTS, () => false);
        expect(puts).toBe(0);
        // a different model (none) rewrites them all
        await cache.recount(stored, null, EngineLimits.DEFAULTS, () => false);
        expect(puts).toBe(10);
        expect((await store.getAll()).every((r) => r.marks.modelId === 'none')).toBe(true);
    });

    it('recount stops when cancelled', async () => {
        const { cache, recs } = await synced(10);
        const { model } = FlightNormalCache.model(recs);
        let n = 0;
        await cache.recount(recs, model, EngineLimits.DEFAULTS, () => n++ >= 4);
        expect((await store.getAll()).filter((r) => r.marks).length).toBe(4);
    });
});

describe('store', () => {
    it('a FEATURE_VERSION bump empties the store', async () => {
        const cache = new FlightNormalCache(store, fakeFetch({ [nm(1)]: csv(1) }));
        await cache.sync([entry(nm(1))], {});
        expect((await store.getAll()).length).toBe(1);
        store.close();
        const v2 = new FlightNormalStore(FN.FEATURE_VERSION + 1);
        await v2.open();
        expect(await v2.getAll()).toEqual([]);
        v2.close();
    });

    it('put, delete and getAll round-trip typed arrays', async () => {
        const cache = new FlightNormalCache(store, fakeFetch({ [nm(1)]: csv(1) }));
        const [r] = await cache.sync([entry(nm(1))], {});
        expect(Object.prototype.toString.call(r.sums.xtx)).toBe('[object Float64Array]');
        expect(Object.prototype.toString.call(r.series.xbar)).toBe('[object Float32Array]');
        await store.delete(nm(1));
        expect(await store.getAll()).toEqual([]);
    });

    it('a transaction that never completes rejects after the timeout instead of hanging (PR #221 review)', async () => {
        const s = new FlightNormalStore(FlightNormalStore.DB_VERSION, 50);
        await s.open();
        s._db.close();
        let aborted = false;
        s._db = { transaction: () => ({ objectStore: () => ({ getAll: () => ({}), put() {}, delete() {} }),
            abort() { aborted = true; } }), close() {} };
        await expect(s.getAll()).rejects.toThrow(/timed out/);
        await expect(s.put({ name: 'x' })).rejects.toThrow(/timed out/);
        expect(aborted).toBe(true);
    });

    it('open rejects when IndexedDB is unavailable', async () => {
        const saved = globalThis.indexedDB;
        delete globalThis.indexedDB;
        try {
            await expect(new FlightNormalStore().open()).rejects.toThrow();
        } finally { globalThis.indexedDB = saved; }
    });
});
