/**
 * FlightNormal: features, radio-MP and altitude-glitch filters, qualifying rows (pure, no DOM).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
const F = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const N = load('web/cockpit/flight-normal.js', 'FlightNormal');

const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);
const secs = (n) => Array.from({ length: n }, (_, i) => T0 + i * 1000);
const arr = (n, f) => Float64Array.from({ length: n }, (_, i) => f(i));

/** 1 Hz synthetic recording; per-column functions of the second override the cruise defaults. */
function make(n, over = {}, omit = []) {
    const def = {
        'MP': () => 23, 'RPM': () => 2400, 'Fuel Flow': () => 9, 'altitude_ft': () => 6000,
        'Carb Temp': () => 60, 'speed_kts': () => 120,
        'CHT 1': () => 350, 'CHT 2': () => 340, 'CHT 3': () => 330, 'CHT 4': () => 345,
        'EGT 1': () => 1400, 'EGT 2': () => 1390, 'EGT 3': () => 1380, 'EGT 4': () => 1410,
        'Oil Temp': () => 190, 'Oil Pressure': () => 70,
    };
    const columns = Object.create(null);
    for (const [k, f] of Object.entries({ ...def, ...over })) if (!omit.includes(k)) columns[k] = arr(n, f);
    return { times: secs(n), columns };
}

describe('trailingMean', () => {
    const t = secs(200);
    const ones = new Float64Array(200).fill(1);
    it('window (t-60s, t] includes t and excludes t-60s', () => {
        const col = arr(200, (i) => i);
        const m = F.trailingMean(t, col, 60000, 1);
        expect(m[100]).toBeCloseTo((41 + 100) / 2, 9);   // rows 41..100 = 60 values
    });
    it('29 finite values give NaN, 30 give the mean', () => {
        const m = F.trailingMean(t, ones, 60000, 30);
        expect(Number.isNaN(m[28])).toBe(true);   // 29 values
        expect(m[29]).toBe(1);                    // 30 values
    });
    it('NaN cells are skipped', () => {
        const col = arr(200, (i) => (i % 2 ? NaN : 4));
        const m = F.trailingMean(t, col, 60000, 30);
        expect(m[100]).toBe(4);
        const sparse = arr(200, (i) => (i < 150 && i > 100 ? NaN : 4));
        expect(Number.isNaN(F.trailingMean(t, sparse, 60000, 30)[145])).toBe(true);
    });
    it('a 10-minute gap leaves the first 29 rows after it NaN', () => {
        const times = [...secs(100), ...Array.from({ length: 100 }, (_, i) => T0 + 700000 + i * 1000)];
        const m = F.trailingMean(times, new Float64Array(200).fill(2), 60000, 30);
        expect(m[99]).toBe(2);
        for (let i = 100; i < 129; i++) expect(Number.isNaN(m[i])).toBe(true);
        expect(m[129]).toBe(2);
    });
});

describe('filterRadioMp', () => {
    const base = (n, f) => arr(n, f);
    const flat = (n, v) => new Float64Array(n).fill(v);
    it('a 5 s +3 spike with flat RPM and FF returns the pre-rise MP', () => {
        const mp = base(40, (i) => (i >= 10 && i < 15 ? 26 : 23));
        const out = N.filterRadioMp(secs(40), mp, flat(40, 2400), flat(40, 9));
        for (let i = 0; i < 40; i++) expect(out[i]).toBe(23);
        expect(mp[10]).toBe(26);   // input untouched
    });
    it('a +3 step that stays up 60 s is kept', () => {
        const mp = base(100, (i) => (i >= 10 && i < 70 ? 26 : 23));
        const out = N.filterRadioMp(secs(100), mp, flat(100, 2400), flat(100, 9));
        expect(out[20]).toBe(26);
    });
    it('a 5 s spike with RPM +100 is kept', () => {
        const mp = base(40, (i) => (i >= 10 && i < 15 ? 26 : 23));
        const rpm = base(40, (i) => (i >= 10 && i < 15 ? 2500 : 2400));
        const out = N.filterRadioMp(secs(40), mp, rpm, flat(40, 9));
        expect(out[12]).toBe(26);
    });
    it('a spike lasting 9 s is kept', () => {
        const mp = base(40, (i) => (i >= 10 && i < 19 ? 26 : 23));
        const out = N.filterRadioMp(secs(40), mp, flat(40, 2400), flat(40, 9));
        expect(out[12]).toBe(26);
    });
    it('the input array is unchanged', () => {
        const mp = base(40, (i) => (i >= 10 && i < 15 ? 26 : 23));
        const copy = Float64Array.from(mp);
        const out = N.filterRadioMp(secs(40), mp, flat(40, 2400), flat(40, 9));
        expect(out).not.toBe(mp);
        expect(Array.from(mp)).toEqual(Array.from(copy));
    });
});

describe('filterAltGlitch', () => {
    it('8000 -> 0 -> 8000 over 1 s gives NaN at the 0', () => {
        const alt = Float64Array.from([8000, 8000, 0, 8000, 8000]);
        const out = N.filterAltGlitch(secs(5), alt);
        expect(Array.from(out).map((v) => (Number.isNaN(v) ? 'nan' : v))).toEqual([8000, 8000, 'nan', 8000, 8000]);
        expect(alt[2]).toBe(0);
    });
    it('an 8000 -> 5500 step that stays down is kept', () => {
        const alt = arr(30, (i) => (i < 10 ? 8000 : 5500));
        const out = N.filterAltGlitch(secs(30), alt);
        expect(Array.from(out)).toEqual(Array.from(alt));
    });
});

describe('rows', () => {
    it('exposes the pinned constants', () => {
        expect(N.INPUTS).toEqual(['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts']);
        expect(N.OUTPUTS).toEqual(['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4']);
        expect([N.N_TERMS, N.N_OUT, N.FEATURE_VERSION]).toEqual([16, 8, 1]);
    });
    it('qualifying needs speed > 70 and RPM > 1800, after a 300 s warm-up', () => {
        const n = 400;
        const r = N.rows(make(n, {
            'speed_kts': (i) => (i === 320 ? 70 : i === 330 ? 71 : 71 + 0),
            'RPM': (i) => (i === 320 ? 2400 : i === 330 ? 1800 : i === 340 ? 1801 : 2000),
        }));
        expect(r.n).toBe(n);
        expect(r.q[320]).toBe(0);   // speed 70
        expect(r.q[330]).toBe(0);   // RPM 1800
        expect(r.q[340]).toBe(1);   // 71 kt, 1801 rpm
        expect(r.q[0]).toBe(0);     // no 60 s history yet
    });
    it('a CHT of 0 disqualifies the row', () => {
        const r = N.rows(make(400, { 'CHT 3': (i) => (i === 350 ? 0 : 330) }));
        expect(r.q[349]).toBe(1);
        expect(r.q[350]).toBe(0);
    });
    it('cruise needs altitude range < 300 ft over 120 s', () => {
        const flat = N.rows(make(400));
        expect(flat.cruise[399]).toBe(1);
        expect(flat.q[399]).toBe(1);
        const climb = N.rows(make(400, { 'altitude_ft': (i) => 6000 + (i / 120) * 400 }));
        expect(climb.q[399]).toBe(1);
        expect(climb.cruise[399]).toBe(0);
    });
    it('cruise needs speed > 100 and RPM within 2200-2500', () => {
        const slow = N.rows(make(400, { 'speed_kts': () => 90 }));
        expect(slow.q[399]).toBe(1);
        expect(slow.cruise[399]).toBe(0);
        const lowRpm = N.rows(make(400, { 'RPM': () => 2100 }));
        expect(lowRpm.cruise[399]).toBe(0);
    });
    it('exposes the centring references and scales', () => {
        expect(N.REF).toEqual({ 'MP': 24, 'RPM': 2400, 'Fuel Flow': 8, 'altitude_ft': 6000, 'Carb Temp': 50, 'speed_kts': 140 });
        expect(N.SCALE).toEqual({ 'MP': 1, 'RPM': 100, 'Fuel Flow': 1, 'altitude_ft': 1000, 'Carb Temp': 10, 'speed_kts': 10 });
    });
    it('features are trailing means, centred on the cruise reference, scaled, then squared', () => {
        const n = 400;
        const data = make(n, {
            'MP': (i) => 22 + (i % 5) * 0.3, 'RPM': (i) => 2300 + (i % 7) * 10, 'Fuel Flow': (i) => 9 + (i % 3) * 0.2,
            'altitude_ft': (i) => 5500 + (i % 4) * 20, 'Carb Temp': (i) => 60 + (i % 6), 'speed_kts': (i) => 120 + (i % 9),
        });
        const r = N.rows(data);
        const c = data.columns, t = data.times;
        const m60 = (k) => F.trailingMean(t, c[k], 60000, 30), m300 = (k) => F.trailingMean(t, c[k], 300000, 150);
        const MP60 = m60('MP'), RPM60 = m60('RPM'), FF60 = m60('Fuel Flow'), ALT60 = m60('altitude_ft');
        const CARB60 = m60('Carb Temp'), SPD60 = m60('speed_kts');
        const MP300 = m300('MP'), FF300 = m300('Fuel Flow'), SPD300 = m300('speed_kts');
        const i = 399, b = i * 16;
        expect(r.q[i]).toBe(1);
        expect(r.X[b]).toBe(1);
        expect(r.X[b + 1]).toBe(MP60[i] - 24);
        expect(r.X[b + 2]).toBe((RPM60[i] - 2400) / 100);
        expect(r.X[b + 3]).toBe(FF60[i] - 8);
        expect(r.X[b + 4]).toBe((ALT60[i] - 6000) / 1000);
        expect(r.X[b + 5]).toBe((CARB60[i] - 50) / 10);
        expect(r.X[b + 6]).toBe((SPD60[i] - 140) / 10);
        expect(r.X[b + 7]).toBe(MP300[i] - 24);
        expect(r.X[b + 8]).toBe(FF300[i] - 8);
        expect(r.X[b + 9]).toBe((SPD300[i] - 140) / 10);
        expect(r.X[b + 10]).toBe((MP60[i] - 24) ** 2);
        expect(r.X[b + 11]).toBe(((RPM60[i] - 2400) / 100) ** 2);
        expect(r.X[b + 15]).toBe(((SPD60[i] - 140) / 10) ** 2);
        for (let k = 1; k <= 9; k++) expect(r.X[b + k], `term ${k}`).not.toBe(0);
        expect(r.Y[i * 8]).toBe(350);
        expect(r.maxSpeed).toBe(128);
        expect(r.oilT[i]).toBe(190);
        expect(r.oilP[i]).toBe(70);
    });
    it('a reading at the reference gives 0 for its term and its square', () => {
        const r = N.rows(make(400, { 'MP': () => 24, 'RPM': () => 2400, 'speed_kts': () => 140 }));
        const b = 399 * 16;
        expect([r.X[b + 1], r.X[b + 2], r.X[b + 6], r.X[b + 7], r.X[b + 9], r.X[b + 10], r.X[b + 11], r.X[b + 15]])
            .toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
        expect(r.X[b + 3]).toBeCloseTo(1, 12);    // fuel flow 9 - 8
        expect(r.X[b + 5]).toBeCloseTo(1, 12);    // carb (60 - 50) / 10
    });
    it('X has 16 columns per row and none is identically 0 over qualifying rows', () => {
        const n = 400;
        // every input off its reference, so a zero column would be a wiring bug
        const r = N.rows(make(n, { 'RPM': () => 2350, 'altitude_ft': () => 5500 }));
        expect(r.X.length).toBe(n * 16);
        expect(r.q[399]).toBe(1);
        for (let k = 0; k < 16; k++) {
            let nonzero = false;
            for (let i = 0; i < n; i++) if (r.q[i] && r.X[i * 16 + k] !== 0) nonzero = true;
            expect(nonzero, `column ${k}`).toBe(true);
        }
    });
    it('no Carb Temp column: every q is 0 and nothing throws', () => {
        const r = N.rows(make(400, {}, ['Carb Temp']));
        expect(r.q.every((v) => v === 0)).toBe(true);
        expect(r.cruise.every((v) => v === 0)).toBe(true);
    });
});
