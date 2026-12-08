/**
 * PR B / B5: DiagLog buffers in memory and saves at most every FLUSH_MS.
 *
 * Every DiagLog.log() used to read the whole log from localStorage, parse it,
 * append, stringify and write it back -- dozens of times a second while the
 * Stratux link retries (at home), and the 200-entry cap meant the 10-13
 * dropouts pushed the earlier flight's entries out. Now: in memory, saved every
 * few seconds (errors at once, so a crash right after one still has it), cap
 * raised. Same storage key (flypi_diag_log).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const src = readFileSync('web/app.js', 'utf8');
const start = src.indexOf('const DiagLog = (() => {');
const end = src.indexOf('})();', start) + '})();'.length;
const makeDiagLog = () => new Function(src.slice(start, end) + '\nreturn DiagLog;')();
const KEY = 'flypi_diag_log';
const stored = () => JSON.parse(localStorage.getItem(KEY) || '[]');

describe('DiagLog buffering (B5)', () => {
    beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
    afterEach(() => vi.useRealTimers());

    it('100 entries in a burst: at most one save during the burst, all saved after FLUSH_MS', () => {
        const D = makeDiagLog();
        const setItem = vi.spyOn(Storage.prototype, 'setItem');
        for (let i = 0; i < 100; i++) D.log('stratux', `msg ${i}`);
        expect(setItem.mock.calls.filter(([k]) => k === KEY).length).toBeLessThanOrEqual(1);
        expect(D.entries).toHaveLength(100);                 // readable at once
        vi.advanceTimersByTime(D.FLUSH_MS);
        expect(stored()).toHaveLength(100);
        setItem.mockRestore();
    });

    it('an error is saved at once', () => {
        const D = makeDiagLog();
        D.log('stratux', 'routine');
        D.log('error', 'something broke');
        expect(stored().map((e) => e.msg)).toEqual(['routine', 'something broke']);
    });

    it('keeps the newest MAX entries (raised from 200)', () => {
        const D = makeDiagLog();
        expect(D.MAX).toBeGreaterThanOrEqual(1000);
        for (let i = 0; i < D.MAX + 25; i++) D.log('x', `m${i}`);
        vi.advanceTimersByTime(D.FLUSH_MS);
        const s = stored();
        expect(s).toHaveLength(D.MAX);
        expect(s[0].msg).toBe('m25');
    });

    it('carries on from what an earlier run saved', () => {
        localStorage.setItem(KEY, JSON.stringify([{ t: '2026-10-14T16:00:00Z', cat: 'init', msg: 'old run' }]));
        const D = makeDiagLog();
        D.log('init', 'new run');
        vi.advanceTimersByTime(D.FLUSH_MS);
        expect(stored().map((e) => e.msg)).toEqual(['old run', 'new run']);
    });

    it('clear() empties memory and storage, and stays clear', () => {
        const D = makeDiagLog();
        D.log('x', 'a');
        D.clear();
        vi.advanceTimersByTime(D.FLUSH_MS);
        expect(D.entries).toEqual([]);
        expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('entry shape unchanged (t, cat, msg, optional d)', () => {
        const D = makeDiagLog();
        D.log('gps', 'fix', { q: 2 });
        D.log('gps', 'no data');
        expect(D.entries[0]).toEqual({ t: expect.any(String), cat: 'gps', msg: 'fix', d: { q: 2 } });
        expect('d' in D.entries[1]).toBe(false);
    });
});

// PR B critical review #9.
describe('DiagLog buffering: review fixes (#9)', () => {
    beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
    afterEach(() => vi.useRealTimers());

    it('data is copied when logged: a later change to the object does not alter the entry', () => {
        const D = makeDiagLog();
        const obj = { q: 1 };
        D.log('gps', 'fix', obj);
        obj.q = 2;
        vi.advanceTimersByTime(D.FLUSH_MS);
        expect(D.entries[0].d).toEqual({ q: 1 });
        expect(stored()[0].d).toEqual({ q: 1 });
    });

    it('data that cannot be serialised does not stop the log being saved', () => {
        const D = makeDiagLog();
        const circular = { a: 1 };
        circular.self = circular;
        D.log('x', 'circular', circular);
        D.log('x', 'after');
        vi.advanceTimersByTime(D.FLUSH_MS);
        expect(stored().map((e) => e.msg)).toEqual(['circular', 'after']);
        expect(typeof stored()[0].d).toBe('string');
    });

    it('an error storm: at most one save a second, every error saved within a second', () => {
        const D = makeDiagLog();
        const setItem = vi.spyOn(Storage.prototype, 'setItem');
        const saves = () => setItem.mock.calls.filter(([k]) => k === KEY).length;
        for (let i = 0; i < 50; i++) { D.log('error', `e${i}`); vi.advanceTimersByTime(20); }   // 1 s of errors at 50/s
        expect(saves()).toBeLessThanOrEqual(2);
        expect(stored()[0].msg).toBe('e0');                  // the first one went at once
        vi.advanceTimersByTime(D.ERROR_FLUSH_MS);
        expect(stored()).toHaveLength(50);
        expect(saves()).toBeLessThanOrEqual(3);
        setItem.mockRestore();
    });

    it('a routine entry is saved when the app goes off screen, and on pagehide', () => {
        const D = makeDiagLog();
        D.log('x', 'pending 1');
        const off = new Event('flytab:screen');
        off.onScreen = false;
        window.dispatchEvent(off);
        expect(stored().map((e) => e.msg)).toEqual(['pending 1']);
        D.log('x', 'pending 2');
        window.dispatchEvent(new Event('pagehide'));
        expect(stored().map((e) => e.msg)).toEqual(['pending 1', 'pending 2']);
    });

    it('coming back on screen does not save (nothing to do)', () => {
        const D = makeDiagLog();
        D.log('x', 'pending');
        const on = new Event('flytab:screen');
        on.onScreen = true;
        window.dispatchEvent(on);
        expect(localStorage.getItem(KEY)).toBeNull();
    });
});

// 12-03: 991 of 1,000 entries were Stratux reconnect messages logged at home,
// which evicted the previous flight's diagnostics. The stratux category may
// hold at most NOISY_CAPS.stratux entries once the log is full.
describe('noisy-category cap', () => {
    beforeEach(() => { vi.useFakeTimers(); localStorage.clear(); });
    afterEach(() => vi.useRealTimers());

    const count = (list, cat) => list.filter((e) => e.cat === cat).length;

    it('exposes NOISY_CAPS with stratux at 300', () => {
        const D = makeDiagLog();
        expect(D.NOISY_CAPS).toEqual({ stratux: 300 });
    });

    it('flooding with stratux keeps every other entry', () => {
        const D = makeDiagLog();
        D.log('engine', 'e0');
        D.log('recorder', 'r0');
        D.log('error', 'x0');
        for (let i = 0; i < 2000; i++) D.log('stratux', `s${i}`);
        vi.advanceTimersByTime(D.FLUSH_MS);
        const s = stored();
        expect(s).toHaveLength(1000);
        const msgs = s.map((e) => e.msg);
        expect(msgs).toContain('e0');
        expect(msgs).toContain('r0');
        expect(msgs).toContain('x0');
        // 1000 - 3 others: the cap only bites when other categories need the room.
        expect(count(s, 'stratux')).toBe(997);
        expect(msgs[msgs.length - 1]).toBe('s1999');
    });

    it('others reclaim room from stratux', () => {
        const D = makeDiagLog();
        for (let i = 0; i < 1000; i++) { D.log('stratux', `s${i}`); vi.advanceTimersByTime(1); }
        for (let i = 0; i < 900; i++) { D.log('engine', `e${i}`); vi.advanceTimersByTime(1); }
        vi.advanceTimersByTime(D.FLUSH_MS);
        const s = stored();
        expect(s).toHaveLength(1000);
        // First 700 engine adds each drop a stratux while stratux > 300; the
        // next 200 drop the oldest overall, which is still stratux.
        expect(count(s, 'engine')).toBe(900);
        expect(count(s, 'stratux')).toBe(100);
        expect(s[0].cat).toBe('stratux');
        expect(s[0].msg).toBe('s900');
        expect(s[s.length - 1].cat).toBe('engine');
        for (let i = 1; i < s.length; i++) expect(s[i].t >= s[i - 1].t).toBe(true);
    });

    it('upgrade: a flooded log sheds stratux, not older engine entries', () => {
        const base = Date.parse('2026-12-03T00:00:00Z');
        const seed = [];
        for (let i = 0; i < 9; i++) seed.push({ t: new Date(base + i * 1000).toISOString(), cat: 'engine', msg: `seed${i}` });
        for (let i = 0; i < 991; i++) seed.push({ t: new Date(base + (9 + i) * 1000).toISOString(), cat: 'stratux', msg: `old${i}` });
        localStorage.setItem(KEY, JSON.stringify(seed));
        const D = makeDiagLog();
        D.log('engine', 'new');
        vi.advanceTimersByTime(D.FLUSH_MS);
        const s = stored();
        expect(s).toHaveLength(1000);
        const msgs = s.map((e) => e.msg);
        for (let i = 0; i < 9; i++) expect(msgs).toContain(`seed${i}`);
        expect(count(s, 'stratux')).toBe(990);
        expect(msgs).not.toContain('old0');
        expect(msgs[msgs.length - 1]).toBe('new');
    });
});
