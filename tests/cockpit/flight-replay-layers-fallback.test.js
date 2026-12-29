/**
 * Flight debrief replay: finding a weather/traffic file that kept its start-time name
 * (YYYYMMDD_HHMMZ_<kind>.ndjson) by the flight's start time. Synthetic names and times only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';

globalThis.FlightReplayData = new Function(readFileSync('web/cockpit/flight-replay-data.js', 'utf8') + '\nreturn FlightReplayData;')();
globalThis.FisbNexrad = { REGIONAL_HOLD_MS: 900000, CONUS_HOLD_MS: 1800000, _productOf: () => 'regional' };
const { FlightReplayLayers: L } = new Function(
    readFileSync('web/cockpit/flight-replay-layers.js', 'utf8') + '\nreturn { FlightReplayLayers };')();

const enc = new TextEncoder();
const T = (y, mo, d, h, mi, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s);

/** A fake fetch Response whose body yields the given chunks (as in flight-replay-layers-load.test.js). */
function resp(chunks, { ok = true, status = 200 } = {}) {
    const q = chunks.map((c) => (typeof c === 'string' ? enc.encode(c) : c));
    return {
        ok, status,
        headers: { get: () => null },
        body: { getReader: () => ({
            read: () => Promise.resolve(q.length ? { done: false, value: q.shift() } : { done: true, value: undefined }),
            cancel: vi.fn(),
        }) },
    };
}
/** A fake fetch Response for the listing: json() resolves body (or never, with hang). */
function jsonResp(body, { ok = true, status = 200, hang = false } = {}) {
    return { ok, status, headers: { get: () => null }, json: () => (hang ? new Promise(() => {}) : Promise.resolve(body)) };
}
const useFetch = (map) => { globalThis.fetch = vi.fn(async (url) => { const r = map(url); if (r instanceof Error) throw r; return r; }); };
const urls = () => globalThis.fetch.mock.calls.map((c) => c[0]);

afterEach(() => { vi.useRealTimers(); delete globalThis.fetch; delete globalThis.DiagLog; });

describe('fallback window constants', () => {
    it('3 minutes before to 30 seconds after the start', () => {
        expect(L.FALLBACK_BEFORE_MS).toBe(180000);
        expect(L.FALLBACK_AFTER_MS).toBe(30000);
    });
});

describe('timeNamedMs', () => {
    it('an impossible date (April 31) is null', () => {
        expect(L.timeNamedMs('20260431_1430Z_weather.ndjson', 'weather')).toBeNull();
    });
    it('a Dec 31 23:59Z file matches a Jan 1 00:01:30 start across the year boundary', () => {
        expect(L.pickCompanion(['20261231_2359Z_weather.ndjson'], '20270101_KAAA-KBBB.csv', 'weather',
            Date.UTC(2027, 0, 1, 0, 1, 30)).matched).toBe('time');
    });
    it('parses YYYYMMDD_HHMMZ_<kind>.ndjson as UTC', () => {
        expect(L.timeNamedMs('20260105_1430Z_weather.ndjson', 'weather')).toBe(T(2026, 1, 5, 14, 30));
        expect(L.timeNamedMs('20260105_1430Z_traffic.ndjson', 'traffic')).toBe(T(2026, 1, 5, 14, 30));
    });
    it('null for another kind, a route name, or an invalid date/time', () => {
        expect(L.timeNamedMs('20260105_1430Z_traffic.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260105_KAAA-KBBB_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20261340_1430Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260230_1430Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260105_2460Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260105_1460Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260005_1430Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260100_1430Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs('20260105_1430Z_weather.ndjson.bak', 'weather')).toBeNull();
        expect(L.timeNamedMs('x20260105_1430Z_weather.ndjson', 'weather')).toBeNull();
        expect(L.timeNamedMs(null, 'weather')).toBeNull();
        expect(L.timeNamedMs(42, 'weather')).toBeNull();
    });
    it('accepts 29 Feb only in a leap year', () => {
        expect(L.timeNamedMs('20280229_0000Z_weather.ndjson', 'weather')).toBe(T(2028, 2, 29, 0, 0));
        expect(L.timeNamedMs('20270229_0000Z_weather.ndjson', 'weather')).toBeNull();
    });
});

describe('pickCompanion', () => {
    const csv = '20260105_KAAA-KBBB.csv', exact = '20260105_KAAA-KBBB_weather.ndjson';
    const tn = '20260105_1430Z_weather.ndjson';
    it('an exact name wins over a time match', () => {
        expect(L.pickCompanion([exact, tn], csv, 'weather', T(2026, 1, 5, 14, 31, 32)))
            .toEqual({ name: exact, matched: 'exact' });
    });
    it('a time-named file 92 s before the start matches', () => {
        expect(L.pickCompanion([tn], csv, 'weather', T(2026, 1, 5, 14, 31, 32)))
            .toEqual({ name: tn, matched: 'time' });
    });
    it('window edges: 180 s before in, 181 s out; 30 s after in, 31 s out', () => {
        expect(L.pickCompanion([tn], csv, 'weather', T(2026, 1, 5, 14, 33, 0)).matched).toBe('time');
        expect(L.pickCompanion([tn], csv, 'weather', T(2026, 1, 5, 14, 33, 1))).toEqual({ name: exact, matched: null });
        expect(L.pickCompanion([tn], csv, 'weather', T(2026, 1, 5, 14, 29, 30)).matched).toBe('time');
        expect(L.pickCompanion([tn], csv, 'weather', T(2026, 1, 5, 14, 29, 29)).matched).toBeNull();
    });
    it('several in the window: the nearest; a tie: the earlier', () => {
        expect(L.pickCompanion(['20260105_1429Z_weather.ndjson', '20260105_1431Z_weather.ndjson'], csv, 'weather',
            T(2026, 1, 5, 14, 31, 50)).name).toBe('20260105_1431Z_weather.ndjson');
        expect(L.pickCompanion(['20260105_1431Z_weather.ndjson', '20260105_1430Z_weather.ndjson'], csv, 'weather',
            T(2026, 1, 5, 14, 30, 30)).name).toBe('20260105_1430Z_weather.ndjson');
    });
    it('ignores the other kind; never a time match without a finite start; crosses midnight', () => {
        expect(L.pickCompanion(['20260105_1430Z_traffic.ndjson'], csv, 'weather', T(2026, 1, 5, 14, 30, 10)).matched).toBeNull();
        expect(L.pickCompanion([tn], csv, 'weather', NaN)).toEqual({ name: exact, matched: null });
        expect(L.pickCompanion([tn], csv, 'weather', undefined)).toEqual({ name: exact, matched: null });
        expect(L.pickCompanion(['20260105_2359Z_weather.ndjson'], '20260106_KAAA-KBBB.csv', 'weather',
            T(2026, 1, 6, 0, 0, 10)).matched).toBe('time');
    });
    it('the traffic kind resolves the same way', () => {
        expect(L.pickCompanion(['20260105_1430Z_traffic.ndjson', tn], csv, 'traffic', T(2026, 1, 5, 14, 31, 32)))
            .toEqual({ name: '20260105_1430Z_traffic.ndjson', matched: 'time' });
    });
    it('a missing or non-array list keeps the exact name', () => {
        expect(L.pickCompanion(null, csv, 'weather', T(2026, 1, 5, 14, 31, 32))).toEqual({ name: exact, matched: null });
    });
});

describe('listLogs', () => {
    it('returns the plain weather/traffic names only', async () => {
        useFetch(() => jsonResp([{ name: 'a_weather.ndjson' }, { name: '../b_weather.ndjson' }, { name: 'c.csv' },
            { name: 5 }, {}, null, { name: 'd_traffic.ndjson' }]));
        expect(await L.listLogs({ stallMs: 1000 })).toEqual(['a_weather.ndjson', 'd_traffic.ndjson']);
        expect(urls()).toEqual([L.BASE + 'logs']);
    });
    it('null on 404, on a non-array body, and when fetch throws', async () => {
        useFetch(() => jsonResp([], { ok: false, status: 404 }));
        expect(await L.listLogs({ stallMs: 1000 })).toBeNull();
        useFetch(() => jsonResp({}));
        expect(await L.listLogs({ stallMs: 1000 })).toBeNull();
        useFetch(() => new Error('net'));
        expect(await L.listLogs({ stallMs: 1000 })).toBeNull();
    });
    it('null when nothing arrives for stallMs, and the fetch is aborted', async () => {
        vi.useFakeTimers();
        let init = null;
        globalThis.fetch = vi.fn((u, i) => { init = i; return new Promise(() => {}); });
        const p = L.listLogs({ stallMs: 50 });
        await vi.advanceTimersByTimeAsync(50);
        expect(await p).toBeNull();
        expect(init.signal.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('null when the body stalls after the response', async () => {
        vi.useFakeTimers();
        useFetch(() => jsonResp(null, { hang: true }));
        const p = L.listLogs({ stallMs: 50 });
        await vi.advanceTimersByTimeAsync(50);
        expect(await p).toBeNull();
    });
    it('null on abort while pending; the listener is removed and the timer cleared', async () => {
        vi.useFakeTimers();
        const ac = new AbortController();
        const add = vi.spyOn(ac.signal, 'addEventListener');
        const rem = vi.spyOn(ac.signal, 'removeEventListener');
        globalThis.fetch = vi.fn(() => new Promise(() => {}));
        const p = L.listLogs({ signal: ac.signal, stallMs: 60000 });
        await vi.advanceTimersByTimeAsync(0);
        ac.abort();
        expect(await p).toBeNull();
        const fn = add.mock.calls.find((c) => c[0] === 'abort')[1];
        expect(rem).toHaveBeenCalledWith('abort', fn);
        expect(vi.getTimerCount()).toBe(0);
    });
    it('null without fetching when the signal is already aborted', async () => {
        useFetch(() => jsonResp([]));
        const ac = new AbortController();
        ac.abort();
        expect(await L.listLogs({ signal: ac.signal, stallMs: 1000 })).toBeNull();
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
    it('on success the listener is removed and no timer is left', async () => {
        vi.useFakeTimers();
        const ac = new AbortController();
        const rem = vi.spyOn(ac.signal, 'removeEventListener');
        useFetch(() => jsonResp([{ name: 'a_weather.ndjson' }]));
        expect(await L.listLogs({ signal: ac.signal, stallMs: 1000 })).toEqual(['a_weather.ndjson']);
        expect(rem).toHaveBeenCalledWith('abort', expect.any(Function));
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('load with startMs', () => {
    const csv = '20260105_KAAA-KBBB.csv';
    const start = T(2026, 1, 5, 14, 31, 32);
    const wHeader = JSON.stringify({ version: 1, t0: 1000 });
    const wMetar = JSON.stringify({ t: 5, type: 'metar', icao: 'KAAA', raw: 'KAAA SYNTH', observed_at: 'x', cat: 'VFR' });
    const tline = JSON.stringify({ t: 0, ts: 1000, targets: [{ icao: 'A1B2C3', lat: 35, lon: -80, altFt: 3000, hdg: 90 }] });
    const serve = (listing) => (u) => {
        if (u === L.BASE + 'logs') return listing;
        if (u.endsWith('_weather.ndjson')) return resp([wHeader + '\n' + wMetar + '\n']);
        if (u.endsWith('_traffic.ndjson')) return resp([tline + '\n']);
        return resp([], { ok: false, status: 404 });
    };

    it('streams a time-named weather file and logs the choice; the exact traffic name still wins', async () => {
        const log = vi.fn();
        globalThis.DiagLog = { log };
        useFetch(serve(jsonResp([{ name: '20260105_1430Z_weather.ndjson' }, { name: '20260105_KAAA-KBBB_traffic.ndjson' }])));
        const seen = [];
        const r = await L.load(csv, { startMs: start, onStatus: (k, s) => seen.push([k, s]) });
        expect(urls()[0]).toBe(L.BASE + 'logs');
        expect(urls().slice(1).sort()).toEqual([L.BASE + '20260105_1430Z_weather.ndjson',
            L.BASE + '20260105_KAAA-KBBB_traffic.ndjson'].sort());
        expect(r.status).toEqual({ traffic: 'ok', weather: 'ok' });
        expect(r.weather.metars.get('KAAA')).toHaveLength(1);
        expect(seen).toHaveLength(2);
        expect(seen).toContainEqual(['weather', 'ok']);
        expect(seen).toContainEqual(['traffic', 'ok']);
        const msgs = log.mock.calls.map((c) => c[1]);
        const pick = msgs.filter((m) => m.includes('20260105_1430Z_weather.ndjson'));
        expect(pick).toHaveLength(1);
        expect(pick[0]).toContain('weather');
        expect(log).toHaveBeenCalledTimes(3);   // the time match plus the two per-file lines
    });
    it('a failed listing (404) logs one "file list unavailable" line', async () => {
        const log = vi.fn();
        globalThis.DiagLog = { log };
        useFetch(serve(jsonResp([], { ok: false, status: 404 })));
        await L.load(csv, { startMs: start });
        const msgs = log.mock.calls.map((c) => c[1]);
        expect(msgs.filter((m) => m.includes('file list unavailable, using route names'))).toHaveLength(1);
    });
    it('a failed listing (404) keeps the exact names and logs only that one new line', async () => {
        const log = vi.fn();
        globalThis.DiagLog = { log };
        useFetch(serve(jsonResp([], { ok: false, status: 404 })));
        const r = await L.load(csv, { startMs: start });
        expect(urls()[0]).toBe(L.BASE + 'logs');
        expect(urls().slice(1).sort()).toEqual([L.BASE + '20260105_KAAA-KBBB_traffic.ndjson',
            L.BASE + '20260105_KAAA-KBBB_weather.ndjson']);
        expect(r.status).toEqual({ traffic: 'ok', weather: 'ok' });
        expect(log).toHaveBeenCalledTimes(3);   // the list-unavailable line plus the two per-file lines
    });
    it('exact names listed: no extra log line', async () => {
        const log = vi.fn();
        globalThis.DiagLog = { log };
        useFetch(serve(jsonResp([{ name: '20260105_KAAA-KBBB_weather.ndjson' }, { name: '20260105_1430Z_weather.ndjson' },
            { name: '20260105_KAAA-KBBB_traffic.ndjson' }])));
        await L.load(csv, { startMs: start });
        expect(urls().slice(1).sort()).toEqual([L.BASE + '20260105_KAAA-KBBB_traffic.ndjson',
            L.BASE + '20260105_KAAA-KBBB_weather.ndjson']);
        expect(log).toHaveBeenCalledTimes(2);
    });
    it('no startMs (or a non-finite one): no listing request', async () => {
        useFetch(serve(jsonResp([{ name: '20260105_1430Z_weather.ndjson' }])));
        await L.load(csv, {});
        expect(urls()).not.toContain(L.BASE + 'logs');
        expect(urls().sort()).toEqual([L.BASE + '20260105_KAAA-KBBB_traffic.ndjson',
            L.BASE + '20260105_KAAA-KBBB_weather.ndjson']);
        globalThis.fetch.mockClear();
        await L.load(csv, { startMs: NaN });
        expect(urls()).not.toContain(L.BASE + 'logs');
    });
    it('abort while the listing is pending: no companion is fetched, both none, onStatus once each', async () => {
        globalThis.fetch = vi.fn((u) => (u === L.BASE + 'logs' ? new Promise(() => {}) : Promise.resolve(resp([]))));
        const ac = new AbortController();
        const seen = [];
        const p = L.load(csv, { signal: ac.signal, startMs: start, onStatus: (k, s) => seen.push([k, s]) });
        await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
        ac.abort();
        const r = await p;
        expect(urls()).toEqual([L.BASE + 'logs']);
        expect(r.status).toEqual({ traffic: 'none', weather: 'none' });
        expect(seen.sort()).toEqual([['traffic', 'none'], ['weather', 'none']]);
    });
});
