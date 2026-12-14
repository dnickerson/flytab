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
const NT = 18;   // terms per row since ruling R19 (16 + the Pi's LEAN and RICH state)

/**
 * 1 Hz synthetic recording; per-column functions of the second override the cruise defaults.
 * 'Operating_Condition' (the Pi's mixture state, a text cell) goes to data.text as parseCsv
 * puts it; omitting it leaves data.text out.
 */
function make(n, over = {}, omit = []) {
    const def = {
        'Operating_Condition': () => 'LEAN',
        'MP': () => 23, 'RPM': () => 2400, 'Fuel Flow': () => 9, 'altitude_ft': () => 6000,
        'Carb Temp': () => 60, 'speed_kts': () => 120,
        'CHT 1': () => 350, 'CHT 2': () => 340, 'CHT 3': () => 330, 'CHT 4': () => 345,
        'EGT 1': () => 1400, 'EGT 2': () => 1390, 'EGT 3': () => 1380, 'EGT 4': () => 1410,
        'Oil Temp': () => 190, 'Oil Pressure': () => 70,
    };
    const columns = Object.create(null);
    let text;
    for (const [k, f] of Object.entries({ ...def, ...over })) {
        if (omit.includes(k)) continue;
        if (k === 'Operating_Condition') text = { Operating_Condition: Array.from({ length: n }, (_, i) => f(i)) };
        else columns[k] = arr(n, f);
    }
    return text ? { times: secs(n), columns, text } : { times: secs(n), columns };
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

describe('gpsGlitchMask (ruling R8)', () => {
    const masked = (m) => Array.from(m).flatMap((v, i) => (v ? [i] : []));
    it('8000 -> 0 -> 8000 over 1 s masks the 0, and the input is unchanged', () => {
        const alt = Float64Array.from([8000, 8000, 0, 8000, 8000]);
        const m = N.gpsGlitchMask(secs(5), alt);
        expect(m).toBeInstanceOf(Uint8Array);
        expect(Array.from(m)).toEqual([0, 0, 1, 0, 0]);
        expect(alt[2]).toBe(0);
    });
    it('an 8-row dropout (altitude and speed 0) is masked and rows() sees altitude and speed NaN there', () => {
        const drop = (i) => i >= 350 && i < 358;
        const data = make(400, {
            'altitude_ft': (i) => (drop(i) ? 0 : 8000), 'speed_kts': (i) => (drop(i) ? 0 : 120),
        });
        expect(masked(N.gpsGlitchMask(data.times, data.columns['altitude_ft'])))
            .toEqual([350, 351, 352, 353, 354, 355, 356, 357]);
        const r = N.rows(data);
        for (let i = 350; i < 358; i++) expect(r.q[i], `row ${i}`).toBe(0);
        // the 60 s means after the dropout see only real readings
        const b = 365 * NT;
        expect(r.q[365]).toBe(1);
        expect(r.X[b + 4]).toBe((8000 - 6000) / 1000);   // altitude
        expect(r.X[b + 6]).toBe((120 - 140) / 10);       // speed
        expect(r.X[b + 9]).toBe((120 - 140) / 10);       // 300 s speed
        expect(r.cruise[365]).toBe(1);                   // masked altitude does not widen the 120 s range
        expect(r.maxSpeed).toBe(120);
    });
    it('a jump back at exactly 15 s is masked; one back after 16 s is kept', () => {
        const at15 = arr(60, (i) => (i >= 10 && i < 25 ? 10500 : 8000));   // back at row 25: 15 s after row 10
        expect(masked(N.gpsGlitchMask(secs(60), at15))).toEqual(Array.from({ length: 15 }, (_, k) => 10 + k));
        const at16 = arr(60, (i) => (i >= 10 && i < 26 ? 10500 : 8000));   // back at row 26: 16 s
        expect(masked(N.gpsGlitchMask(secs(60), at16))).toEqual([]);
    });
    it('an 8000 -> 5500 step that stays down is kept, and a later glitch is measured from 5500', () => {
        const alt = arr(60, (i) => (i < 10 ? 8000 : i === 40 ? 0 : 5500));
        expect(masked(N.gpsGlitchMask(secs(60), alt))).toEqual([40]);
    });
    it('a second jump inside a glitch is part of the same glitch', () => {
        const alt = Float64Array.from([8000, 8000, 0, 20000, 0, 8000, 8000]);
        expect(masked(N.gpsGlitchMask(secs(7), alt))).toEqual([2, 3, 4]);
    });
    it('a missing altitude does not move the reference', () => {
        const alt = Float64Array.from([8000, NaN, 0, 8000, 8000]);
        expect(masked(N.gpsGlitchMask(secs(5), alt))).toEqual([2]);
    });
    it('no altitude at all masks nothing and does not throw', () => {
        expect(masked(N.gpsGlitchMask(secs(5), new Float64Array(5).fill(NaN)))).toEqual([]);
        expect(N.gpsGlitchMask([], new Float64Array(0)).length).toBe(0);
    });
});

describe('row rate and half a window (ruling R7)', () => {
    const steps = (list) => list.reduce((t, s) => [...t, t[t.length - 1] + s], [T0]);
    it('rowStepMs is the median step: 0.5 Hz -> 2000, 1 Hz -> 1000', () => {
        expect(F.rowStepMs(Array.from({ length: 50 }, (_, i) => T0 + i * 2000))).toBe(2000);
        expect(F.rowStepMs(secs(50))).toBe(1000);
        expect(F.rowStepMs(steps([1000, 2000, 2000, 3000, 2000]))).toBe(2000);
        expect(F.rowStepMs(steps([1000, 1000, 3000, 3000]))).toBe(2000);   // even count: mean of the middle two
    });
    it('rowStepMs is clamped to [1000, 4000]; fewer than 2 rows give 1000', () => {
        expect(F.rowStepMs(Array.from({ length: 50 }, (_, i) => T0 + i * 500))).toBe(1000);
        expect(F.rowStepMs(Array.from({ length: 50 }, (_, i) => T0 + i * 10000))).toBe(4000);
        expect(F.rowStepMs([T0])).toBe(1000);
        expect(F.rowStepMs([])).toBe(1000);
    });
    it('halfWindowCount = ceil(window / 2 / step)', () => {
        expect(F.halfWindowCount(2000, 60000)).toBe(15);
        expect(F.halfWindowCount(1000, 60000)).toBe(30);
        expect(F.halfWindowCount(1000, 300000)).toBe(150);
        expect(F.halfWindowCount(2000, 300000)).toBe(75);
        expect(F.halfWindowCount(1800, 60000)).toBe(17);
        expect(F.halfWindowCount(4000, 300000)).toBe(38);
    });
    it('a 0.5 Hz flight with occasional 3 s steps qualifies after warm-up', () => {
        const n = 400;
        const data = make(n);
        data.times = steps(Array.from({ length: n - 1 }, (_, i) => (i % 10 === 9 ? 3000 : 2000)));
        const r = N.rows(data);
        let q = 0;
        for (let i = 200; i < n; i++) q += r.q[i];
        expect(q).toBe(n - 200);       // with a fixed 150 per 300 s, none of these would
        expect(r.cruise[n - 1]).toBe(1);
        // 300 s means need half of 150 rows: 75
        const r2 = N.rows({ ...make(200), times: Array.from({ length: 200 }, (_, i) => T0 + i * 2000) });
        expect(r2.q[73]).toBe(0);      // 74 rows
        expect(r2.q[74]).toBe(1);      // 75 rows
    });
});

describe('zero MP and fuel flow are missing (ruling R9)', () => {
    it('a 0 in MP or Fuel Flow is left out of the means', () => {
        const r = N.rows(make(400, {
            'MP': (i) => (i === 390 || i === 395 ? 0 : 23), 'Fuel Flow': (i) => (i === 391 ? 0 : 9),
        }));
        const b = 399 * NT;
        expect(r.q[399]).toBe(1);
        expect(r.X[b + 1]).toBe(23 - 24);
        expect(r.X[b + 3]).toBe(9 - 8);
        expect(r.X[b + 7]).toBe(23 - 24);
        expect(r.X[b + 8]).toBe(9 - 8);
    });
    it('zero fuel flow is missing before the radio filter (a spike over FF 0 is not "flat")', () => {
        const spike = (i) => i >= 341 && i < 346;
        const data = make(400, {
            'MP': (i) => (spike(i) ? 26 : 23), 'Fuel Flow': (i) => (i >= 340 && i < 346 ? 0 : 9),
        });
        const r = N.rows(data);
        // the spike stays in MP: the 60 s MP mean at row 346 includes five 26s
        const want = (55 * 23 + 5 * 26) / 60 - 24;
        expect(r.X[346 * NT + 1]).toBeCloseTo(want, 12);
    });
});

describe('rows', () => {
    it('exposes the pinned constants', () => {
        expect(N.INPUTS).toEqual(['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts']);
        expect(N.OUTPUTS).toEqual(['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4']);
        // 18 terms and version 3 since ruling R19 (the Pi's mixture state); 2 was R16 (series.limits)
        expect([N.N_TERMS, N.N_OUT, N.FEATURE_VERSION]).toEqual([18, 8, 3]);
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
        const i = 399, b = i * NT;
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
        const b = 399 * NT;
        expect([r.X[b + 1], r.X[b + 2], r.X[b + 6], r.X[b + 7], r.X[b + 9], r.X[b + 10], r.X[b + 11], r.X[b + 15]])
            .toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
        expect(r.X[b + 3]).toBeCloseTo(1, 12);    // fuel flow 9 - 8
        expect(r.X[b + 5]).toBeCloseTo(1, 12);    // carb (60 - 50) / 10
    });
    it('X has 18 columns per row and none is identically 0 over qualifying rows', () => {
        const n = 400;
        // every input off its reference and every mixture state present, so a zero column would be a wiring bug
        const r = N.rows(make(n, { 'RPM': () => 2350, 'altitude_ft': () => 5500,
            'Operating_Condition': (i) => ['LEAN', 'PEAK', 'RICH'][i % 3] }));
        expect(r.X.length).toBe(n * NT);
        expect(r.q[399]).toBe(1);
        for (let k = 0; k < NT; k++) {
            let nonzero = false;
            for (let i = 0; i < n; i++) if (r.q[i] && r.X[i * NT + k] !== 0) nonzero = true;
            expect(nonzero, `column ${k}`).toBe(true);
        }
    });
    it('no Carb Temp column: every q is 0 and nothing throws', () => {
        const r = N.rows(make(400, {}, ['Carb Temp']));
        expect(r.q.every((v) => v === 0)).toBe(true);
        expect(r.cruise.every((v) => v === 0)).toBe(true);
    });
});

describe('the Pi\'s mixture state (ruling R19)', () => {
    const STATES = ['LEAN', 'PEAK', 'RICH'];
    /** 1 for want, 0 for the other two states, NaN for anything else (blank or other text). */
    const ind = (list, want) => Float64Array.from(list, (v) => (v === want ? 1 : STATES.includes(v) ? 0 : NaN));

    it('term 16 is the 60 s mean of LEAN and term 17 of RICH, not centred or squared', () => {
        const cond = (i) => STATES[Math.floor(i / 7) % 3];
        const data = make(400, { 'Operating_Condition': cond });
        const r = N.rows(data);
        const lean = F.trailingMean(data.times, ind(data.text.Operating_Condition, 'LEAN'), 60000, 30);
        const rich = F.trailingMean(data.times, ind(data.text.Operating_Condition, 'RICH'), 60000, 30);
        for (const i of [330, 351, 399]) {
            expect(r.q[i], `row ${i}`).toBe(1);
            expect(r.X[i * NT + 16]).toBe(lean[i]);
            expect(r.X[i * NT + 17]).toBe(rich[i]);
            expect(r.X[i * NT + 16]).toBeGreaterThan(0);
            expect(r.X[i * NT + 16]).toBeLessThan(1);
            expect(r.X[i * NT + 17]).toBeGreaterThan(0);
            expect(r.X[i * NT + 17]).toBeLessThan(1);
        }
        // by hand: the window of row 399 is rows 340..399
        let nl = 0, nr = 0;
        for (let i = 340; i <= 399; i++) { nl += cond(i) === 'LEAN'; nr += cond(i) === 'RICH'; }
        expect(r.X[399 * NT + 16]).toBeCloseTo(nl / 60, 12);
        expect(r.X[399 * NT + 17]).toBeCloseTo(nr / 60, 12);
        // terms 10-15 are still the squares of terms 1-6 only
        for (let k = 1; k <= 6; k++) expect(r.X[399 * NT + 9 + k]).toBe(r.X[399 * NT + k] ** 2);
    });

    it('all PEAK gives 0 and 0; all RICH gives 0 and 1', () => {
        const peak = N.rows(make(400, { 'Operating_Condition': () => 'PEAK' }));
        expect(peak.q[399]).toBe(1);
        expect([peak.X[399 * NT + 16], peak.X[399 * NT + 17]]).toEqual([0, 0]);
        const rich = N.rows(make(400, { 'Operating_Condition': () => 'RICH' }));
        expect(rich.q[399]).toBe(1);
        expect([rich.X[399 * NT + 16], rich.X[399 * NT + 17]]).toEqual([0, 1]);
    });

    it('a blank state is missing, like MP 0: left out of the means, and rows without half a window of states do not qualify', () => {
        // one blank row: skipped in the 60 s means, as a single MP 0 is
        const one = N.rows(make(400, { 'Operating_Condition': (i) => (i === 395 ? '' : i % 2 ? 'RICH' : 'LEAN') }));
        expect(one.q[399]).toBe(1);
        let nr = 0;
        for (let i = 340; i <= 399; i++) if (i !== 395 && i % 2) nr++;
        expect(one.X[399 * NT + 17]).toBeCloseTo(nr / 59, 12);
        // blank from row 340 on: from row 370 the window (t - 60 s, t] holds 29 states or fewer
        const gap = N.rows(make(400, { 'Operating_Condition': (i) => (i >= 340 ? '' : 'LEAN') }));
        expect(gap.q[369]).toBe(1);                  // rows 310..339 = 30 states
        for (let i = 370; i < 400; i++) expect(gap.q[i], `row ${i}`).toBe(0);
        expect(Number.isNaN(gap.X[399 * NT + 16])).toBe(true);
        expect(Number.isNaN(gap.X[399 * NT + 17])).toBe(true);
    });

    it('any other text is missing too (the match is exact: LEAN, PEAK, RICH)', () => {
        for (const v of ['lean', 'Rich', 'UNKNOWN', '---', 'LEAN?']) {
            const r = N.rows(make(400, { 'Operating_Condition': () => v }));
            expect(r.q.every((x) => x === 0), v).toBe(true);
        }
    });

    it('a recording without the column has no qualifying rows and does not throw', () => {
        const none = N.rows(make(400, {}, ['Operating_Condition']));      // no data.text at all
        expect(none.q.every((v) => v === 0)).toBe(true);
        expect(none.cruise.every((v) => v === 0)).toBe(true);
        // parseCsv of a file without the column: every cell ''
        const empty = make(400, { 'Operating_Condition': () => '' });
        expect(N.rows(empty).q.every((v) => v === 0)).toBe(true);
        // the same through parseCsv: a recording with and without the column
        const lines = (withCond) => {
            const head = ['date', 'Zulu_Time', 'MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts',
                'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'];
            if (withCond) head.push('Operating_Condition');
            const out = [head.join(',')];
            for (let i = 0; i < 400; i++) {
                const d = new Date(T0 + i * 1000).toISOString();
                const v = ['23', '2400', '9', '6000', '60', '120', '350', '340', '330', '345', '1400', '1390', '1380', '1410'];
                if (withCond) v.push('PEAK');
                out.push(`${d.slice(0, 10)},${d.slice(11, 19)},${v.join(',')}`);
            }
            return out.join('\n');
        };
        expect(N.rows(F.parseCsv(lines(true))).q[399]).toBe(1);
        expect(N.rows(F.parseCsv(lines(false))).q.every((v) => v === 0)).toBe(true);
    });
});

describe('why a row has no normal (ruling R20)', () => {
    const R = (data, i) => N.noNormalReason(N.rows(data), i);
    it('on the ground or low power: speed <= 70 kt, RPM <= 1800, or either missing', () => {
        expect(R(make(100, { speed_kts: () => 10 }), 50)).toBe('On the ground or low power');
        expect(R(make(100, { speed_kts: () => 70 }), 50)).toBe('On the ground or low power');
        expect(R(make(100, { RPM: () => 1800 }), 50)).toBe('On the ground or low power');
        expect(R(make(100, { RPM: () => NaN }), 50)).toBe('On the ground or low power');
        expect(R(make(100, { RPM: () => NaN, speed_kts: () => NaN }), 50)).toBe('On the ground or low power');
        expect(R(make(100, { RPM: () => 1700, speed_kts: () => NaN }), 50)).toBe('On the ground or low power');
    });
    it('GPS speed missing at power is not "on the ground" (ruling R21): it comes before fuel flow', () => {
        expect(R(make(100, { speed_kts: () => NaN }), 50)).toBe('No normal: GPS speed missing');
        expect(R(make(100, {}, ['speed_kts']), 50)).toBe('No normal: GPS speed missing');
        expect(R(make(100, { speed_kts: () => NaN, 'Fuel Flow': () => 0, MP: () => 0 }), 50)).toBe('No normal: GPS speed missing');
    });
    it('the first required input that is missing at the row, in order', () => {
        expect(R(make(100, { 'Fuel Flow': () => 0 }), 50)).toBe('No normal: fuel flow reads 0');
        expect(R(make(100, { 'Fuel Flow': () => 0, MP: () => 0, 'Carb Temp': () => NaN }), 50)).toBe('No normal: fuel flow reads 0');
        expect(R(make(100, { MP: () => 0 }), 50)).toBe('No normal: MP missing');
        expect(R(make(100, { MP: () => NaN, 'Carb Temp': () => NaN }), 50)).toBe('No normal: MP missing');
        expect(R(make(100, { 'Carb Temp': () => NaN }), 50)).toBe('No normal: carb temp missing');
        expect(R(make(100, {}, ['Carb Temp']), 50)).toBe('No normal: carb temp missing');
        expect(R(make(100, { Operating_Condition: () => '' }), 50)).toBe('No normal: mixture state missing');
        expect(R(make(100, { Operating_Condition: () => 'LEANISH' }), 50)).toBe('No normal: mixture state missing');
    });
    it('a GPS glitch is not "on the ground" though its speed is masked', () => {
        const d = make(100, { altitude_ft: (i) => (i >= 40 && i < 46 ? 25000 : 6000), speed_kts: (i) => (i >= 40 && i < 46 ? 600 : 120) });
        expect(N.rows(d).spd[42]).toBeNaN();
        expect(R(d, 42)).toBe('No normal: GPS glitch');
        // ground still wins on RPM
        const g = make(100, { altitude_ft: (i) => (i >= 40 && i < 46 ? 25000 : 6000), RPM: () => 1000 });
        expect(R(g, 42)).toBe('On the ground or low power');
    });
    it('otherwise the averages are filling', () => {
        expect(R(make(100), 50)).toBe('No normal: averages filling');
    });
});

describe('stretches with no normal (ruling R20)', () => {
    const mask = (n, f) => Uint8Array.from({ length: n }, (_, i) => (f(i) ? 1 : 0));
    const S = (data, none) => N.noNormalStretches(N.rows(data), none);
    const at = (s) => T0 + s * 1000;

    it('a stretch of 30 s or more is kept; under 30 s is not', () => {
        const d = make(300);
        expect(S(d, mask(300, (i) => i >= 100 && i <= 130))).toEqual([
            { startMs: at(100), endMs: at(130), reason: 'No normal: averages filling' }]);
        expect(S(d, mask(300, (i) => i >= 100 && i <= 129))).toEqual([]);
        expect(S(d, mask(300, () => false))).toEqual([]);
    });
    it('the reason is read at the stretch\'s middle row', () => {
        const ffOff = (to) => make(300, { 'Fuel Flow': (i) => (i >= 100 && i <= to ? 0 : 9) });
        const none = mask(300, (i) => i >= 100 && i <= 200);   // middle row 150
        expect(S(ffOff(160), none)[0].reason).toBe('No normal: fuel flow reads 0');
        expect(S(ffOff(140), none)[0].reason).toBe('No normal: averages filling');
    });
    it('the ground part and the airborne part of one stretch are labelled apart, edge to edge', () => {
        const d = make(400, { speed_kts: (i) => (i < 180 ? 10 : 120), 'Fuel Flow': (i) => (i < 300 ? 0 : 9) });
        expect(S(d, mask(400, (i) => i < 330))).toEqual([
            { startMs: at(0), endMs: at(180), reason: 'On the ground or low power' },
            { startMs: at(180), endMs: at(329), reason: 'No normal: fuel flow reads 0' },
        ]);
    });
    it('a Stratux dropout at power is airborne, not ground: its own part, "GPS speed missing" (R21)', () => {
        const d = make(400, { speed_kts: (i) => (i < 180 ? 10 : i >= 250 && i < 330 ? NaN : 120) });
        expect(S(d, mask(400, (i) => i < 120 || (i >= 250 && i < 360)))).toEqual([
            { startMs: at(0), endMs: at(119), reason: 'On the ground or low power' },
            { startMs: at(250), endMs: at(359), reason: 'No normal: GPS speed missing' },
        ]);
    });
    it('a ground or airborne flicker under 30 s joins its neighbour', () => {
        const d = make(400, { speed_kts: (i) => (i >= 100 && i < 110 ? 60 : 120), 'Fuel Flow': () => 0 });
        expect(S(d, mask(400, (i) => i < 300))).toEqual([
            { startMs: at(0), endMs: at(299), reason: 'No normal: fuel flow reads 0' }]);
        // a short airborne part at the end of a ground stretch is ground too
        const g = make(400, { speed_kts: (i) => (i < 200 ? 10 : 120) });
        expect(S(g, mask(400, (i) => i < 220))).toEqual([
            { startMs: at(0), endMs: at(219), reason: 'On the ground or low power' }]);
    });
});
