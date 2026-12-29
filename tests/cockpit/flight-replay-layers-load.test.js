/**
 * Flight debrief replay: streaming loader for the recorded traffic and weather files.
 * Synthetic data only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';

globalThis.FlightReplayData = new Function(readFileSync('web/cockpit/flight-replay-data.js', 'utf8') + '\nreturn FlightReplayData;')();
globalThis.FisbNexrad = { REGIONAL_HOLD_MS: 900000, CONUS_HOLD_MS: 1800000, _productOf: () => 'regional' };
const { FlightReplayLayers: L } = new Function(
    readFileSync('web/cockpit/flight-replay-layers.js', 'utf8') + '\nreturn { FlightReplayLayers };')();

const enc = new TextEncoder();

/** A fake fetch Response whose body yields the given chunks (strings or Uint8Arrays). */
function resp(chunks, { ok = true, status = 200, length = null, hang = false, cancel = vi.fn() } = {}) {
    const q = chunks.map((c) => (typeof c === 'string' ? enc.encode(c) : c));
    return {
        ok, status,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' && length !== null ? String(length) : null) },
        body: { getReader: () => ({
            read: () => {
                if (q.length) return Promise.resolve({ done: false, value: q.shift() });
                if (hang) return new Promise(() => {});
                return Promise.resolve({ done: true, value: undefined });
            },
            cancel,
        }) },
    };
}
const useFetch = (map) => { globalThis.fetch = vi.fn(async (url) => { const r = map(url); if (r instanceof Error) throw r; return r; }); };

afterEach(() => { vi.useRealTimers(); delete globalThis.fetch; delete globalThis.DiagLog; });

describe('companionNames', () => {
    it('rejects names outside the accepted pattern', () => {
        expect(L.companionNames('../x.csv')).toBeNull();
        expect(L.companionNames('a b.csv')).toBeNull();
        expect(L.companionNames('x.ndjson')).toBeNull();
    });
    it('derives both names from the stem', () => {
        const n = L.companionNames('20261218_KLKR-KTTA.csv');
        expect(n.weather).toBe('20261218_KLKR-KTTA_weather.ndjson');
        expect(n.traffic).toBe('20261218_KLKR-KTTA_traffic.ndjson');
    });
    it('serves from the tablet file server', () => {
        expect(L.BASE).toBe('http://localhost:9090/flights/');
    });
});

describe('streamLines', () => {
    it('delivers a line split across chunks whole, and a final line with no newline', async () => {
        const lines = [];
        const r = await L.streamLines('u', { maxBytes: 1000, stallMs: 1000, onLine: (l) => lines.push(l) });
        expect(r.status).toBe('none'); // no fetch defined yet -> error -> none
        useFetch(() => resp(['{"a":1}\n{"b"', ':2}\n{"c":3}']));
        const got = [];
        const r2 = await L.streamLines('u', { maxBytes: 1000, stallMs: 1000, onLine: (l) => got.push(l) });
        expect(got).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
        expect(r2.status).toBe('ok');
        expect(r2.bytes).toBe(enc.encode('{"a":1}\n{"b":2}\n{"c":3}').length);
    });
    it('reassembles a multi-byte character split across chunks', async () => {
        const b = enc.encode('é\n'); // 2-byte char then newline
        useFetch(() => resp([b.slice(0, 1), b.slice(1)]));
        const got = [];
        await L.streamLines('u', { maxBytes: 1000, stallMs: 1000, onLine: (l) => got.push(l) });
        expect(got).toEqual(['é']);
    });
    it('returns none on 404 and on a network error, never throwing', async () => {
        useFetch(() => resp([], { ok: false, status: 404 }));
        expect((await L.streamLines('u', { maxBytes: 10, stallMs: 10, onLine() {} })).status).toBe('none');
        useFetch(() => new Error('net'));
        expect((await L.streamLines('u', { maxBytes: 10, stallMs: 10, onLine() {} })).status).toBe('none');
    });
    it('reads up to maxBytes when Content-Length is over the cap, then reports part', async () => {
        const chunk = 'x'.repeat(49) + '\n';
        useFetch(() => resp([chunk, chunk, chunk, chunk], { length: 200 }));
        const r = await L.streamLines('u', { maxBytes: 100, stallMs: 1000, onLine() {} });
        expect(r.status).toBe('part');
        expect(r.bytes).toBeLessThanOrEqual(150);
    });
    it('reports part when the bytes read pass maxBytes', async () => {
        const chunk = 'x'.repeat(49) + '\n';
        useFetch(() => resp([chunk, chunk, chunk]));
        const r = await L.streamLines('u', { maxBytes: 100, stallMs: 1000, onLine() {} });
        expect(r.status).toBe('part');
        expect(r.bytes).toBe(150);
    });
    it('reports ok when the file ends exactly at maxBytes', async () => {
        useFetch(() => resp(['x'.repeat(99) + '\n']));
        expect((await L.streamLines('u', { maxBytes: 100, stallMs: 1000, onLine() {} })).status).toBe('ok');
    });
    it('stops with part and cancels the reader when no chunk arrives for stallMs', async () => {
        vi.useFakeTimers();
        const cancel = vi.fn();
        useFetch(() => resp([], { hang: true, cancel }));
        const p = L.streamLines('u', { maxBytes: 1000, stallMs: 15000, onLine() {} });
        await vi.advanceTimersByTimeAsync(15001);
        const r = await p;
        expect(r.status).toBe('part');
        expect(cancel).toHaveBeenCalled();
    });
    it('stops on abort after the first chunk with part and no later onLine', async () => {
        const ac = new AbortController();
        useFetch(() => resp(['a\nb\n', 'c\n', 'd\n']));
        const got = [];
        const r = await L.streamLines('u', { maxBytes: 1000, stallMs: 1000, signal: ac.signal,
            onLine: (l) => { got.push(l); ac.abort(); } });
        expect(r.status).toBe('part');
        expect(got).toEqual(['a']);
    });
    it('abort while a read is pending: cancels the reader at once, the read resolves done, status part', async () => {
        // Like a real ReadableStream reader: a pending read() resolves { done: true } when cancel() is called.
        let pending = null;
        let reads = 0;
        const cancel = vi.fn(() => { if (pending) { pending({ done: true, value: undefined }); pending = null; } return Promise.resolve(); });
        const q = [enc.encode('a\n')];
        globalThis.fetch = vi.fn(async () => ({
            ok: true, status: 200, headers: { get: () => null },
            body: { getReader: () => ({
                read: () => { reads++; return q.length ? Promise.resolve({ done: false, value: q.shift() }) : new Promise((r) => { pending = r; }); },
                cancel,
            }) },
        }));
        const ac = new AbortController();
        const got = [];
        const p = L.streamLines('u', { maxBytes: 1000, stallMs: 60000, signal: ac.signal, onLine: (l) => got.push(l) });
        await vi.waitFor(() => expect(pending).not.toBeNull());   // paused on the second read
        expect(reads).toBe(2);
        ac.abort();
        expect(cancel).toHaveBeenCalled();                          // by the abort listener itself, not later
        const r = await p;                                          // does not wait for the 60 s stall timer
        expect(r.status).toBe('part');
        expect(got).toEqual(['a']);
    });
    it('removes its abort listener when the stream ends', async () => {
        const ac = new AbortController();
        const add = vi.spyOn(ac.signal, 'addEventListener');
        const rem = vi.spyOn(ac.signal, 'removeEventListener');
        useFetch(() => resp(['a\n']));
        expect((await L.streamLines('u', { maxBytes: 1000, stallMs: 1000, signal: ac.signal, onLine() {} })).status).toBe('ok');
        const fn = add.mock.calls.find((c) => c[0] === 'abort')[1];
        expect(rem).toHaveBeenCalledWith('abort', fn);
    });
    it('cancels the reader when onLine throws, and still resolves', async () => {
        const cancel = vi.fn();
        useFetch(() => resp(['a\nb\n', 'c\n'], { cancel }));
        const r = await L.streamLines('u', { maxBytes: 1000, stallMs: 1000, onLine: () => { throw new Error('boom'); } });
        expect(cancel).toHaveBeenCalled();
        expect(r.status).toBe('part');
    });
    it('with a signal, read chunks are not kept until the load ends (memory stays bounded)', async () => {
        // A full GC after every line; the ArrayBuffer memory must not grow with the bytes read.
        // Before the fix it grew by one chunk per read (30 MiB here); without the signal it never did.
        const v8 = await import('node:v8');
        const vm = await import('node:vm');
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc');
        const MiB = 1048576, N = 30;
        let i = 0;
        const body = new ReadableStream({ pull(c) {
            if (i++ >= N) { c.close(); return; }
            const u = new Uint8Array(MiB).fill(120); u[MiB - 1] = 10; c.enqueue(u);
        } }, { highWaterMark: 0 });
        globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, headers: { get: () => null }, body }));
        const seen = [];
        const ac = new AbortController();
        const r = await L.streamLines('u', { maxBytes: 100 * MiB, stallMs: 15000, signal: ac.signal,
            onLine: () => { gc(); seen.push(process.memoryUsage().arrayBuffers); } });
        expect(r.status).toBe('ok');
        expect(seen.length).toBe(N);
        expect((seen[N - 1] - seen[0]) / MiB).toBeLessThan(5);
    });
    it('does not deliver a truncated trailing fragment when it stops early', async () => {
        useFetch(() => resp(['aa\nbb', 'cc']));
        const got = [];
        const r = await L.streamLines('u', { maxBytes: 5, stallMs: 1000, onLine: (l) => got.push(l) });
        expect(r.status).toBe('part');
        expect(got).toEqual(['aa']);
    });
});

describe('load', () => {
    const tline = (ts) => JSON.stringify({ t: 0, ts, targets: [{ icao: 'A1B2C3', lat: 35, lon: -80, altFt: 3000, hdg: 90 }] });
    const wHeader = JSON.stringify({ version: 1, t0: 1000 });
    const wMetar = JSON.stringify({ t: 5, type: 'metar', icao: 'KAAA', raw: 'R', observed_at: 'x', cat: 'VFR' });

    it('sorts traffic by ms (stable) even when lines arrive out of order', async () => {
        useFetch((u) => u.endsWith('_traffic.ndjson')
            ? resp([[tline(3000), tline(1000), tline(2000), 'garbage'].join('\n') + '\n'])
            : resp([wHeader + '\n' + wMetar + '\n']));
        const r = await L.load('f.csv', {});
        expect(r.traffic.map((s) => s.ms)).toEqual([1000, 2000, 3000]);
        expect(r.status).toEqual({ traffic: 'ok', weather: 'ok' });
        expect(r.weather.metars.get('KAAA')).toHaveLength(1);
    });
    it('reports a weather file with only a header as none', async () => {
        const seen = [];
        useFetch((u) => u.endsWith('_traffic.ndjson') ? resp([tline(1000) + '\n']) : resp([wHeader + '\n']));
        const r = await L.load('f.csv', { onStatus: (k, s) => seen.push([k, s]) });
        expect(r.status.weather).toBe('none');
        expect(r.status.traffic).toBe('ok');
        expect(seen).toContainEqual(['weather', 'none']);
        expect(seen).toContainEqual(['traffic', 'ok']);
    });
    it('returns none for both on an unacceptable name, without fetching', async () => {
        useFetch(() => resp([]));
        const r = await L.load('../x.csv', {});
        expect(r.status).toEqual({ traffic: 'none', weather: 'none' });
        expect(globalThis.fetch).not.toHaveBeenCalled();
    });
    it('logs one line per file with the clock difference, and never rejects when logging throws', async () => {
        const log = vi.fn();
        globalThis.DiagLog = { log };
        useFetch((u) => u.endsWith('_traffic.ndjson') ? resp([tline(1002000) + '\n']) : resp([wHeader + '\n' + wMetar + '\n']));
        await L.load('f.csv', {});
        expect(log).toHaveBeenCalledTimes(2);
        const w = log.mock.calls.map((c) => c[1]).find((m) => m.includes('weather'));
        expect(w).toContain('-2000'); // t0*1000 - first traffic ms = 1000000 - 1002000
        globalThis.DiagLog = { log: () => { throw new Error('x'); } };
        await expect(L.load('f.csv', {})).resolves.toBeTruthy();
    });
});
