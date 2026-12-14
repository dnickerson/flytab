/**
 * FlightAttention: marks that point the pilot at stretches of a flight deserving a look (pure, no DOM).
 * Three kinds: 'off' (a cylinder far from its learned normal), 'pull' (one cylinder far from the
 * other three) and 'limit' (a 60 s average over an engine limit). A mark is held only when it lasts
 * HOLD_MS, so a single noisy minute never marks anything.
 */
class FlightAttention {
    static HOLD_MS = 120000;
    static MERGE_GAP_MS = 60000;   // same-kind runs this close merge into one mark
    static MAX_STEP_MS = 30000;    // a longer step between series rows breaks a run
    static OFF_SD = 2.5;
    static PULL_CHT_F = 15;
    static PULL_EGT_F = 50;
    static OUTPUTS = ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'];

    /** Index spans [{ a, b }] of consecutive passing rows, merged, before the hold test. */
    static _spans(t, pass) {
        const spans = [];
        let a = -1;
        for (let i = 0; i < t.length; i++) {
            const ok = !!pass(i);
            if (ok && a >= 0 && t[i] - t[i - 1] > FlightAttention.MAX_STEP_MS) {
                spans.push({ a, b: i - 1 });
                a = -1;
            }
            if (ok) { if (a < 0) a = i; }
            else if (a >= 0) { spans.push({ a, b: i - 1 }); a = -1; }
        }
        if (a >= 0) spans.push({ a, b: t.length - 1 });
        const merged = [];
        for (const s of spans) {
            const last = merged[merged.length - 1];
            if (last && t[s.a] - t[last.b] <= FlightAttention.MERGE_GAP_MS) last.b = s.b;
            else merged.push({ a: s.a, b: s.b });
        }
        return merged.filter((s) => t[s.b] - t[s.a] >= FlightAttention.HOLD_MS);
    }

    /** [{ startMs, endMs }] of held runs (first/last passing row times). */
    static runs(t, pass) {
        return FlightAttention._spans(t, pass).map((s) => ({ startMs: t[s.a], endMs: t[s.b] }));
    }

    static _signed(v) { return (v >= 0 ? '+' : '-') + Math.abs(Math.round(v)) + '°'; }

    /** Text from reading, numbers and fixed words only. */
    static textFor(m) {
        if (m.kind === 'off') return `${m.reading} ${FlightAttention._signed(m.peak)} vs normal`;
        if (m.kind === 'pull') return `${m.reading} ${Math.abs(Math.round(m.peak))}° ${m.peak >= 0 ? 'above' : 'below'} the others`;
        return `${m.reading} ${m.level}`;
    }

    static _push(out, t, span, kind, reading, level, vals, pass) {
        let peak = 0;   // largest magnitude among the PASSING rows only
        for (let i = span.a; i <= span.b; i++) if (pass(i) && Math.abs(vals[i]) > Math.abs(peak)) peak = vals[i];
        const m = { kind, reading, level, startMs: t[span.a], endMs: t[span.b], peak, text: '' };
        m.text = FlightAttention.textFor(m);
        out.push(m);
    }

    /**
     * Marks for one series (model may be null: limit marks only), sorted by startMs. Off-normal
     * and pull marks read the reduced series (qualifying rows); limit marks read series.limits,
     * every airborne row at power (ruling R16). limits are the EngineLimits values.
     */
    static marks(model, series, limits) {
        const NT = FlightNormal.N_TERMS, NO = FlightNormal.N_OUT;
        const t = series.t, n = t.length;
        const out = [];
        if (model && model.B) {
            const r = new Float64Array(n * NO);
            for (let i = 0; i < n; i++) {
                const x = series.xbar.subarray(i * NT, i * NT + NT);
                for (let k = 0; k < NO; k++) r[i * NO + k] = series.ybar[i * NO + k] - FlightNormal.predict(model, x, k);
            }
            // pull[i*NO+k] = r_k minus the mean of the other three of its group
            const pull = new Float64Array(n * NO);
            for (let i = 0; i < n; i++) for (let g = 0; g < 2; g++) {
                let sum = 0;
                for (let c = 0; c < 4; c++) sum += r[i * NO + g * 4 + c];
                for (let c = 0; c < 4; c++) {
                    const v = r[i * NO + g * 4 + c];
                    pull[i * NO + g * 4 + c] = v - (sum - v) / 3;
                }
            }
            for (let k = 0; k < NO; k++) {
                const isEgt = k >= 4;
                const pullF = isEgt ? FlightAttention.PULL_EGT_F : FlightAttention.PULL_CHT_F;
                const sd = model.sd60 ? model.sd60[k] : NaN;
                const isPull = (i) => Math.abs(pull[i * NO + k]) > pullF;
                const isOff = (i) => Math.abs(r[i * NO + k]) > FlightAttention.OFF_SD * sd && (!isEgt || isPull(i));
                const rk = new Float64Array(n), pk = new Float64Array(n);
                for (let i = 0; i < n; i++) { rk[i] = r[i * NO + k]; pk[i] = pull[i * NO + k]; }
                const name = FlightAttention.OUTPUTS[k];
                if (Number.isFinite(sd)) {
                    for (const s of FlightAttention._spans(t, (i) => isOff(i))) FlightAttention._push(out, t, s, 'off', name, null, rk, isOff);
                }
                for (const s of FlightAttention._spans(t, (i) => isPull(i))) FlightAttention._push(out, t, s, 'pull', name, null, pk, isPull);
            }
        }
        if (limits && series.limits) FlightAttention._limitMarks(out, series.limits, limits);
        return out.sort((a, b) => a.startMs - b.startMs);
    }

    /**
     * Limit marks from a limits series ({ t, cht (m x 4), egt (m x 4), oilT, oilP }); levels come
     * from EngineLimits (the ENG page's own rules), judged on 60 s means.
     */
    static _limitMarks(out, lim, L) {
        const t = lim.t, n = lim.t.length;
        const col = (get) => { const v = new Float64Array(n); for (let i = 0; i < n; i++) v[i] = get(i); return v; };
        const high = (name, vals, levelFn) => {
            const lvl = (i) => { const l = levelFn(vals[i], L); return l === 'normal' ? null : l; };
            // peak: the highest reading among the passing rows
            const peak = (s) => {
                let p = NaN;
                for (let i = s.a; i <= s.b; i++) if (lvl(i) !== null && !(vals[i] <= p)) p = vals[i];
                return p;
            };
            FlightAttention._levelRuns(out, t, name, lvl, peak);
        };
        for (let k = 0; k < 8; k++) {
            const arr = k < 4 ? lim.cht : lim.egt, c = k % 4;
            high(FlightAttention.OUTPUTS[k], col((i) => arr[i * 4 + c]),
                k < 4 ? EngineLimits.chtLevel : EngineLimits.egtLevel);
        }
        high('Oil temp', col((i) => lim.oilT[i]), EngineLimits.oilTempLevel);
        const p = col((i) => lim.oilP[i]);
        const lvl = (i) => { const l = EngineLimits.oilPressLevel(p[i], L); return l === 'normal' ? null : l; };
        // peak: the passing reading farthest outside its own limit (lowest if low, highest if high)
        const peak = (s) => {
            let best = NaN, bestD = -Infinity;
            for (let i = s.a; i <= s.b; i++) {
                if (lvl(i) === null) continue;
                const d = p[i] <= L.oilPressCautionLow ? L.oilPressCautionLow - p[i] : p[i] - L.oilPressCautionHigh;
                if (d > bestD) { bestD = d; best = p[i]; }
            }
            return best;
        };
        FlightAttention._levelRuns(out, t, 'Oil pressure', lvl, peak);
    }

    /** Runs of "any level"; danger anywhere in a run makes the whole run danger. */
    static _levelRuns(out, t, name, lvl, peakOf) {
        for (const s of FlightAttention._spans(t, (i) => lvl(i) !== null)) {
            let danger = false;
            for (let i = s.a; i <= s.b; i++) if (lvl(i) === 'danger') { danger = true; break; }
            const m = { kind: 'limit', reading: name, level: danger ? 'danger' : 'caution',
                startMs: t[s.a], endMs: t[s.b], peak: peakOf(s), text: '' };
            m.text = FlightAttention.textFor(m);
            out.push(m);
        }
    }

    /** [{ t, text }] for the non-blank cells of an event column. */
    static events(times, eventCol) {
        const out = [];
        for (let i = 0; i < times.length; i++) {
            const v = eventCol[i];
            if (v == null) continue;
            const s = String(v).trim();
            if (s) out.push({ t: times[i], text: s });
        }
        return out;
    }
}
