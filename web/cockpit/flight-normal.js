/**
 * FlightNormal: pure maths for the learned "normal" cylinder temperatures (no DOM).
 * Turns a parsed flight (FlightPlotsData.parseCsv) into feature rows: radio-spike filter,
 * GPS-glitch mask, trailing means, and which rows qualify for the fit.
 * Uses FlightPlotsData.trailingMean at call time, so FlightPlotsData must be loaded first.
 */
class FlightNormal {
    static INPUTS = ['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts'];
    static OUTPUTS = ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'];
    /** Terms 0-15 from the six inputs, 16-17 the Pi's LEAN and RICH mixture state (ruling R19). */
    static N_TERMS = 18;
    static N_OUT = 8;
    /**
     * 2: series.limits added (ruling R16); 3: terms 16-17, the Pi's mixture state (R19).
     * A bump deletes every cached record, so each is re-read once.
     */
    static FEATURE_VERSION = 3;
    /** The Pi's Operating_Condition values; any other cell (blank or other text) is missing. */
    static MIXTURE_STATES = Object.freeze(['LEAN', 'PEAK', 'RICH']);
    /**
     * Each input is centred on a fixed cruise reference and scaled, after averaging:
     * (mean - REF) / SCALE. A fixed offset and scale never change a prediction, only the
     * conditioning of the fit (raw squares of RPM and altitude gave cond(C) near 3e8).
     */
    static REF = Object.freeze({ 'MP': 24, 'RPM': 2400, 'Fuel Flow': 8, 'altitude_ft': 6000, 'Carb Temp': 50, 'speed_kts': 140 });
    static SCALE = Object.freeze({ 'MP': 1, 'RPM': 100, 'Fuel Flow': 1, 'altitude_ft': 1000, 'Carb Temp': 10, 'speed_kts': 10 });

    /**
     * MP with radio-key spikes removed (new array). A rise of 1.5 inHg or more that is back
     * within 0.5 of the pre-rise value inside 8 s, with RPM (within 20) and fuel flow (within 0.5)
     * unchanged throughout, is a radio transmission, not a throttle move: it is set to the pre-rise MP.
     */
    static filterRadioMp(times, mp, rpm, ff) {
        const n = times.length;
        const out = Float64Array.from(mp);
        for (let i = 1; i < n; i++) {
            const p = i - 1;
            if (!(out[i] - out[p] >= 1.5)) continue;
            let j = -1;
            for (let k = i + 1; k < n && times[k] - times[p] <= 8000; k++) {
                if (out[k] <= out[p] + 0.5) { j = k; break; }
            }
            if (j < 0) continue;
            let flat = true;
            for (let k = i; k < j && flat; k++) {
                flat = Math.abs(rpm[k] - rpm[p]) <= 20 && Math.abs(ff[k] - ff[p]) <= 0.5;   // NaN fails
            }
            if (!flat) continue;
            for (let k = i; k < j; k++) out[k] = out[p];
            i = j - 1;
        }
        return out;
    }

    /**
     * GPS glitch rows (ruling R8): 1 = masked. Scans left to right keeping ref = the last finite
     * altitude not masked. Row i starts a glitch when |alt[i] - ref| > 2000 ft and some j > i with
     * times[j] - times[i] <= 15 s is back within 2000 ft of ref (the first such j): rows [i, j) are
     * masked and the scan resumes at j, so a second jump inside [i, j) is part of the same glitch.
     * A jump that does not come back in 15 s is a real change and becomes the new ref.
     */
    static gpsGlitchMask(times, alt) {
        const n = times.length;
        const mask = new Uint8Array(n);
        let ref = NaN;
        for (let i = 0; i < n; i++) {
            const a = alt[i];
            if (!Number.isFinite(a)) continue;
            if (Number.isFinite(ref) && Math.abs(a - ref) > 2000) {
                let j = -1;
                for (let k = i + 1; k < n && times[k] - times[i] <= 15000; k++) {
                    if (Math.abs(alt[k] - ref) <= 2000) { j = k; break; }   // NaN fails
                }
                if (j >= 0) {
                    for (let k = i; k < j; k++) mask[k] = 1;
                    i = j - 1;                    // row j is then read as a normal row
                    continue;
                }
            }
            ref = a;
        }
        return mask;
    }

    /**
     * Feature rows for one flight. X (n x 18) and Y (n x 8) are row-major. Terms: 0 = 1;
     * 1-6 = 60 s means of MP, RPM, fuel flow, altitude, carb temp, speed; 7-9 = 300 s means of
     * MP, fuel flow, speed; 10-15 = squares of terms 1-6; each mean centred and scaled by
     * REF / SCALE. 16-17 = 60 s means of the Pi's mixture state (ruling R19), read from
     * data.text.Operating_Condition: 16 is LEAN (1 on LEAN, 0 on PEAK or RICH), 17 is RICH
     * (1 on RICH, 0 on LEAN or PEAK); a blank or any other cell is missing, like MP 0, and a
     * recording without the column has no qualifying rows. Not centred or squared (fractions
     * in [0, 1]). Y is raw (deg F). q[i] = 1 for a
     * qualifying row (speed > 70, RPM > 1800, all features finite, all outputs finite and
     * non-zero); cruise[i] = 1 for a qualifying row in steady cruise. spd is the glitch-masked
     * speed and rpm the raw RPM, per row (for the limits series). A missing column is NaN,
     * so no row qualifies. MP and fuel flow 0 are missing; in GPS-glitch rows altitude and speed
     * are missing (for the means, the speed tests and maxSpeed).
     */
    static rows(data) {
        const FPD = FlightPlotsData;
        const times = data.times;
        const n = times.length;
        const get = (name) => data.columns[name] || new Float64Array(n).fill(NaN);
        // MP or fuel flow 0 is a missing reading (the recorder writes 0), ruling R9
        const zeroNaN = (c) => Float64Array.from(c, (v) => (v === 0 ? NaN : v));
        const rpm = get('RPM'), ff = zeroNaN(get('Fuel Flow')), carb = get('Carb Temp');
        const mp = FlightNormal.filterRadioMp(times, zeroNaN(get('MP')), rpm, ff);
        // GPS glitch rows: altitude and speed are both missing there (ruling R8)
        const glitch = FlightNormal.gpsGlitchMask(times, get('altitude_ft'));
        const alt = Float64Array.from(get('altitude_ft'), (v, i) => (glitch[i] ? NaN : v));
        const spd = Float64Array.from(get('speed_kts'), (v, i) => (glitch[i] ? NaN : v));

        // every count threshold is half the rows the window holds at this file's rate (ruling R7)
        const step = FPD.rowStepMs(times);
        const m60 = (c) => FPD.trailingMean(times, c, 60000, FPD.halfWindowCount(step, 60000));
        const m300 = (c) => FPD.trailingMean(times, c, 300000, FPD.halfWindowCount(step, 300000));
        const MP60 = m60(mp), RPM60 = m60(rpm), FF60 = m60(ff), ALT60 = m60(alt), CARB60 = m60(carb), SPD60 = m60(spd);
        const MP300 = m300(mp), FF300 = m300(ff), SPD300 = m300(spd);
        // the Pi's mixture state (ruling R19): 1 / 0 indicators, NaN when blank or unknown
        const cond = (data.text && data.text.Operating_Condition) || [];
        const STATES = FlightNormal.MIXTURE_STATES;
        const state = (want) => Float64Array.from({ length: n },
            (_, i) => (cond[i] === want ? 1 : STATES.includes(cond[i]) ? 0 : NaN));
        const LEAN60 = m60(state('LEAN')), RICH60 = m60(state('RICH'));

        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const X = new Float64Array(n * NT);
        const Y = new Float64Array(n * NO);
        const q = new Uint8Array(n), cruise = new Uint8Array(n);
        const outs = FlightNormal.OUTPUTS.map(get);
        let maxSpeed = 0;

        const R = FlightNormal.REF, S = FlightNormal.SCALE;
        const cs = (v, name) => (v - R[name]) / S[name];

        for (let i = 0; i < n; i++) {
            const b = i * NT;
            X[b] = 1;
            X[b + 1] = cs(MP60[i], 'MP');
            X[b + 2] = cs(RPM60[i], 'RPM');
            X[b + 3] = cs(FF60[i], 'Fuel Flow');
            X[b + 4] = cs(ALT60[i], 'altitude_ft');
            X[b + 5] = cs(CARB60[i], 'Carb Temp');
            X[b + 6] = cs(SPD60[i], 'speed_kts');
            X[b + 7] = cs(MP300[i], 'MP');
            X[b + 8] = cs(FF300[i], 'Fuel Flow');
            X[b + 9] = cs(SPD300[i], 'speed_kts');
            for (let k = 1; k <= 6; k++) X[b + 9 + k] = X[b + k] * X[b + k];
            X[b + 16] = LEAN60[i];
            X[b + 17] = RICH60[i];
            for (let k = 0; k < NO; k++) Y[i * NO + k] = outs[k][i];
            if (spd[i] > maxSpeed) maxSpeed = spd[i];
        }

        let lo = 0;
        for (let i = 0; i < n; i++) {
            if (!(spd[i] > 70 && rpm[i] > 1800)) continue;
            let ok = true;
            for (let k = 0; k < NT && ok; k++) ok = Number.isFinite(X[i * NT + k]);
            for (let k = 0; k < NO && ok; k++) { const v = Y[i * NO + k]; ok = Number.isFinite(v) && v !== 0; }
            if (!ok) continue;
            q[i] = 1;
            if (spd[i] > 100 && rpm[i] >= 2200 && rpm[i] <= 2500) {
                while (times[lo] <= times[i] - 120000) lo++;
                let mn = Infinity, mx = -Infinity;
                for (let k = lo; k <= i; k++) {
                    const v = alt[k];
                    if (v < mn) mn = v;
                    if (v > mx) mx = v;
                }
                if (mx - mn < 300) cruise[i] = 1;
            }
        }

        return {
            n, t: Float64Array.from(times), X, Y, q, cruise, maxSpeed,
            oilT: Float64Array.from(get('Oil Temp')), oilP: Float64Array.from(get('Oil Pressure')),
            spd, rpm,
            // per-row inputs for noNormalReason (ruling R20): fuel flow as recorded, MP with 0 as
            // missing, carb temp, the GPS glitch mask and the Pi's mixture state
            why: { ff: get('Fuel Flow'), mp, carb, glitch, cond },
        };
    }

    static NO_NORMAL_MIN_MS = 30000;

    /**
     * Why row i of rows() output has no normal (rulings R20, R21), first match wins:
     * "On the ground or low power" when RPM <= 1800 (or missing) or the GPS speed is <= 70 kt;
     * then the first required input missing at the row: GPS speed (blank at RPM > 1800: a Stratux
     * link drop in flight is not "on the ground", R21; a GPS-glitch row, whose speed is masked,
     * is left to "GPS glitch"), fuel flow 0 (or blank), MP 0 or blank, carb temp blank, a GPS
     * glitch, the mixture state not LEAN / PEAK / RICH; otherwise "No normal: averages filling"
     * (the trailing 60 s / 300 s windows are still filling, e.g. after a gap or a dropout).
     */
    static noNormalReason(rows, i) {
        const w = rows.why;
        if (FlightNormal._ground(rows, i)) return 'On the ground or low power';
        if (!w.glitch[i] && !Number.isFinite(rows.spd[i])) return 'No normal: GPS speed missing';
        const ff = w.ff[i];
        if (!(Number.isFinite(ff) && ff !== 0)) return 'No normal: fuel flow reads 0';
        if (!Number.isFinite(w.mp[i])) return 'No normal: MP missing';
        if (!Number.isFinite(w.carb[i])) return 'No normal: carb temp missing';
        if (w.glitch[i]) return 'No normal: GPS glitch';
        if (!FlightNormal.MIXTURE_STATES.includes(w.cond[i])) return 'No normal: mixture state missing';
        return 'No normal: averages filling';
    }

    /**
     * True when row i is on the ground or at low power (noNormalReason's first test): RPM <= 1800
     * or missing, or a GPS speed of 70 kt or less. A missing speed is not ground (R21).
     */
    static _ground(rows, i) {
        return !(rows.rpm[i] > 1800) || rows.spd[i] <= 70;
    }

    /**
     * The vs normal gaps to explain (ruling R20): [{ startMs, endMs, reason }] in time order.
     * none[i] is set where the chart's cylinder lines have no normal. A run of such rows lasting
     * minMs or more (first to last row) is split where it passes between "on the ground or low
     * power" and airborne at power, so taxi and an in-flight dropout get their own reason; a part
     * shorter than minMs joins its longer neighbour first (speed or RPM near a threshold must not
     * cut it into slivers). Each part's reason is noNormalReason at its middle row. Parts are edge
     * to edge: each ends where the next starts, the last at the run's last row.
     */
    static noNormalStretches(rows, none, minMs = FlightNormal.NO_NORMAL_MIN_MS) {
        const t = rows.t, n = rows.n, out = [];
        for (let s = 0; s < n; s++) {
            if (!none[s]) continue;
            let e = s;
            while (e + 1 < n && none[e + 1]) e++;
            if (t[e] - t[s] >= minMs) {
                const parts = [];
                for (let i = s; i <= e; i++) {
                    const g = FlightNormal._ground(rows, i);
                    const last = parts[parts.length - 1];
                    if (last && last.g === g) last.b = i; else parts.push({ a: i, b: i, g });
                }
                const dur = (p) => t[p.b] - t[p.a];
                while (parts.length > 1) {
                    let k = -1;
                    for (let j = 0; j < parts.length; j++) {
                        if (dur(parts[j]) < minMs && (k < 0 || dur(parts[j]) < dur(parts[k]))) k = j;
                    }
                    if (k < 0) break;
                    const prev = parts[k - 1], next = parts[k + 1];
                    const into = !prev ? next : !next ? prev : (dur(next) > dur(prev) ? next : prev);
                    if (into === prev) prev.b = parts[k].b; else next.a = parts[k].a;
                    parts.splice(k, 1);
                    const a = parts[k - 1], b = parts[k];       // now neighbours: join when alike
                    if (a && b && a.g === b.g) { a.b = b.b; parts.splice(k, 1); }
                }
                parts.forEach((p, j) => out.push({
                    startMs: t[p.a],
                    endMs: j + 1 < parts.length ? t[parts[j + 1].a] : t[p.b],
                    reason: FlightNormal.noNormalReason(rows, (p.a + p.b) >> 1),
                }));
            }
            s = e;
        }
        return out;
    }

    /** FNV-1a 32-bit hash of the UTF-8 bytes of str, as 8 lowercase hex digits. */
    static hashId(str) {
        let h = 0x811c9dc5;
        for (const b of new TextEncoder().encode(String(str))) {
            h ^= b;
            h = Math.imul(h, 0x01000193);
        }
        return (h >>> 0).toString(16).padStart(8, '0');
    }

    /**
     * Normal-equation sums, all zero. xtx is N_TERMS x N_TERMS and xty N_TERMS x 8, row-major
     * (xty[term * 8 + out]); sx, sy and syy are the column sums of X, Y and Y squared.
     */
    static emptySums() {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        return {
            n: 0, xtx: new Float64Array(NT * NT), xty: new Float64Array(NT * NO),
            sx: new Float64Array(NT), sy: new Float64Array(NO), syy: new Float64Array(NO),
        };
    }

    /** a + b as a new Sums object (inputs untouched). */
    static addSums(a, b) {
        const s = FlightNormal.emptySums();
        s.n = a.n + b.n;
        for (const k of ['xtx', 'xty', 'sx', 'sy', 'syy']) {
            const out = s[k], x = a[k], y = b[k];
            for (let i = 0; i < out.length; i++) out[i] = x[i] + y[i];
        }
        return s;
    }

    /** Sums over the rows of FlightNormal.rows() output where mask[i] is set. */
    static sumsOf(rows, mask) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const s = FlightNormal.emptySums();
        const { X, Y } = rows;
        const { xtx, xty, sx, sy, syy } = s;
        for (let i = 0; i < rows.n; i++) {
            if (!mask[i]) continue;
            s.n++;
            const bx = i * NT, by = i * NO;
            for (let j = 0; j < NT; j++) {
                const xj = X[bx + j];
                sx[j] += xj;
                for (let k = j; k < NT; k++) xtx[j * NT + k] += xj * X[bx + k];
                for (let o = 0; o < NO; o++) xty[j * NO + o] += xj * Y[by + o];
            }
            for (let o = 0; o < NO; o++) { const y = Y[by + o]; sy[o] += y; syy[o] += y * y; }
        }
        for (let j = 1; j < NT; j++) for (let k = 0; k < j; k++) xtx[j * NT + k] = xtx[k * NT + j];
        return s;
    }

    /**
     * Least-squares fit from summed normal equations: { B (N_TERMS x 8, row-major), sd (per-row
     * residual SD, divisor n - N_TERMS), n, id: hashId(idSource) }. Solved in centred form on
     * terms 1 to N_TERMS - 1 (Cholesky), intercept from the means. null when n < 10 x N_TERMS
     * (180) or the system is singular (a constant feature, or a Cholesky pivot <= 1e-10 x that
     * diagonal entry of C). A mixture state never seen in the fit rows (ruling R19: never RICH,
     * say, or never PEAK, when LEAN + RICH = 1 on every row) is such a singular system.
     */
    static fit(sumsList, idSource = '') {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        if (!sumsList || !sumsList.length) return null;
        const s = sumsList.reduce((acc, x) => FlightNormal.addSums(acc, x), FlightNormal.emptySums());
        const n = s.n;
        if (!(n >= 10 * NT)) return null;
        // a non-finite sum (a corrupt cached record) would give a NaN model
        for (const arr of [s.xtx, s.xty, s.sx, s.sy, s.syy]) {
            for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) return null;
        }

        const P = NT - 1;                         // terms 1..NT-1
        const mx = new Float64Array(NT), my = new Float64Array(NO);
        for (let j = 0; j < NT; j++) mx[j] = s.sx[j] / n;
        for (let o = 0; o < NO; o++) my[o] = s.sy[o] / n;
        const C = new Float64Array(P * P), c = new Float64Array(P * NO);
        for (let a = 0; a < P; a++) {
            const j = a + 1;
            for (let b = 0; b < P; b++) C[a * P + b] = s.xtx[j * NT + b + 1] / n - mx[j] * mx[b + 1];
            for (let o = 0; o < NO; o++) c[a * NO + o] = s.xty[j * NO + o] / n - mx[j] * my[o];
        }

        // Cholesky C = L L^T. A term whose variance is rounding noise next to its mean square
        // (a constant such as Carb Temp 47, whose centred diagonal need not come out exactly 0)
        // counts as singular too.
        const L = new Float64Array(P * P);
        for (let a = 0; a < P; a++) {
            const diag = C[a * P + a];
            const meanSq = s.xtx[(a + 1) * NT + a + 1] / n;
            if (!(diag > 1e-12 * meanSq)) return null;
            for (let b = 0; b <= a; b++) {
                let v = C[a * P + b];
                for (let k = 0; k < b; k++) v -= L[a * P + k] * L[b * P + k];
                if (a === b) {
                    if (!(v > 1e-10 * diag)) return null;
                    L[a * P + a] = Math.sqrt(v);
                } else {
                    L[a * P + b] = v / L[b * P + b];
                }
            }
        }

        const B = new Float64Array(NT * NO), sd = new Float64Array(NO);
        const z = new Float64Array(P), beta = new Float64Array(P);
        for (let o = 0; o < NO; o++) {
            for (let a = 0; a < P; a++) {               // L z = c
                let v = c[a * NO + o];
                for (let k = 0; k < a; k++) v -= L[a * P + k] * z[k];
                z[a] = v / L[a * P + a];
            }
            for (let a = P - 1; a >= 0; a--) {          // L^T beta = z
                let v = z[a];
                for (let k = a + 1; k < P; k++) v -= L[k * P + a] * beta[k];
                beta[a] = v / L[a * P + a];
            }
            let icpt = my[o], bc = 0;
            for (let a = 0; a < P; a++) {
                B[(a + 1) * NO + o] = beta[a];
                icpt -= mx[a + 1] * beta[a];
                bc += beta[a] * c[a * NO + o];
            }
            B[o] = icpt;
            // rss = syy - 2 B.xty + B^T xtx B, written centred (the same quantity, less
            // cancellation): n (syy/n - ybar^2 - beta.c). Rounding can leave it just below 0.
            const rss = n * (s.syy[o] / n - my[o] * my[o] - bc);
            sd[o] = Math.sqrt(Math.max(0, rss) / (n - NT));
        }
        return { B, sd, n, id: FlightNormal.hashId(idSource) };
    }

    /** x . B for one output (x has the N_TERMS terms, x[0] = 1). */
    static predict(model, x, out) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        let v = 0;
        for (let j = 0; j < NT; j++) v += x[j] * model.B[j * NO + out];
        return v;
    }

    /**
     * Means of X and Y over the qualifying rows in (t - windowMs, t], row-major like rows.X / Y.
     * NaN unless row i qualifies and the window holds at least minCount qualifying rows; minCount
     * defaults to half the rows the window holds at the rows' rate (ruling R7).
     */
    static windowMeans(rows, windowMs = 60000, minCount) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const { n, t, X, Y, q } = rows;
        if (minCount === undefined) {
            minCount = FlightPlotsData.halfWindowCount(FlightPlotsData.rowStepMs(t), windowMs);
        }
        const xbar = new Float64Array(n * NT).fill(NaN), ybar = new Float64Array(n * NO).fill(NaN);
        const sumX = new Float64Array(NT), sumY = new Float64Array(NO);
        let left = 0, count = 0;
        for (let i = 0; i < n; i++) {
            if (q[i]) {
                for (let j = 0; j < NT; j++) sumX[j] += X[i * NT + j];
                for (let o = 0; o < NO; o++) sumY[o] += Y[i * NO + o];
                count++;
            }
            while (t[left] <= t[i] - windowMs) {
                if (q[left]) {
                    for (let j = 0; j < NT; j++) sumX[j] -= X[left * NT + j];
                    for (let o = 0; o < NO; o++) sumY[o] -= Y[left * NO + o];
                    count--;
                }
                left++;
            }
            if (!q[i] || count < minCount || count === 0) continue;
            for (let j = 0; j < NT; j++) xbar[i * NT + j] = sumX[j] / count;
            for (let o = 0; o < NO; o++) ybar[i * NO + o] = sumY[o] / count;
        }
        return { xbar, ybar };
    }

    /** ybar - xbar . B at row i of windowMeans output; NaN when either is NaN. */
    static residual60(model, wm, i, out) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        return wm.ybar[i * NO + out] - FlightNormal.predict(model, wm.xbar.subarray(i * NT, i * NT + NT), out);
    }

    /** A recording's mean difference from normal per output: sy/n - (sx/n) . B; all NaN when n = 0. */
    static meanDiff(model, sums) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const out = new Float64Array(NO).fill(NaN);
        if (!sums.n) return out;
        for (let o = 0; o < NO; o++) {
            let v = sums.sy[o] / sums.n;
            for (let j = 0; j < NT; j++) v -= (sums.sx[j] / sums.n) * model.B[j * NO + o];
            out[o] = v;
        }
        return out;
    }

    /**
     * One recording reduced for the cache: time span, max speed, airborne (max speed >= 60),
     * the row step (FlightPlotsData.rowStepMs, so a count of rows can be read as time),
     * sums over qualifying rows and over cruise rows, and a series of 60 s window means at
     * qualifying rows at least 10 s apart (with 60 s means of oil temp and pressure).
     * series.limits (ruling R16) is for limit marks: rows at glitch-masked speed > 70 kt and
     * RPM > 1800, at least 10 s apart, each value the 60 s trailing mean of that reading's own
     * valid values (finite; CHT and EGT also non-zero) over rows in that set only (R18), NaN
     * under half a window of them. It needs
     * no MP, fuel flow, altitude or carb temp, so a dropout there never hides an exceedance.
     * A ground-only recording gets empty sums and an empty series (limits included).
     */
    static summarize(data) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const times = data.times;
        const rows = FlightNormal.rows(data);
        const airborne = rows.maxSpeed >= 60;
        const result = {
            firstMs: times.length ? times[0] : NaN,
            lastMs: times.length ? times[times.length - 1] : NaN,
            maxSpeed: rows.maxSpeed, airborne, rowStepMs: FlightPlotsData.rowStepMs(times),
            sums: FlightNormal.emptySums(), cruise: FlightNormal.emptySums(),
            series: { t: new Float64Array(0), xbar: new Float32Array(0), ybar: new Float32Array(0),
                oilT: new Float32Array(0), oilP: new Float32Array(0), limits: FlightNormal._emptyLimits() },
        };
        if (!airborne) return result;
        result.sums = FlightNormal.sumsOf(rows, rows.q);
        result.cruise = FlightNormal.sumsOf(rows, rows.cruise);

        const half60 = FlightPlotsData.halfWindowCount(FlightPlotsData.rowStepMs(times), 60000);
        const wm = FlightNormal.windowMeans(rows, 60000, half60);
        const kept = [];
        let last = -Infinity;
        for (let i = 0; i < rows.n; i++) {
            if (!rows.q[i] || rows.t[i] < last + 10000) continue;
            let ok = true;
            for (let j = 0; j < NT && ok; j++) ok = Number.isFinite(wm.xbar[i * NT + j]);
            for (let o = 0; o < NO && ok; o++) ok = Number.isFinite(wm.ybar[i * NO + o]);
            if (!ok) continue;
            kept.push(i);
            last = rows.t[i];
        }
        const m = kept.length;
        const oilT = FlightPlotsData.trailingMean(times, rows.oilT, 60000, half60);
        const oilP = FlightPlotsData.trailingMean(times, rows.oilP, 60000, half60);
        const ser = { t: new Float64Array(m), xbar: new Float32Array(m * NT), ybar: new Float32Array(m * NO),
            oilT: new Float32Array(m), oilP: new Float32Array(m) };
        kept.forEach((i, k) => {
            ser.t[k] = rows.t[i];
            ser.xbar.set(wm.xbar.subarray(i * NT, i * NT + NT), k * NT);
            ser.ybar.set(wm.ybar.subarray(i * NO, i * NO + NO), k * NO);
            ser.oilT[k] = oilT[i];
            ser.oilP[k] = oilP[i];
        });
        ser.limits = FlightNormal._limitsSeries(data, rows, half60);
        result.series = ser;
        return result;
    }

    static _emptyLimits() {
        return { t: new Float64Array(0), cht: new Float32Array(0), egt: new Float32Array(0),
            oilT: new Float32Array(0), oilP: new Float32Array(0) };
    }

    /**
     * series.limits for summarize (rulings R16, R18). The limits set is every row at glitch-masked
     * speed > 70 kt and RPM > 1800; the series keeps such rows at least 10 s apart, skipping rows
     * whose ten means are all NaN (as the qualifying series skips rows without means). Each value is
     * the 60 s trailing mean of that reading over rows in the limits set only (R18: takeoff roll,
     * taxi and idle descent never enter it, as windowMeans uses qualifying rows only), valid values
     * only (finite; CHT and EGT also non-zero), NaN under half60 of them.
     */
    static _limitsSeries(data, rows, half60) {
        const times = data.times, n = rows.n;
        const inSet = new Uint8Array(n);
        for (let i = 0; i < n; i++) if (rows.spd[i] > 70 && rows.rpm[i] > 1800) inSet[i] = 1;
        // zeroMissing: a CHT/EGT probe reads 0 when it is dead or missing, not a reading
        const mean = (name, zeroMissing) => {
            const c = data.columns[name];
            if (!c) return null;
            const v = Float64Array.from(c, (x, i) => (!inSet[i] || (zeroMissing && x === 0) ? NaN : x));
            return FlightPlotsData.trailingMean(times, v, 60000, half60);
        };
        const cols = [];                                   // CHT 1-4, EGT 1-4, oil temp, oil pressure
        for (let c = 1; c <= 4; c++) cols.push(mean(`CHT ${c}`, true));
        for (let c = 1; c <= 4; c++) cols.push(mean(`EGT ${c}`, true));
        cols.push(mean('Oil Temp', false), mean('Oil Pressure', false));
        // Like the qualifying series, a row whose means are all NaN (the first half window after
        // the set starts) is skipped before the 10 s spacing, so both series start on the same row.
        const kept = [];
        let last = -Infinity;
        for (let i = 0; i < n; i++) {
            if (!inSet[i] || rows.t[i] < last + 10000) continue;
            if (!cols.some((col) => col && Number.isFinite(col[i]))) continue;
            kept.push(i);
            last = rows.t[i];
        }
        const m = kept.length;
        const lim = { t: new Float64Array(m), cht: new Float32Array(m * 4), egt: new Float32Array(m * 4),
            oilT: new Float32Array(m), oilP: new Float32Array(m) };
        kept.forEach((i, k) => {
            lim.t[k] = rows.t[i];
            for (let c = 0; c < 4; c++) {
                lim.cht[k * 4 + c] = cols[c] ? cols[c][i] : NaN;
                lim.egt[k * 4 + c] = cols[4 + c] ? cols[4 + c][i] : NaN;
            }
            lim.oilT[k] = cols[8] ? cols[8][i] : NaN;
            lim.oilP[k] = cols[9] ? cols[9][i] : NaN;
        });
        return lim;
    }

    /**
     * Typical spread per output: SD (divisor m - 1) of ybar - xbar . B over every row of every
     * series. Rows with a NaN value are skipped; NaN for an output with fewer than 2 rows.
     */
    static spread60(model, seriesList) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const out = new Float64Array(NO);
        for (let o = 0; o < NO; o++) {
            let count = 0, mean = 0, m2 = 0;          // Welford
            for (const ser of seriesList) {
                const m = ser.t.length;
                for (let k = 0; k < m; k++) {
                    const r = ser.ybar[k * NO + o] - FlightNormal.predict(model, ser.xbar.subarray(k * NT, k * NT + NT), o);
                    if (!Number.isFinite(r)) continue;
                    count++;
                    const d = r - mean;
                    mean += d / count;
                    m2 += d * (r - mean);
                }
            }
            out[o] = count >= 2 ? Math.sqrt(m2 / (count - 1)) : NaN;
        }
        return out;
    }
}
