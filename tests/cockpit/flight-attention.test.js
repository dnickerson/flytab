/**
 * FlightAttention: mark rules on 60 s series (pure, no DOM).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
const A = load('web/cockpit/flight-attention.js', 'FlightAttention');

const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);
const LIMITS = { egtCaution: 1500, egtDanger: 1650, chtCaution: 380, chtDanger: 435, oilTempCaution: 220,
    oilTempDanger: 245, oilPressLow: 25, oilPressCautionLow: 55, oilPressCautionHigh: 95, oilPressDanger: 100 };

const NT = 18;   // terms per series row since ruling R19

/** Model whose prediction is 0 for every output (B = 0), so residual = ybar. */
function zeroModel(sd60 = 5) {
    return { B: new Float64Array(NT * 8), sd: new Float64Array(8).fill(5), n: 1000, id: 1, sd60: new Float64Array(8).fill(sd60) };
}
/** n 1 s rows; fn(i, ybar, row) may edit ybar (8), oilT, oilP; limits copies them after. */
function series(n, fn) {
    const s = { t: new Float64Array(n), xbar: new Float32Array(n * NT), ybar: new Float32Array(n * 8),
        oilT: new Float32Array(n).fill(200), oilP: new Float32Array(n).fill(70) };
    for (let i = 0; i < n; i++) { s.t[i] = T0 + i * 1000; if (fn) fn(i, s.ybar.subarray(i * 8, i * 8 + 8), s); }
    // limit marks read series.limits (ruling R16); here it mirrors the same readings
    s.limits = { t: Float64Array.from(s.t), cht: new Float32Array(n * 4), egt: new Float32Array(n * 4),
        oilT: Float32Array.from(s.oilT), oilP: Float32Array.from(s.oilP) };
    for (let i = 0; i < n; i++) for (let c = 0; c < 4; c++) {
        s.limits.cht[i * 4 + c] = s.ybar[i * 8 + c];
        s.limits.egt[i * 4 + c] = s.ybar[i * 8 + 4 + c];
    }
    return s;
}

describe('FlightAttention.runs', () => {
    const t = (n) => Float64Array.from({ length: n }, (_, i) => T0 + i * 1000);
    it('holds: 119 s over -> none, 120 s -> one', () => {
        expect(A.runs(t(200), (i) => i >= 10 && i <= 129)).toEqual([]);          // 119 s
        expect(A.runs(t(200), (i) => i >= 10 && i <= 130)).toEqual([{ startMs: T0 + 10000, endMs: T0 + 130000 }]);
    });
    it('merges runs <= 60 s apart, not 70 s apart', () => {
        const pass = (gap) => (i) => (i >= 0 && i <= 130) || (i >= 130 + gap && i <= 260 + gap);
        expect(A.runs(t(500), pass(50))).toHaveLength(1);
        expect(A.runs(t(500), pass(70))).toHaveLength(2);
    });
    it('a step over MAX_STEP_MS breaks a run; a gap over the merge gap keeps the halves apart', () => {
        const step = (extra) => Float64Array.from({ length: 400 }, (_, i) => T0 + i * 1000 + (i >= 130 ? extra : 0));
        // 100 s unseen gap -> two runs
        expect(A.runs(step(99000), () => true)).toEqual([{ startMs: T0, endMs: T0 + 129000 }, { startMs: T0 + 130000 + 99000, endMs: T0 + 399000 + 99000 }]);
        // 31 s step: broken, but the halves are within the 60 s merge gap, so they rejoin as one mark
        expect(A.runs(step(30000), () => true)).toEqual([{ startMs: T0, endMs: T0 + 399000 + 30000 }]);
        // a 80 s half on its own is too short to hold
        expect(A.runs(step(30000), (i) => i < 130 && i >= 50)).toEqual([]);
    });
});

describe('FlightAttention.marks', () => {
    it('all four EGTs +80 together -> no mark', () => {
        const s = series(200, (i, y) => { for (let k = 4; k < 8; k++) y[k] = 80; });
        expect(A.marks(zeroModel(5), s, LIMITS)).toEqual([]);
    });
    it('EGT 3 alone +80 -> off and pull', () => {
        const s = series(200, (i, y) => { y[6] = 80; });
        const m = A.marks(zeroModel(5), s, LIMITS);
        expect(m.map((x) => x.kind).sort()).toEqual(['off', 'pull']);
        const pull = m.find((x) => x.kind === 'pull');
        expect(pull.reading).toBe('EGT 3');
        expect(pull.text).toBe('EGT 3 80° above the others');
        expect(m.find((x) => x.kind === 'off').text).toBe('EGT 3 +80° vs normal');
    });
    it('EGT 3 +40 alone is below the 50 pull limit, so not off', () => {
        const s = series(200, (i, y) => { y[6] = 40; });
        expect(A.marks(zeroModel(5), s, LIMITS)).toEqual([]);
    });
    it('CHT 2 +25 with sd60 8 -> off', () => {
        const s = series(200, (i, y) => { y[1] = 25; });
        const m = A.marks(zeroModel(8), s, LIMITS);
        expect(m.find((x) => x.kind === 'off')).toMatchObject({ reading: 'CHT 2', level: null, peak: 25, text: 'CHT 2 +25° vs normal' });
        expect(m.find((x) => x.kind === 'pull').text).toBe('CHT 2 25° above the others');
    });
    it('CHT pull text below', () => {
        const s = series(200, (i, y) => { y[2] = -18; });
        const m = A.marks(zeroModel(100), s, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0].text).toBe('CHT 3 18° below the others');
    });
    it('oil pressure 96 for 130 s -> caution', () => {
        const s = series(300, (i, y, ss) => { if (i >= 50 && i <= 180) ss.oilP[i] = 96; });
        const m = A.marks(null, s, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ kind: 'limit', level: 'caution', text: 'Oil pressure caution', peak: 96 });
    });
    it('CHT 1 at 440 -> danger, not also caution', () => {
        const s = series(300, (i, y) => { y[0] = i < 60 ? 390 : 440; });
        const m = A.marks(null, s, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ level: 'danger', text: 'CHT 1 danger', peak: 440, startMs: T0, endMs: T0 + 299000 });
    });
    it('null model -> limit marks only; sorted by start', () => {
        const s = series(300, (i, y, ss) => { y[6] = 90; if (i >= 100) ss.oilT[i] = 250; });
        const m = A.marks(null, s, LIMITS);
        expect(m.map((x) => x.text)).toEqual(['Oil temp danger']);
    });
    it('marks sorted by startMs', () => {
        const s = series(400, (i, y, ss) => { if (i >= 200) y[0] = 30; if (i < 150) ss.oilT[i] = 230; });
        const m = A.marks(zeroModel(5), s, LIMITS);
        expect(m.map((x) => x.startMs)).toEqual([...m.map((x) => x.startMs)].sort((a, b) => a - b));
        expect(m.length).toBeGreaterThan(1);
    });
    it('hostile reading name is plain data in text', () => {
        const txt = A.textFor({ kind: 'limit', reading: '<img onerror=x>', level: 'danger' });
        expect(txt).toBe('<img onerror=x> danger');
    });
});

describe('FlightAttention limit marks use the ENG page rules; peak over passing rows', () => {
    it('low oil pressure 20 -> 50 psi: peak 20', () => {
        const s = series(300, (i, y, ss) => { if (i >= 50 && i <= 180) ss.oilP[i] = 20 + 30 * (i - 50) / 130; });
        const m = A.marks(null, s, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ level: 'danger', peak: 20, text: 'Oil pressure danger' });
    });
    it('a merged span never reports a normal row as peak', () => {
        // 130 s low, 40 s normal (70 psi), 130 s low again: merged into one mark
        const s = series(400, (i, y, ss) => { if (i < 130 || (i >= 170 && i < 300)) ss.oilP[i] = 50 + (i % 3); });
        const m = A.marks(null, s, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0].peak).toBe(50);
        expect(m[0].startMs).toBe(T0);
        expect(m[0].endMs).toBe(T0 + 299000);
    });
    it('caution and danger rows in one run -> one danger mark spanning both', () => {
        const s = series(300, (i, y) => { y[0] = i < 100 ? 400 : i < 200 ? 440 : 400; });
        const m = A.marks(null, s, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ level: 'danger', peak: 440, startMs: T0, endMs: T0 + 299000 });
    });
    it('oil pressure exactly 55 and exactly 95 are caution; 25 and 100 are danger', () => {
        for (const [v, lvl] of [[55, 'caution'], [95, 'caution'], [25, 'danger'], [100, 'danger']]) {
            const s = series(200, (i, y, ss) => { ss.oilP[i] = v; });
            const m = A.marks(null, s, LIMITS);
            expect(m).toHaveLength(1);
            expect(m[0].level).toBe(lvl);
        }
    });
    it('NaN rows never pass', () => {
        const s = series(300, (i, y, ss) => { y[0] = NaN; ss.oilP[i] = NaN; ss.oilT[i] = NaN; });
        expect(A.marks(null, s, LIMITS)).toEqual([]);
    });
    it('off peak ignores non-passing rows inside a merged span', () => {
        const s = series(400, (i, y) => { y[1] = (i < 130 || (i >= 170 && i < 300)) ? 30 : 5; });
        const m = A.marks(zeroModel(8), s, LIMITS).find((x) => x.kind === 'off');
        expect(m.peak).toBe(30);
    });
});

describe('limit marks cover every airborne row at power (ruling R16)', () => {
    /** A 30-min 1 Hz flight in parseCsv shape; CHT 1 at 450 F (danger 435) from minute 10 to 20. */
    function flight(over = {}, omit = []) {
        const n = 1800;
        const def = {
            'MP': (i) => 23 + 2 * Math.sin(i / 37), 'RPM': (i) => 2350 + 80 * Math.sin(i / 53),
            'Fuel Flow': (i) => 9 + Math.sin(i / 29), 'altitude_ft': (i) => 6000 + 1500 * Math.sin(i / 211),
            'Carb Temp': (i) => 60 + 10 * Math.sin(i / 97), 'speed_kts': (i) => 125 + 15 * Math.sin(i / 71),
            'CHT 1': (i) => (i >= 600 && i < 1200 ? 450 : 350), 'CHT 2': () => 340, 'CHT 3': () => 330, 'CHT 4': () => 345,
            'EGT 1': () => 1400, 'EGT 2': () => 1390, 'EGT 3': () => 1380, 'EGT 4': () => 1410,
            'Oil Temp': () => 190, 'Oil Pressure': () => 70,
        };
        const times = Array.from({ length: n }, (_, i) => T0 + i * 1000);
        const columns = Object.create(null);
        for (const [k, f] of Object.entries({ ...def, ...over })) {
            if (!omit.includes(k)) columns[k] = Float64Array.from({ length: n }, (_, i) => f(i));
        }
        // the Pi's mixture state (ruling R19): without it no row qualifies for the reduced series
        const text = { Operating_Condition: Array.from({ length: n }, (_, i) => ['LEAN', 'PEAK', 'RICH'][Math.floor(i / 97) % 3]) };
        return { times, columns, text };
    }
    const texts = (data) => A.marks(null, FlightNormal.summarize(data).series, LIMITS)
        .filter((m) => m.kind === 'limit').map((m) => m.text);

    it('(a) all columns present -> CHT 1 danger', () => {
        expect(texts(flight())).toEqual(['CHT 1 danger']);
    });
    it('(b) no Carb Temp column -> CHT 1 danger', () => {
        expect(texts(flight({}, ['Carb Temp']))).toEqual(['CHT 1 danger']);
    });
    it('(c) fuel flow 0 throughout -> CHT 1 danger', () => {
        expect(texts(flight({ 'Fuel Flow': () => 0 }))).toEqual(['CHT 1 danger']);
    });
    it('(d) MP missing -> CHT 1 danger', () => {
        expect(texts(flight({}, ['MP']))).toEqual(['CHT 1 danger']);
    });
    it('a dead CHT 3 (all 0) does not stop the CHT 1 mark', () => {
        expect(texts(flight({ 'CHT 3': () => 0 }))).toEqual(['CHT 1 danger']);
    });
    it('the mark spans the exceedance and reports the 60 s mean peak', () => {
        const m = A.marks(null, FlightNormal.summarize(flight({}, ['Carb Temp'])).series, LIMITS);
        expect(m).toHaveLength(1);
        expect(m[0]).toMatchObject({ kind: 'limit', reading: 'CHT 1', level: 'danger', peak: 450 });
        expect(m[0].startMs).toBeGreaterThanOrEqual(T0 + 600000);
        expect(m[0].endMs).toBeLessThan(T0 + 1260000);
    });
    it('R18: a mark right after takeoff that the qualifying series gives is kept (cool ground-roll rows stay out of the mean)', () => {
        // 400 s taxi (10 kt, 1000 RPM), 30 s takeoff roll (40 kt, 2650 RPM) with CHT 1 340, then
        // airborne at 2400 RPM: CHT 1 at 395 (caution 380) for 135 s, then 360
        const L = 430;
        const data = flight({
            'speed_kts': (i) => (i < 400 ? 10 : i < L ? 40 : 125 + 15 * Math.sin(i / 71)),
            'RPM': (i) => (i < 400 ? 1000 : i < L ? 2650 : 2400 + 50 * Math.sin(i / 53)),
            'CHT 1': (i) => (i < L ? 340 : i < L + 135 ? 395 : 360),
        });
        const ser = FlightNormal.summarize(data).series;
        // the old behaviour: limit marks on the qualifying series' own 60 s means
        const old = { t: Float64Array.from(ser.t), cht: new Float32Array(ser.t.length * 4), egt: new Float32Array(ser.t.length * 4),
            oilT: Float32Array.from(ser.oilT), oilP: Float32Array.from(ser.oilP) };
        for (let k = 0; k < ser.t.length; k++) for (let c = 0; c < 4; c++) {
            old.cht[k * 4 + c] = ser.ybar[k * 8 + c];
            old.egt[k * 4 + c] = ser.ybar[k * 8 + 4 + c];
        }
        const oldMarks = A.marks(null, { ...ser, limits: old }, LIMITS);
        expect(oldMarks.map((m) => m.text)).toEqual(['CHT 1 caution']);
        const m = A.marks(null, ser, LIMITS);
        expect(m.map((x) => x.text)).toEqual(['CHT 1 caution']);
        expect(m[0].endMs - m[0].startMs).toBeGreaterThanOrEqual(120000);
        // the two series sample every 10 s from different first rows: starts agree within one step
        expect(m[0].startMs).toBeLessThanOrEqual(oldMarks[0].startMs + 10000);
        expect(m[0].endMs).toBeGreaterThanOrEqual(oldMarks[0].endMs - 10000);
        expect(m[0].peak).toBe(395);
    });

    it('R18: limits means average only rows in the limits set', () => {
        // a 60 kt stretch with CHT 1 at 0-free 200 F must not pull the airborne mean down
        const data = flight({
            'speed_kts': (i) => (i >= 900 && i < 960 ? 60 : 125),
            'CHT 1': (i) => (i >= 900 && i < 960 ? 200 : 350),
        });
        const L = FlightNormal.summarize(data).series.limits;
        for (let k = 0; k < L.t.length; k++) {
            const v = L.cht[k * 4];
            if (Number.isFinite(v)) expect(v).toBe(350);
        }
    });

    it('limit marks come from series.limits, never from the reduced series', () => {
        const s = series(300, (i, y) => { y[0] = 450; });
        delete s.limits;
        expect(A.marks(null, s, LIMITS)).toEqual([]);
        const quiet = series(300);
        quiet.limits.cht.fill(450);
        expect(A.marks(null, quiet, LIMITS).map((m) => m.text)).toEqual(['CHT 1 danger', 'CHT 2 danger', 'CHT 3 danger', 'CHT 4 danger']);
    });
});

describe('FlightAttention.events', () => {
    it('skips blanks', () => {
        const t = [T0, T0 + 1000, T0 + 2000, T0 + 3000];
        expect(A.events(t, ['', 'run-up', '  ', undefined])).toEqual([{ t: T0 + 1000, text: 'run-up' }]);
    });
});
