/**
 * FlightNormal: normal-equation sums, Cholesky fit, 60 s window means, the mean-difference
 * identity, per-recording summaries and the 60 s spread (pure, no DOM).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
const F = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const N = load('web/cockpit/flight-normal.js', 'FlightNormal');

const NT = 18, NO = 8;   // 18 terms since ruling R19
const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);

/** Seeded PRNG (mulberry32), so every run sees the same numbers. */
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

/**
 * Realistic physical ranges of the inputs behind terms 1-9 (MP, RPM, FF, altitude, carb, speed,
 * then the 300 s MP, FF, speed), centred and scaled as FlightNormal.rows does; 10-15 are squares;
 * 16-17 are the LEAN and RICH fractions of the window (each in [0, 1], their sum at most 1).
 */
const TERM_INPUTS = ['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts', 'MP', 'Fuel Flow', 'speed_kts'];
const RANGES = [[18, 28], [2000, 2700], [6, 12], [1000, 12000], [20, 90], [90, 160], [18, 28], [6, 12], [90, 160]];

/** A known coefficient matrix B (18 x 8, row-major): intercepts 300-1000, no coefficient near 0. */
function knownB(seed = 7) {
    const r = rng(seed);
    const B = new Float64Array(NT * NO);
    for (let o = 0; o < NO; o++) B[o] = 300 + 100 * o;
    for (let j = 1; j < NT; j++) for (let o = 0; o < NO; o++) {
        B[j * NO + o] = (r() < 0.5 ? -1 : 1) * (0.5 + 4.5 * r());
    }
    return B;
}

/** n synthetic rows with every feature varying, Y = x.B (+ noise of the given SD), all qualifying. */
function synth(n, B, { seed = 1, noise = 0, t0 = T0 } = {}) {
    const r = rng(seed);
    const X = new Float64Array(n * NT), Y = new Float64Array(n * NO);
    const t = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        t[i] = t0 + i * 1000;
        const b = i * NT;
        X[b] = 1;
        for (let k = 0; k < 9; k++) {
            const [lo, hi] = RANGES[k], name = TERM_INPUTS[k];
            X[b + 1 + k] = (lo + (hi - lo) * r() - N.REF[name]) / N.SCALE[name];
        }
        for (let k = 1; k <= 6; k++) X[b + 9 + k] = X[b + k] * X[b + k];
        const lean = r();
        X[b + 16] = lean;
        X[b + 17] = (1 - lean) * r();
        for (let o = 0; o < NO; o++) {
            let y = 0;
            for (let j = 0; j < NT; j++) y += X[b + j] * B[j * NO + o];
            // Box-Muller, so the noise is not uniform
            if (noise) y += noise * Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
            Y[i * NO + o] = y;
        }
    }
    return { n, t, X, Y, q: new Uint8Array(n).fill(1), cruise: new Uint8Array(n) };
}

const relClose = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(Math.abs(a), Math.abs(b), 1e-300);

/**
 * 1 Hz recording in parseCsv shape; per-column functions of the second override the defaults.
 * 'Operating_Condition' (a text cell) goes to data.text; the default cycles through LEAN, PEAK
 * and RICH on its own period, so terms 16-17 vary independently of the other inputs.
 */
const STATE = (i) => { const v = Math.sin(i / 43); return v > 0.3 ? 'LEAN' : v < -0.4 ? 'RICH' : 'PEAK'; };
function make(n, over = {}, omit = []) {
    const def = {
        'Operating_Condition': STATE,
        'MP': (i) => 23 + 2 * Math.sin(i / 37), 'RPM': (i) => 2350 + 80 * Math.sin(i / 53),
        'Fuel Flow': (i) => 9 + Math.sin(i / 29), 'altitude_ft': (i) => 6000 + 1500 * Math.sin(i / 211),
        'Carb Temp': (i) => 60 + 10 * Math.sin(i / 97), 'speed_kts': (i) => 125 + 15 * Math.sin(i / 71),
        'CHT 1': (i) => 350 + 8 * Math.sin(i / 41), 'CHT 2': (i) => 340 + 7 * Math.sin(i / 43),
        'CHT 3': (i) => 330 + 6 * Math.sin(i / 47), 'CHT 4': (i) => 345 + 9 * Math.sin(i / 51),
        'EGT 1': (i) => 1400 + 25 * Math.sin(i / 31), 'EGT 2': (i) => 1390 + 20 * Math.sin(i / 33),
        'EGT 3': (i) => 1380 + 22 * Math.sin(i / 35), 'EGT 4': (i) => 1410 + 24 * Math.sin(i / 39),
        'Oil Temp': (i) => 190 + 5 * Math.sin(i / 61), 'Oil Pressure': (i) => 70 + 3 * Math.sin(i / 67),
    };
    const times = Array.from({ length: n }, (_, i) => T0 + i * 1000);
    const columns = Object.create(null);
    const text = {};
    for (const [k, f] of Object.entries({ ...def, ...over })) {
        if (omit.includes(k)) continue;
        if (k === 'Operating_Condition') text.Operating_Condition = Array.from({ length: n }, (_, i) => f(i));
        else columns[k] = Float64Array.from({ length: n }, (_, i) => f(i));
    }
    return { times, columns, text };
}

describe('hashId', () => {
    it('is FNV-1a 32-bit as 8 lowercase hex digits (vectors from an independent Python run)', () => {
        expect(N.hashId('')).toBe('811c9dc5');
        expect(N.hashId('a')).toBe('e40c292c');
        expect(N.hashId('foobar')).toBe('bf9cf968');
        expect(N.hashId('a.csv|100|5\nb.csv|200|6')).toBe('a5dc35c4');
    });
});

describe('sums and fit', () => {
    const B = knownB();

    it('exact recovery: 2,000 noiseless rows give B within 1e-8 relative, predictions within 1e-7, sd < 1e-3', () => {
        const rows = synth(2000, B);
        const model = N.fit([N.sumsOf(rows, rows.q)], 'x');
        expect(model).not.toBeNull();
        expect(model.n).toBe(2000);
        expect(model.id).toBe(N.hashId('x'));
        expect(model.B).toBeInstanceOf(Float64Array);
        expect(model.B.length).toBe(NT * NO);
        for (let i = 0; i < NT * NO; i++) expect(relClose(model.B[i], B[i], 1e-8), `B[${i}] ${model.B[i]} vs ${B[i]}`).toBe(true);
        for (let i = 0; i < rows.n; i++) for (let o = 0; o < NO; o++) {
            const p = N.predict(model, rows.X.subarray(i * NT, i * NT + NT), o);
            expect(Math.abs(p - rows.Y[i * NO + o])).toBeLessThan(1e-7);
        }
        // the noiseless sd floors near 1e-4 from cancellation in syy/n - ybar^2 at CHT/EGT size
        for (let o = 0; o < NO; o++) expect(model.sd[o]).toBeLessThan(1e-3);
    });

    it('fit with no id source hashes the empty string', () => {
        const rows = synth(400, B);
        expect(N.fit([N.sumsOf(rows, rows.q)]).id).toBe('811c9dc5');
    });

    it('sumsOf counts only masked rows', () => {
        const rows = synth(300, B);
        const mask = new Uint8Array(300);
        for (let i = 0; i < 300; i += 3) mask[i] = 1;
        const s = N.sumsOf(rows, mask);
        expect(s.n).toBe(100);
        let sx1 = 0, sy0 = 0, syy0 = 0, x12 = 0, x1y3 = 0;
        for (let i = 0; i < 300; i += 3) {
            sx1 += rows.X[i * NT + 1]; sy0 += rows.Y[i * NO]; syy0 += rows.Y[i * NO] ** 2;
            x12 += rows.X[i * NT + 1] * rows.X[i * NT + 2]; x1y3 += rows.X[i * NT + 1] * rows.Y[i * NO + 3];
        }
        expect(relClose(s.sx[1], sx1, 1e-12)).toBe(true);
        expect(s.sx[0]).toBe(100);
        expect(relClose(s.sy[0], sy0, 1e-12)).toBe(true);
        expect(relClose(s.syy[0], syy0, 1e-12)).toBe(true);
        expect(relClose(s.xtx[1 * NT + 2], x12, 1e-12)).toBe(true);
        expect(s.xtx[2 * NT + 1]).toBe(s.xtx[1 * NT + 2]);
        expect(relClose(s.xty[1 * NO + 3], x1y3, 1e-12)).toBe(true);
        expect(s.xtx.length).toBe(324); expect(s.xty.length).toBe(144);
        expect(s.sx.length).toBe(18); expect(s.sy.length).toBe(8); expect(s.syy.length).toBe(8);
    });

    it('additivity: fit([sA, sB]) deep-equals fit([addSums(sA, sB)]); per-file sums equal the joined rows', () => {
        const a = synth(700, B, { seed: 11, noise: 5 });
        const b = synth(900, B, { seed: 12, noise: 5, t0: T0 + 1e7 });
        const sA = N.sumsOf(a, a.q), sB = N.sumsOf(b, b.q);
        expect(N.fit([sA, sB], 'id')).toEqual(N.fit([N.addSums(sA, sB)], 'id'));

        const joined = {
            n: 1600, t: Float64Array.from([...a.t, ...b.t]),
            X: Float64Array.from([...a.X, ...b.X]), Y: Float64Array.from([...a.Y, ...b.Y]),
            q: new Uint8Array(1600).fill(1),
        };
        const sJ = N.sumsOf(joined, joined.q), sAB = N.addSums(sA, sB);
        expect(sAB.n).toBe(sJ.n);
        for (const key of ['xtx', 'xty', 'sx', 'sy', 'syy']) {
            for (let i = 0; i < sJ[key].length; i++) expect(relClose(sAB[key][i], sJ[key][i], 1e-9), `${key}[${i}]`).toBe(true);
        }
    });

    it('addSums returns a new object and leaves its inputs alone; emptySums is all zero', () => {
        const e = N.emptySums();
        expect(e.n).toBe(0);
        expect([...e.xtx, ...e.xty, ...e.sx, ...e.sy, ...e.syy].every((v) => v === 0)).toBe(true);
        const a = synth(50, B), s = N.sumsOf(a, a.q);
        const before = Float64Array.from(s.xtx);
        const sum = N.addSums(s, s);
        expect(sum).not.toBe(s);
        expect(sum.n).toBe(100);
        expect(sum.xtx[17]).toBe(2 * s.xtx[17]);
        expect(s.xtx).toEqual(before);
        expect(s.n).toBe(50);
    });

    it('mean-difference identity: meanDiff equals the mean of the row residuals Y - x.B', () => {
        const train = synth(3000, B, { seed: 21, noise: 8 });
        const model = N.fit([N.sumsOf(train, train.q)]);
        const other = synth(800, B, { seed: 22, noise: 8 });
        // shift one output, so the difference is not ~0
        for (let i = 0; i < other.n; i++) other.Y[i * NO + 5] += 17;
        const s = N.sumsOf(other, other.q);
        const md = N.meanDiff(model, s);
        expect(md).toBeInstanceOf(Float64Array);
        for (let o = 0; o < NO; o++) {
            let sum = 0;
            for (let i = 0; i < other.n; i++) sum += other.Y[i * NO + o] - N.predict(model, other.X.subarray(i * NT, i * NT + NT), o);
            expect(Math.abs(md[o] - sum / other.n), `out ${o}`).toBeLessThan(1e-9);
        }
        expect(md[5]).toBeGreaterThan(10);
    });

    it('meanDiff of empty sums is all NaN', () => {
        const model = N.fit([N.sumsOf(synth(400, B), new Uint8Array(400).fill(1))]);
        expect([...N.meanDiff(model, N.emptySums())].every(Number.isNaN)).toBe(true);
    });

    it('residual SD matches the per-row residual SD (divisor n - 18)', () => {
        const rows = synth(2500, B, { seed: 31, noise: 10 });
        const model = N.fit([N.sumsOf(rows, rows.q)]);
        for (let o = 0; o < NO; o++) {
            let ss = 0;
            for (let i = 0; i < rows.n; i++) ss += (rows.Y[i * NO + o] - N.predict(model, rows.X.subarray(i * NT, i * NT + NT), o)) ** 2;
            expect(relClose(model.sd[o], Math.sqrt(ss / (rows.n - 18)), 1e-6), `out ${o}`).toBe(true);
            expect(model.sd[o]).toBeGreaterThan(8);
            expect(model.sd[o]).toBeLessThan(12);
        }
    });

    it('singular: Carb Temp constant at 50 in every row returns null and does not throw', () => {
        const rows = N.rows(make(900, { 'Carb Temp': () => 50 }));
        const s = N.sumsOf(rows, rows.q);
        expect(s.n).toBeGreaterThan(500);
        let model;
        expect(() => { model = N.fit([s]); }).not.toThrow();
        expect(model).toBeNull();
        // the same recording with a varying carb temp fits
        const ok = N.rows(make(900));
        expect(N.fit([N.sumsOf(ok, ok.q)])).not.toBeNull();
    });

    it('singular: any constant Carb Temp returns null, also when its centred variance rounds above 0', () => {
        // Without the constant-term guard, 9 of these 86 values (e.g. ~40.5, ~58.0) gave a
        // model with Carb Temp coefficients in the thousands instead of null.
        for (let v = 30; v <= 90; v += 0.7) {
            const rows = N.rows(make(900, { 'Carb Temp': () => v }));
            expect(N.fit([N.sumsOf(rows, rows.q)]), `carb ${v}`).toBeNull();
        }
    });

    it('fewer than 10 x N_TERMS = 180 rows returns null; 180 fits', () => {
        const few = synth(100, B);
        expect(N.fit([N.sumsOf(few, few.q)])).toBeNull();
        const r179 = synth(179, B), r180 = synth(180, B);
        expect(N.fit([N.sumsOf(r179, r179.q)])).toBeNull();
        expect(N.fit([N.sumsOf(r180, r180.q)])).not.toBeNull();
    });

    it('EGT that depends on the Pi\'s LEAN / RICH state is fitted with a small sd only with terms 16-17 (ruling R19)', () => {
        // 5-minute blocks of one state; EGT 1-4 read 45 deg F hotter lean and 70 cooler rich than
        // at peak, on the 60 s state means (so the 18-term model holds exactly)
        const cond = (i) => ['LEAN', 'PEAK', 'RICH', 'LEAN', 'RICH', 'PEAK'][Math.floor(i / 300) % 6];
        const base = make(3600, { 'Operating_Condition': cond });
        const half = F.halfWindowCount(1000, 60000);
        const ind = (want) => Float64Array.from(base.text.Operating_Condition, (v) => (v === want ? 1 : 0));
        const lean60 = F.trailingMean(base.times, ind('LEAN'), 60000, half);
        const rich60 = F.trailingMean(base.times, ind('RICH'), 60000, half);
        for (let c = 1; c <= 4; c++) {
            const col = base.columns[`EGT ${c}`];
            for (let i = 0; i < col.length; i++) col[i] = 1380 + 10 * c + 45 * lean60[i] - 70 * rich60[i];
        }
        const rows = N.rows(base);
        const model = N.fit([N.sumsOf(rows, rows.q)]);
        expect(model).not.toBeNull();
        for (let o = 4; o < 8; o++) {
            expect(model.sd[o], `EGT ${o - 3} sd`).toBeLessThan(1e-3);
            expect(model.B[16 * NO + o]).toBeCloseTo(45, 6);
            expect(model.B[17 * NO + o]).toBeCloseTo(-70, 6);
        }
        // the same rows with terms 16-17 replaced by numbers unrelated to the state: the other
        // 16 terms cannot explain it, so the sd is large
        const r = rng(99);
        const blind = { ...rows, X: Float64Array.from(rows.X) };
        for (let i = 0; i < rows.n; i++) { blind.X[i * NT + 16] = r(); blind.X[i * NT + 17] = r(); }
        const without = N.fit([N.sumsOf(blind, blind.q)]);
        expect(without).not.toBeNull();
        for (let o = 4; o < 8; o++) expect(without.sd[o], `EGT ${o - 3} sd without the state`).toBeGreaterThan(10);
    });

    it('a state that never changes across the fit rows (never RICH, say) is a constant term: no model (R6 guard)', () => {
        const lean = (i) => (Math.sin(i / 43) > 0 ? 'LEAN' : 'PEAK');
        const rows = N.rows(make(900, { 'Operating_Condition': lean }));
        expect(rows.q.reduce((a, v) => a + v, 0)).toBeGreaterThan(500);
        expect(N.fit([N.sumsOf(rows, rows.q)])).toBeNull();
        // never PEAK: LEAN + RICH = 1 on every row, the intercept again
        const noPeak = N.rows(make(900, { 'Operating_Condition': (i) => (Math.sin(i / 43) > 0 ? 'LEAN' : 'RICH') }));
        expect(N.fit([N.sumsOf(noPeak, noPeak.q)])).toBeNull();
        // all three states: fits
        const ok = N.rows(make(900));
        expect(N.fit([N.sumsOf(ok, ok.q)])).not.toBeNull();
    });

    it('a non-finite value in any summed array returns null', () => {
        for (const field of ['xtx', 'xty', 'sx', 'sy', 'syy']) {
            for (const bad of [NaN, Infinity]) {
                const d = synth(400, B);
                const s = N.sumsOf(d, d.q);
                expect(N.fit([s])).not.toBeNull();
                s[field][3] = bad;
                expect(N.fit([s])).toBeNull();
            }
        }
    });

    it('an empty sums list returns null', () => {
        expect(N.fit([])).toBeNull();
    });

    it('predict is x.B for one output', () => {
        const model = { B: knownB(3) };
        const x = Float64Array.from({ length: NT }, (_, j) => j + 0.5);
        let want = 0;
        for (let j = 0; j < NT; j++) want += x[j] * model.B[j * NO + 2];
        expect(N.predict(model, x, 2)).toBeCloseTo(want, 9);
    });
});

describe('windowMeans and residual60', () => {
    const B = knownB();

    it('a non-qualifying row is NaN; 29 qualifying rows in the window give NaN, 30 give their mean', () => {
        const rows = synth(200, B);
        rows.q[10] = 0;
        const wm = N.windowMeans(rows);
        expect(wm.xbar.length).toBe(200 * NT);
        expect(wm.ybar.length).toBe(200 * NO);
        expect(Number.isNaN(wm.ybar[10 * NO])).toBe(true);
        expect(Number.isNaN(wm.xbar[10 * NT + 1])).toBe(true);
        // rows 0..29 minus row 10 = 29 qualifying rows
        expect(Number.isNaN(wm.ybar[29 * NO])).toBe(true);
        // rows 0..30 minus row 10 = 30
        let want = 0;
        for (let i = 0; i <= 30; i++) if (i !== 10) want += rows.X[i * NT + 3];
        expect(wm.xbar[30 * NT + 3]).toBeCloseTo(want / 30, 10);
        expect(wm.xbar[30 * NT]).toBeCloseTo(1, 12);
    });

    it('the window is (t - 60 s, t]: row 100 averages rows 41..100', () => {
        const rows = synth(200, B);
        const wm = N.windowMeans(rows);
        let want = 0;
        for (let i = 41; i <= 100; i++) want += rows.Y[i * NO + 6];
        expect(wm.ybar[100 * NO + 6]).toBeCloseTo(want / 60, 9);
    });

    it('the default minimum count is half the window at the rows\' rate (ruling R7): 15 at 0.5 Hz', () => {
        const rows = synth(100, B);
        rows.t = rows.t.map((t, i) => T0 + i * 2000);
        const wm = N.windowMeans(rows);
        expect(Number.isNaN(wm.ybar[13 * NO])).toBe(true);   // 14 rows
        let want = 0;
        for (let i = 0; i <= 14; i++) want += rows.Y[i * NO];
        expect(wm.ybar[14 * NO]).toBeCloseTo(want / 15, 9);  // 15 rows
        expect(N.windowMeans(rows, 60000, 30).ybar[14 * NO]).toBeNaN();   // an explicit count still wins
    });

    it('custom window and minimum count', () => {
        const rows = synth(50, B);
        const wm = N.windowMeans(rows, 10000, 5);
        expect(Number.isNaN(wm.ybar[3 * NO])).toBe(true);
        expect(wm.ybar[4 * NO]).toBeCloseTo((rows.Y[0] + rows.Y[NO] + rows.Y[2 * NO] + rows.Y[3 * NO] + rows.Y[4 * NO]) / 5, 9);
        let want = 0;
        for (let i = 31; i <= 40; i++) want += rows.Y[i * NO];
        expect(wm.ybar[40 * NO]).toBeCloseTo(want / 10, 9);
    });

    it('residual60 on a noiseless fit is 0 within 1e-9, and NaN where the window is NaN', () => {
        const rows = synth(2000, B);
        const model = N.fit([N.sumsOf(rows, rows.q)]);
        const wm = N.windowMeans(rows);
        let checked = 0;
        for (let i = 29; i < rows.n; i++) for (let o = 0; o < NO; o++) {
            expect(Math.abs(N.residual60(model, wm, i, o))).toBeLessThan(1e-9);
            checked++;
        }
        expect(checked).toBe((2000 - 29) * NO);
        expect(Number.isNaN(N.residual60(model, wm, 5, 0))).toBe(true);
    });
});

describe('summarize', () => {
    it('keeps qualifying rows with finite window means, at least 10 s apart, with 60 s oil means', () => {
        const data = make(1200);
        // 1.5 s rows with jitter, so 10 s spacing is not a multiple of the row step
        data.times = data.times.map((t, i) => T0 + i * 1500 + (i % 3) * 300);
        const s = N.summarize(data);
        const rows = N.rows(data);
        // steps 1800, 1800, 900: median 1800 ms, so half a 60 s window is 17 rows (ruling R7)
        const half = F.halfWindowCount(F.rowStepMs(data.times), 60000);
        expect(half).toBe(17);
        const wm = N.windowMeans(rows, 60000, half);
        expect(s.firstMs).toBe(data.times[0]);
        expect(s.lastMs).toBe(data.times[1199]);
        expect(s.airborne).toBe(true);
        expect(s.maxSpeed).toBe(rows.maxSpeed);
        let nq = 0, nc = 0;
        for (let i = 0; i < rows.n; i++) { nq += rows.q[i]; nc += rows.cruise[i]; }
        expect(s.sums.n).toBe(nq);
        expect(s.cruise.n).toBe(nc);
        expect(nc).toBeGreaterThan(0);

        const ser = s.series, m = ser.t.length;
        expect(m).toBeGreaterThan(100);
        expect(ser.xbar).toBeInstanceOf(Float32Array);
        expect(ser.xbar.length).toBe(m * NT);
        expect(ser.ybar.length).toBe(m * NO);
        expect(ser.oilT.length).toBe(m);
        expect(ser.oilP.length).toBe(m);
        for (let k = 1; k < m; k++) expect(ser.t[k] - ser.t[k - 1]).toBeGreaterThanOrEqual(10000);

        // replay the keep rule by hand
        const oilT = F.trailingMean(data.times, data.columns['Oil Temp'], 60000, half);
        const oilP = F.trailingMean(data.times, data.columns['Oil Pressure'], 60000, half);
        const kept = [];
        let last = -Infinity;
        for (let i = 0; i < rows.n; i++) {
            if (!rows.q[i] || !Number.isFinite(wm.ybar[i * NO])) continue;
            if (rows.t[i] >= last + 10000) { kept.push(i); last = rows.t[i]; }
        }
        expect(m).toBe(kept.length);
        kept.forEach((i, k) => {
            expect(ser.t[k]).toBe(rows.t[i]);
            expect(ser.xbar[k * NT + 4]).toBe(Math.fround(wm.xbar[i * NT + 4]));
            expect(ser.ybar[k * NO + 7]).toBe(Math.fround(wm.ybar[i * NO + 7]));
            expect(ser.oilT[k]).toBe(Math.fround(oilT[i]));
            expect(ser.oilP[k]).toBe(Math.fround(oilP[i]));
        });
    });

    it('a ground-only file (max speed 40) is not airborne and has empty sums and series', () => {
        const s = N.summarize(make(600, { 'speed_kts': (i) => (i === 300 ? 40 : 10) }));
        expect(s.maxSpeed).toBe(40);
        expect(s.airborne).toBe(false);
        expect(s.sums.n).toBe(0);
        expect(s.cruise.n).toBe(0);
        expect(s.series.t.length).toBe(0);
        expect(s.series.xbar.length).toBe(0);
        expect(s.series.ybar.length).toBe(0);
        expect(s.series.oilT.length).toBe(0);
        expect(s.series.oilP.length).toBe(0);
    });

    it('a file without altitude_ft gives sums.n = 0 and does not throw', () => {
        let s;
        expect(() => { s = N.summarize(make(600, {}, ['altitude_ft'])); }).not.toThrow();
        expect(s.airborne).toBe(true);
        expect(s.sums.n).toBe(0);
        expect(s.series.t.length).toBe(0);
    });

    it('a ground-only file has empty limits series of the right types (ruling R16)', () => {
        const L = N.summarize(make(600, { 'speed_kts': (i) => (i === 300 ? 40 : 10) })).series.limits;
        expect(L.t).toBeInstanceOf(Float64Array);
        for (const k of ['cht', 'egt', 'oilT', 'oilP']) {
            expect(L[k]).toBeInstanceOf(Float32Array);
            expect(L[k].length).toBe(0);
        }
        expect(L.t.length).toBe(0);
    });

    it('limits series: rows at speed > 70 and RPM > 1800, 10 s apart, each reading its own 60 s mean over rows in the set (rulings R16, R18)', () => {
        // speed 60 for rows 200-399, RPM 1700 for rows 600-799; CHT 2 0 (dead) from row 900 on
        const data = make(1200, {
            'speed_kts': (i) => (i >= 200 && i < 400 ? 60 : 125 + 15 * Math.sin(i / 71)),
            'RPM': (i) => (i >= 600 && i < 800 ? 1700 : 2350 + 80 * Math.sin(i / 53)),
            'CHT 2': (i) => (i >= 900 ? 0 : 340),
        });
        data.times = data.times.map((t, i) => T0 + i * 1500 + (i % 3) * 300);
        const L = N.summarize(data).series.limits;
        const times = data.times, half = F.halfWindowCount(F.rowStepMs(times), 60000);
        const sp = data.columns['speed_kts'], rpm = data.columns['RPM'];
        // R18: only rows in the limits set enter the means (and CHT/EGT 0 is missing)
        const inSet = (i) => sp[i] > 70 && rpm[i] > 1800;
        const nz = (c) => Float64Array.from(c, (v, i) => (!inSet(i) || v === 0 ? NaN : v));
        const own = (c) => Float64Array.from(c, (v, i) => (!inSet(i) ? NaN : v));
        // CHT 1 is never 0 here, so its mean is finite exactly when any reading's is
        const cht1 = F.trailingMean(times, nz(data.columns['CHT 1']), 60000, half);
        const kept = [];
        let last = -Infinity;
        for (let i = 0; i < times.length; i++) {
            if (!inSet(i) || times[i] < last + 10000 || !Number.isFinite(cht1[i])) continue;
            kept.push(i); last = times[i];
        }
        expect(L.t.length).toBe(kept.length);
        expect(L.cht.length).toBe(kept.length * 4);
        expect(L.egt.length).toBe(kept.length * 4);
        expect(L.oilT.length).toBe(kept.length);
        expect(L.oilP.length).toBe(kept.length);
        const cht2 = F.trailingMean(times, nz(data.columns['CHT 2']), 60000, half);
        const egt4 = F.trailingMean(times, nz(data.columns['EGT 4']), 60000, half);
        const oilP = F.trailingMean(times, own(data.columns['Oil Pressure']), 60000, half);
        kept.forEach((i, k) => {
            expect(L.t[k]).toBe(times[i]);
            expect(sp[i] > 70 && rpm[i] > 1800).toBe(true);
            expect(L.cht[k * 4 + 1]).toEqual(Math.fround(cht2[i]));
            expect(L.egt[k * 4 + 3]).toEqual(Math.fround(egt4[i]));
            expect(L.oilP[k]).toEqual(Math.fround(oilP[i]));
        });
        // no row from the 60 kt or the 1700 RPM stretch
        for (const t of L.t) {
            const i = times.indexOf(t);
            expect(i >= 200 && i < 400).toBe(false);
            expect(i >= 600 && i < 800).toBe(false);
        }
        // the dead CHT 2 goes NaN once its window holds too few non-zero readings
        expect(Number.isNaN(L.cht[(kept.length - 1) * 4 + 1])).toBe(true);
        expect(Number.isFinite(L.cht[(kept.length - 1) * 4 + 0])).toBe(true);
    });

    it('limits series ignores MP, fuel flow, altitude and carb temp (ruling R16)', () => {
        const full = N.summarize(make(900)).series.limits;
        for (const [over, omit] of [[{}, ['Carb Temp']], [{ 'Fuel Flow': () => 0 }, []], [{}, ['MP']], [{ 'MP': () => 0 }, []], [{}, ['altitude_ft']]]) {
            const s = N.summarize(make(900, over, omit));
            expect(s.sums.n).toBe(0);
            const L = s.series.limits;
            expect(L.t.length).toBeGreaterThan(50);
            expect([...L.t]).toEqual([...full.t]);
            expect([...L.cht]).toEqual([...full.cht]);
            expect([...L.egt]).toEqual([...full.egt]);
        }
    });

    it('limits series masks GPS-glitch rows (their speed is not a reading, so they stay out of the means)', () => {
        // 120 kt throughout; a 5 s burst where CHT 1 reads 900; altitude 5000
        const over = { 'speed_kts': () => 120, 'altitude_ft': () => 5000, 'CHT 1': (i) => (i >= 400 && i < 405 ? 900 : 350) };
        const cht1 = (L) => [...L.cht].filter((_, k) => k % 4 === 0).filter(Number.isFinite);
        const plain = N.summarize(make(900, over)).series.limits;
        expect(Math.max(...cht1(plain))).toBeGreaterThan(350);   // control: the burst rows count
        // the same burst while the altitude glitches (masked rows): not in the set, not in any mean
        const glitch = N.summarize(make(900, { ...over, 'altitude_ft': (i) => (i >= 400 && i < 405 ? 9000 : 5000) })).series.limits;
        expect(cht1(glitch).length).toBeGreaterThan(50);
        expect(cht1(glitch).every((v) => v === 350)).toBe(true);
        expect([...glitch.t].some((t) => t >= T0 + 400000 && t < T0 + 405000)).toBe(false);
    });

    it('missing oil columns give NaN oil means', () => {
        const s = N.summarize(make(600, {}, ['Oil Temp', 'Oil Pressure']));
        expect(s.series.t.length).toBeGreaterThan(0);
        expect([...s.series.oilT].every(Number.isNaN)).toBe(true);
        expect([...s.series.oilP].every(Number.isNaN)).toBe(true);
    });
});

describe('spread60', () => {
    /** A series of m rows with xbar term 1 = a[k], ybar = y[k] for every output. */
    const series = (a, y) => {
        const m = a.length;
        const xbar = new Float32Array(m * NT), ybar = new Float32Array(m * NO);
        for (let k = 0; k < m; k++) {
            xbar[k * NT] = 1; xbar[k * NT + 1] = a[k];
            for (let o = 0; o < NO; o++) ybar[k * NO + o] = y[k];
        }
        return { t: new Float64Array(m), xbar, ybar, oilT: new Float32Array(m), oilP: new Float32Array(m) };
    };

    it('equals the SD (n - 1) of ybar - xbar.B over every row of every series, computed by hand', () => {
        const B = new Float64Array(NT * NO);
        B[0] = 10;          // out 0: intercept 10, slope 2 on term 1
        B[NO] = 2;
        B[3] = -1;          // out 3: intercept -1, no slope
        const s1 = series([1, 2, 3], [13, 13, 20]);
        const s2 = series([0.5, 4], [12, 17]);
        const sp = N.spread60({ B }, [s1, s2]);
        expect(sp).toBeInstanceOf(Float64Array);
        expect(sp.length).toBe(NO);
        const sd = (r) => {
            const mean = r.reduce((p, v) => p + v, 0) / r.length;
            return Math.sqrt(r.reduce((p, v) => p + (v - mean) ** 2, 0) / (r.length - 1));
        };
        // out 0 residuals: 13-12, 13-14, 20-16, 12-11, 17-18
        expect(sp[0]).toBeCloseTo(sd([1, -1, 4, 1, -1]), 12);
        // out 3 residuals: y + 1
        expect(sp[3]).toBeCloseTo(sd([14, 14, 21, 13, 18]), 12);
    });

    it('skips rows with a NaN value and gives NaN for an output with fewer than 2 rows', () => {
        const B = new Float64Array(NT * NO);
        const s1 = series([1, 2, 3], [5, NaN, 9]);
        expect(N.spread60({ B }, [s1])[0]).toBeCloseTo(Math.sqrt(8), 12);
        const one = series([1, 2], [5, NaN]);
        expect(Number.isNaN(N.spread60({ B }, [one])[0])).toBe(true);
        expect(Number.isNaN(N.spread60({ B }, [])[0])).toBe(true);
    });
});
