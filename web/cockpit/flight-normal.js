/**
 * FlightNormal: pure maths for the learned "normal" cylinder temperatures (no DOM).
 * Turns a parsed flight (FlightPlotsData.parseCsv) into feature rows: radio-spike and
 * altitude-glitch filters, trailing means, and which rows qualify for the fit.
 * Uses FlightPlotsData.trailingMean at call time, so FlightPlotsData must be loaded first.
 */
class FlightNormal {
    static INPUTS = ['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts'];
    static OUTPUTS = ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'];
    static N_TERMS = 17;
    static N_OUT = 8;
    static FEATURE_VERSION = 1;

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
     * Altitude with glitches removed (new array). A jump of more than 2000 ft that is back within
     * 2000 ft of the pre-jump value inside 4 s is a bad reading: rows [i, j) become NaN.
     */
    static filterAltGlitch(times, alt) {
        const n = times.length;
        const out = Float64Array.from(alt);
        for (let i = 1; i < n; i++) {
            if (!(Math.abs(alt[i] - alt[i - 1]) > 2000)) continue;
            for (let j = i + 1; j < n && times[j] - times[i] <= 4000; j++) {
                if (Math.abs(alt[j] - alt[i - 1]) <= 2000) {
                    for (let k = i; k < j; k++) out[k] = NaN;
                    i = j - 1;
                    break;
                }
            }
        }
        return out;
    }

    /**
     * Feature rows for one flight. X (n x 17) and Y (n x 8) are row-major; q[i] = 1 for a
     * qualifying row (speed > 70, RPM > 1800, all features finite, all outputs finite and
     * non-zero); cruise[i] = 1 for a qualifying row in steady cruise. A missing column is NaN,
     * so no row qualifies.
     */
    static rows(data) {
        const FPD = FlightPlotsData;
        const times = data.times;
        const n = times.length;
        const get = (name) => data.columns[name] || new Float64Array(n).fill(NaN);
        const rpm = get('RPM'), ff = get('Fuel Flow'), spd = get('speed_kts'), carb = get('Carb Temp');
        const mp = FlightNormal.filterRadioMp(times, get('MP'), rpm, ff);
        const alt = FlightNormal.filterAltGlitch(times, get('altitude_ft'));

        const m60 = (c) => FPD.trailingMean(times, c, 60000, 30);
        const m300 = (c) => FPD.trailingMean(times, c, 300000, 150);
        const MP60 = m60(mp), RPM60 = m60(rpm), FF60 = m60(ff), ALT60 = m60(alt), CARB60 = m60(carb), SPD60 = m60(spd);
        const MP300 = m300(mp), FF300 = m300(ff), SPD300 = m300(spd);

        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const X = new Float64Array(n * NT);
        const Y = new Float64Array(n * NO);
        const q = new Uint8Array(n), cruise = new Uint8Array(n);
        const outs = FlightNormal.OUTPUTS.map(get);
        let maxSpeed = 0;

        for (let i = 0; i < n; i++) {
            const b = i * NT;
            X[b] = 1;
            X[b + 1] = MP60[i];
            X[b + 2] = RPM60[i] / 1000;
            X[b + 3] = FF60[i];
            X[b + 4] = ALT60[i] / 1000;
            X[b + 5] = CARB60[i] / 100;
            X[b + 6] = SPD60[i] / 100;
            X[b + 7] = MP300[i];
            X[b + 8] = FF300[i];
            X[b + 9] = SPD300[i] / 100;
            for (let k = 1; k <= 6; k++) X[b + 9 + k] = X[b + k] * X[b + k];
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
        };
    }
}
