/**
 * Flight debrief replay: pure data helpers (track segments, moment values, playback step).
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

globalThis.FlightPlotsData = new Function(readFileSync('web/cockpit/flight-plots-data.js', 'utf8') + '\nreturn FlightPlotsData;')();
const FlightReplayData = new Function(readFileSync('web/cockpit/flight-replay-data.js', 'utf8') + '\nreturn FlightReplayData;')();

const T0 = Date.UTC(2026, 10, 14, 15, 0, 0);
/** rows: { t (ms from T0), lat, lon, gs, course, alt, cht: [4], ff, mp, rpm }; undefined -> NaN. */
function mk(rows, { noLatLon = false } = {}) {
    const col = (f) => Float64Array.from(rows, (r) => (r[f] === undefined ? NaN : r[f]));
    const columns = Object.create(null);
    if (!noLatLon) { columns.latitude = col('lat'); columns.longitude = col('lon'); }
    columns.speed_kts = col('gs');
    columns.course = col('course');
    columns.altitude_ft = col('alt');
    columns.MP = col('mp');
    columns.RPM = col('rpm');
    if (rows.some((r) => 'ff' in r)) columns['Fuel Flow'] = col('ff');
    for (let c = 0; c < 4; c++) columns['CHT ' + (c + 1)] = Float64Array.from(rows, (r) => (r.cht ? r.cht[c] : NaN));
    for (let c = 0; c < 4; c++) columns['EGT ' + (c + 1)] = Float64Array.from(rows, (r) => (r.egt ? r.egt[c] : NaN));
    columns.Final_Percent_Power = col('pwr');
    return { times: rows.map((r) => T0 + r.t), columns };
}
const secs = (n, f) => Array.from({ length: n }, (_, i) => ({ t: i * 1000, lat: 40 + i * 0.0001, lon: -100, gs: 100, ...(f ? f(i) : {}) }));

describe('track', () => {
    it('is one segment for a clean run', () => {
        expect(FlightReplayData.track(mk(secs(5))).segments).toEqual([[0, 1, 2, 3, 4]]);
    });
    it('breaks at a 6000 ms gap', () => {
        const rows = secs(5);
        for (let i = 3; i < 5; i++) rows[i].t += 5000;   // 6000 ms between rows 2 and 3
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1, 2], [3, 4]]);
    });
    it('breaks at a blank lat', () => {
        const rows = secs(5);
        rows[2].lat = undefined;
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1], [3, 4]]);
    });
    it('breaks at lat=0 lon=0', () => {
        const rows = secs(5);
        rows[2].lat = 0; rows[2].lon = 0;
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1], [3, 4]]);
    });
    it('splits a 0.2 deg jump in 1 s', () => {
        const rows = secs(4);
        rows[2].lat += 0.2; rows[3].lat += 0.2;
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1], [2, 3]]);
    });
    it('keeps the first 5 s of a frozen position at 120 kt, then breaks', () => {
        const rows = Array.from({ length: 9 }, (_, i) => ({ t: i * 1000, lat: 40, lon: -100, gs: 120 }));
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1, 2, 3, 4, 5]]);
    });
    it('starts a new segment when a frozen position moves again', () => {
        const rows = Array.from({ length: 9 }, (_, i) => ({ t: i * 1000, lat: 40, lon: -100, gs: 120 }));
        rows.push({ t: 9000, lat: 40.001, lon: -100, gs: 120 }, { t: 10000, lat: 40.002, lon: -100, gs: 120 });
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1, 2, 3, 4, 5], [9, 10]]);
    });
    it('does not break an 8 s identical position at 0 kt', () => {
        const rows = Array.from({ length: 9 }, (_, i) => ({ t: i * 1000, lat: 40, lon: -100, gs: 0 }));
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8]]);
    });
    it('does not break a frozen position with unknown speed', () => {
        const rows = Array.from({ length: 9 }, (_, i) => ({ t: i * 1000, lat: 40, lon: -100 }));
        expect(FlightReplayData.track(mk(rows)).segments).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8]]);
    });
});

describe('hasPosition', () => {
    it('is false without lat/lon columns', () => {
        expect(FlightReplayData.hasPosition(mk(secs(5), { noLatLon: true }))).toBe(false);
    });
    it('is false with a single position row', () => {
        const rows = secs(3);
        rows[0].lat = undefined; rows[2].lat = undefined;
        expect(FlightReplayData.hasPosition(mk(rows))).toBe(false);
    });
    it('is true for a clean run', () => {
        expect(FlightReplayData.hasPosition(mk(secs(5)))).toBe(true);
    });
});

describe('decimate', () => {
    it('keeps first and last and caps the length', () => {
        const seg = Array.from({ length: 11000 }, (_, i) => i);
        const d = FlightReplayData.decimate(seg, 3000);
        expect(d[0]).toBe(0);
        expect(d[d.length - 1]).toBe(10999);
        expect(d.length).toBeLessThanOrEqual(3000);
        expect(d.every((v, i) => i === 0 || v > d[i - 1])).toBe(true);
    });
    it('returns a short segment unchanged', () => {
        const seg = [4, 5, 6];
        expect(FlightReplayData.decimate(seg, 3000)).toEqual([4, 5, 6]);
    });
});

describe('positionAt', () => {
    it('is a fix inside a segment', () => {
        const data = mk(secs(5, (i) => ({ course: 90 })));
        const p = FlightReplayData.positionAt(data, FlightReplayData.track(data), T0 + 2000);
        expect(p).toMatchObject({ idx: 2, lon: -100, course: 90, noFix: false });
        expect(p.lat).toBeCloseTo(40.0002, 6);
    });
    it('holds the last good row inside a frozen break', () => {
        // moves for 3 s, then freezes at row 2's position: rows 2..7 hold, rows 8+ are cut
        const rows = Array.from({ length: 12 }, (_, i) => ({ t: i * 1000, lat: 40 + Math.min(i, 2) * 0.001, lon: -100, gs: 120 }));
        const data = mk(rows);
        const tr = FlightReplayData.track(data);
        expect(tr.segments).toEqual([[0, 1, 2, 3, 4, 5, 6, 7]]);
        const p = FlightReplayData.positionAt(data, tr, T0 + 10000);
        expect(p.noFix).toBe(true);
        expect(p.idx).toBe(10);
        expect(p.lat).toBe(data.columns.latitude[7]);
        expect(p.lon).toBe(-100);
    });
    it('is no-fix inside a 60 s time gap, at the row before it', () => {
        const rows = secs(6);
        for (let i = 3; i < 6; i++) rows[i].t += 60000;
        const data = mk(rows);
        const p = FlightReplayData.positionAt(data, FlightReplayData.track(data), T0 + 30000);
        expect(p.noFix).toBe(true);
        expect(p.lat).toBe(data.columns.latitude[2]);
        expect(p.lon).toBe(-100);
        // exactly on a row at the far side of the gap is a fix again
        expect(FlightReplayData.positionAt(data, FlightReplayData.track(data), T0 + 63000).noFix).toBe(false);
    });
    it('uses the first segment row before the track starts', () => {
        const rows = secs(4);
        rows[0].lat = undefined;
        const data = mk(rows);
        const p = FlightReplayData.positionAt(data, FlightReplayData.track(data), T0);
        expect(p.noFix).toBe(true);
        expect(p.lat).toBeCloseTo(40.0001, 6);
    });
    it('is no-fix with nulls when there are no segments', () => {
        const data = mk(secs(3), { noLatLon: true });
        expect(FlightReplayData.positionAt(data, FlightReplayData.track(data), T0))
            .toEqual({ idx: -1, lat: null, lon: null, course: null, noFix: true });
    });
});

describe('advance', () => {
    const data = mk([{ t: 0 }, { t: 1000 }, { t: 2000 }, { t: 62000 }, { t: 63000 }, { t: 64000 }]);
    it('moves wallMs * speed', () => {
        const clean = mk(secs(40));
        expect(FlightReplayData.advance(clean, T0, 1000, 16)).toEqual({ ms: T0 + 16000, ended: false });
    });
    it('jumps a gap to the later row', () => {
        expect(FlightReplayData.advance(data, T0 + 1000, 1000, 16).ms).toBe(T0 + 62000);
    });
    it('with no rows returns ended', () => {
        expect(FlightReplayData.advance({ times: [], columns: {} }, T0, 1000, 4)).toEqual({ ms: T0, ended: true });
    });
    it('clamps to the end', () => {
        expect(FlightReplayData.advance(data, T0 + 63000, 5000, 60)).toEqual({ ms: T0 + 64000, ended: true });
    });
});

describe('barValues', () => {
    it('picks the hottest CHT and its cylinder', () => {
        const data = mk([{ t: 0, alt: 5500, gs: 118, rpm: 2400, mp: 23.5, ff: 9.8, cht: [350, 380, 362, 340] }]);
        expect(FlightReplayData.barValues(data, 0)).toMatchObject({
            zulu: '15:00:00', altFt: 5500, gsKt: 118, rpm: 2400, mp: 23.5, ff: 9.8, maxCht: { value: 380, cyl: 2 }
        });
    });
    it('returns all four CHTs and EGTs, the hottest EGT, and % power; a 0 EGT stays 0', () => {
        const data = mk([{ t: 0, cht: [350, 380, 362, 340], egt: [1400, 0, 1450, 1420], pwr: 72.5 }]);
        const b = FlightReplayData.barValues(data, 0);
        expect(b.cht).toEqual([350, 380, 362, 340]);
        expect(b.egt).toEqual([1400, 0, 1450, 1420]);
        expect(b.maxEgt).toEqual({ value: 1450, cyl: 3 });
        expect(b.pctPwr).toBe(72.5);
    });
    it('gives null for blank EGTs, blank % power and no maxEgt', () => {
        const b = FlightReplayData.barValues(mk([{ t: 0, rpm: 0 }]), 0);
        expect(b.egt).toEqual([null, null, null, null]);
        expect(b.cht).toEqual([null, null, null, null]);
        expect(b.maxEgt).toEqual({ value: null, cyl: null });
        expect(b.pctPwr).toBeNull();
    });
    it('mixture: the recorded Operating_Condition LEAN / RICH / PEAK reads LOP / ROP / PEAK; blank, unknown or absent is null', () => {
        const data = mk([{ t: 0 }, { t: 1000 }, { t: 2000 }, { t: 3000 }, { t: 4000 }]);
        data.text = { Operating_Condition: ['LEAN', 'RICH', 'PEAK', '', '---'] };
        expect([0, 1, 2, 3, 4].map((i) => FlightReplayData.barValues(data, i).mixture)).toEqual(['LOP', 'ROP', 'PEAK', null, null]);
        expect(FlightReplayData.barValues(mk([{ t: 0 }]), 0).mixture).toBeNull();   // no text at all
        const short = mk([{ t: 0 }, { t: 1000 }]);
        short.text = { Operating_Condition: ['LEAN'] };
        expect(FlightReplayData.barValues(short, 1).mixture).toBeNull();            // shorter than times
    });
    it('gives null for a missing Fuel Flow column and blank CHTs', () => {
        const data = mk([{ t: 0, rpm: 2400 }]);
        const b = FlightReplayData.barValues(data, 0);
        expect(b.ff).toBeNull();
        expect(b.altFt).toBeNull();
        expect(b.maxCht).toEqual({ value: null, cyl: null });
        expect(b.rpm).toBe(2400);
    });
});
