/**
 * FlyTab - Power by MP / RPM (web/shared/power-chart.js).
 *
 * Pure computation: no DOM, no network, no storage. Used by cockpit/power-chart-panel.js so the
 * pilot can set % power from manifold pressure and RPM without the fuel-flow reading.
 *
 * SOURCE. Lycoming curve No. 13358, "Sea Level and Altitude Performance", engine model O-360,
 * 180 HP, compression ratio 8.50:1 — Figure 3-42 of the Lycoming O-360 Operator's Manual,
 * P/N 60297-12, which lists the O-360-A1A. The chart is a graph; every number in O360_A1A below
 * was READ OFF IT (page rendered at 600 dpi from a 154 ppi scan, gridlines located by pixel
 * profile, each straight line fitted by a line search). Reading accuracy is about +-2 HP
 * (+-1 % power). See docs/superpowers/specs/2026-12-17-power-mp-chart-design.md.
 *
 * METHOD (printed on the chart):
 *   1. Locate A on the full-throttle altitude curve for the given RPM and MP.
 *   2. Locate B on the sea-level curve for that RPM and MP and transfer it to C (sea level on
 *      the altitude chart).
 *   3. Connect A and C by a straight line and read horsepower at the given altitude D.
 *   4. Correct for inlet air temperature T versus standard altitude temperature Ts:
 *      HP at D x sqrt((460 + Ts) / (460 + T)) = actual HP.
 * The altitude axis of the chart is NOT linear in feet, so the straight line A-C is linear in
 * chart position `u` (0 = sea level, 1 = 24,000 ft), not in feet. altGridU holds the measured
 * position of each 1,000 ft gridline.
 *
 * What is NOT read off the chart:
 *   - Full-throttle MP at sea level: derived as the MP where the sea-level line reaches the
 *     full-throttle sea-level HP (ftSlHp).
 *   - MP between two labelled full-throttle MP lines (28, 26 ... 12 in. Hg): interpolated, as
 *     the Lycoming procedure requires.
 *   - Sea-level lines below 17 in. Hg (the chart's left edge): extended as straight lines.
 *     Results that use that extension are flagged `extrapolated`.
 *   - Ts: ISA, 59 F - 3.566 F per 1,000 ft.
 *
 * The chart is for best-power mixture ("maximum power mixture unless otherwise noted").
 */
const PowerChart = (() => {
    'use strict';

    const PA_MIN_FT = 0;
    const PA_MAX_FT = 20000;
    const OAT_MIN_F = -60;
    const OAT_MAX_F = 130;

    /**
     * Lycoming curve 13358 as read off the chart. Per RPM:
     *   sl:   [slope, intercept]  sea-level line, HP = slope * MP + intercept (read 17-29 in.)
     *   ftSlHp: hp                full throttle at sea level (read); its MP is where the sea-level
 *                             line reaches this HP (derived in ftPoints, not stored)
     *   ft:   [[mp, u, hp], ...]  full-throttle point A for each labelled MP line, MP descending
     */
    const O360_A1A = Object.freeze({
        id: 'lycoming-13358-o360-a1a',
        ratedHp: 180,
        slMinReadMp: 17.0,
        source: 'Lycoming curve 13358 (O-360-A1A, 180 HP), Fig. 3-42, Operator\'s Manual 60297-12',
        altGridU: [0.0, 0.0495, 0.1005, 0.1546, 0.2049, 0.2582, 0.3027, 0.3507, 0.3949, 0.441,
            0.4897, 0.5308, 0.5689, 0.612, 0.6493, 0.69, 0.7235, 0.7643, 0.7974, 0.8343, 0.8713,
            0.9056, 0.9375, 0.968, 1.0],
        rpms: {
            2700: { sl: [8.442, -62.45], ftSlHp: 180.2, ft: [[28, 0.0422, 175.4], [26, 0.1397, 164.3], [24, 0.2549, 151.2], [22, 0.3623, 139.0], [20, 0.4857, 124.9], [18, 0.5799, 114.2], [16, 0.7016, 100.3], [14, 0.8207, 86.8], [12, 0.9470, 72.4]] },
            2600: { sl: [8.027, -56.81], ftSlHp: 174.6, ft: [[28, 0.0440, 169.8], [26, 0.1432, 158.9], [24, 0.2574, 146.5], [22, 0.3654, 134.7], [20, 0.4867, 121.5], [18, 0.5826, 111.0], [16, 0.7032, 97.8], [14, 0.8220, 84.9], [12, 0.9483, 71.1]] },
            2400: { sl: [7.748, -59.73], ftSlHp: 163.8, ft: [[28, 0.0476, 159.0], [26, 0.1500, 148.8], [24, 0.2624, 137.5], [22, 0.3712, 126.5], [20, 0.4886, 114.7], [18, 0.5880, 104.8], [16, 0.7063, 92.9], [14, 0.8247, 81.0], [12, 0.9511, 68.3]] },
            2200: { sl: [7.161, -55.99], ftSlHp: 152.5, ft: [[28, 0.0513, 147.7], [26, 0.1571, 138.0], [24, 0.2676, 127.8], [22, 0.3775, 117.6], [20, 0.4908, 107.2], [18, 0.5941, 97.6], [16, 0.7102, 86.9], [14, 0.8281, 76.0], [12, 0.9551, 64.3]] },
            2000: { sl: [6.823, -58.65], ftSlHp: 141.0, ft: [[28, 0.0550, 136.4], [26, 0.1642, 127.2], [24, 0.2730, 118.0], [22, 0.3839, 108.7], [20, 0.4930, 99.5], [18, 0.6003, 90.5], [16, 0.7140, 80.9], [14, 0.8317, 71.0], [12, 0.9592, 60.2]] },
        },
    });

    const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

    /** Chart position u (0..1) of a pressure altitude, piecewise linear between 1,000 ft gridlines. */
    function chartU(chart, paFt) {
        const g = chart.altGridU;
        const k = paFt / 1000;
        if (k <= 0) return g[0];
        const last = g.length - 1;
        if (k >= last) return g[last];
        const i = Math.floor(k);
        return g[i] + (g[i + 1] - g[i]) * (k - i);
    }

    /** ISA temperature, deg F, at a pressure altitude. */
    function stdTempF(paFt) {
        return 59 - 3.566 * (paFt / 1000);
    }

    /** Lycoming's temperature correction: actual HP = standard HP x this. */
    function tempFactor(paFt, oatF) {
        return Math.sqrt((460 + stdTempF(paFt)) / (460 + oatF));
    }

    /** Full-throttle points of one RPM, sea level first: [[mp, u, hp], ...] with u ascending. */
    function ftPoints(c) {
        return [[(c.ftSlHp - c.sl[1]) / c.sl[0], 0, c.ftSlHp], ...c.ft];
    }

    /** Point A (u, hp) for an MP, or null outside the full-throttle lines. */
    function pointA(c, mp) {
        const pts = ftPoints(c);
        for (let i = 0; i < pts.length - 1; i++) {
            const [m1, u1, h1] = pts[i];
            const [m2, u2, h2] = pts[i + 1];
            if (mp <= m1 + 1e-9 && mp >= m2 - 1e-9) {
                const f = m1 === m2 ? 0 : (m1 - mp) / (m1 - m2);
                return { u: u1 + (u2 - u1) * f, hp: h1 + (h2 - h1) * f };
            }
        }
        return null;
    }

    /**
     * Standard-temperature HP for an RPM drawn on the chart, an MP and a pressure altitude.
     * Null when the RPM is not on the chart, the MP is outside the full-throttle lines, or the
     * altitude is above full throttle for that MP.
     */
    function hpStandard(chart, rpm, mp, paFt) {
        const c = chart.rpms[rpm];
        if (!c || !isNum(mp) || !isNum(paFt) || paFt < 0) return null;
        const a = pointA(c, mp);
        if (!a) return null;
        const u = chartU(chart, paFt);
        const cHp = c.sl[0] * mp + c.sl[1];
        if (a.u <= 0) return u <= 1e-9 ? cHp : null;
        if (u > a.u + 1e-9) return null;
        return cHp + (a.hp - cHp) * (u / a.u);
    }

    /** Full throttle at a pressure altitude: { mp, hpStd }, or null above the chart's lines. */
    function fullThrottle(chart, rpm, paFt) {
        const c = chart.rpms[rpm];
        if (!c || !isNum(paFt) || paFt < 0) return null;
        const u = chartU(chart, paFt);
        const pts = ftPoints(c);
        for (let i = 0; i < pts.length - 1; i++) {
            const [m1, u1, h1] = pts[i];
            const [m2, u2, h2] = pts[i + 1];
            if (u >= u1 - 1e-12 && u <= u2 + 1e-12) {
                const f = u2 === u1 ? 0 : (u - u1) / (u2 - u1);
                return { mp: m1 + (m2 - m1) * f, hpStd: h1 + (h2 - h1) * f };
            }
        }
        return null;
    }

    /** Parse a typed number: '' / null -> null, junk -> NaN. */
    function parseNumber(v) {
        if (v === null || v === undefined) return null;
        if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
        let s = String(v).trim();
        if (s === '') return null;
        // A comma only as a thousands separator ("5,500"). "3,5" (a decimal comma) is refused
        // rather than read as 35.
        if (s.includes(',')) {
            if (!/^[-+]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) return NaN;
            s = s.replace(/,/g, '');
        }
        if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return NaN;
        return Number(s);
    }

    function checkRange(v, min, max, what) {
        const n = parseNumber(v);
        if (n === null) return { ok: false, error: `Enter ${what}` };
        if (Number.isNaN(n)) return { ok: false, error: `${what} is not a number` };
        if (n < min || n > max) return { ok: false, error: `${what} must be ${min} to ${max}` };
        return { ok: true, value: n };
    }

    const checkPa = (v) => checkRange(v, PA_MIN_FT, PA_MAX_FT, 'Pressure altitude');
    const checkOat = (v) => checkRange(v, OAT_MIN_F, OAT_MAX_F, 'OAT');

    /**
     * The MP to set for a % power. Result:
     *   { ok: true, mp, extrapolated }          extrapolated: uses the sea-level line below 17 in.
     *   { ok: false, reason: 'full-throttle', maxPct, fullThrottleMp }
     *   { ok: false, reason: 'below-chart' }    needs less MP than the chart's lowest line (12 in.)
     *   { ok: false, reason: 'off-chart' }      altitude above the chart's full-throttle lines
     *   { ok: false, reason: 'bad-input' }
     */
    function mpForPower(chart, { pct, rpm, paFt, oatF } = {}) {
        if (!isNum(pct) || pct <= 0 || pct > 100 || !chart.rpms[rpm]
                || !isNum(paFt) || paFt < PA_MIN_FT || paFt > PA_MAX_FT
                || !isNum(oatF) || oatF < OAT_MIN_F || oatF > OAT_MAX_F) {
            return { ok: false, reason: 'bad-input' };
        }
        const factor = tempFactor(paFt, oatF);
        const target = (pct / 100) * chart.ratedHp / factor;   // standard-temperature HP needed
        const ft = fullThrottle(chart, rpm, paFt);
        if (!ft) return { ok: false, reason: 'off-chart' };
        if (target > ft.hpStd + 1e-9) {
            return { ok: false, reason: 'full-throttle', fullThrottleMp: ft.mp,
                maxPct: (ft.hpStd * factor / chart.ratedHp) * 100 };
        }
        const c = chart.rpms[rpm];
        const lowMp = c.ft[c.ft.length - 1][0];
        const lowHp = hpStandard(chart, rpm, lowMp, paFt);
        if (lowHp === null || target < lowHp - 1e-9) return { ok: false, reason: 'below-chart' };
        let lo = lowMp, hi = ft.mp;
        for (let i = 0; i < 60; i++) {
            const mid = (lo + hi) / 2;
            const h = hpStandard(chart, rpm, mid, paFt);
            if (h === null || h > target) hi = mid; else lo = mid;
        }
        const mp = (lo + hi) / 2;
        return { ok: true, mp, extrapolated: mp < chart.slMinReadMp };
    }

    /**
     * The whole page: rows of % power, a cell per RPM.
     * { ok, error?, stdTempF?, isaDevF?, rows: [{ pct, cells: [mpForPower result + rpm] }] }
     */
    function table(chart, { pa, oat, rpms = [2200, 2400, 2600], pcts = [75, 70, 65, 60, 55, 50] } = {}) {
        const p = checkPa(pa);
        const t = checkOat(oat);
        if (!p.ok || !t.ok) return { ok: false, error: !p.ok ? p.error : t.error, rows: [] };
        const ts = stdTempF(p.value);
        return {
            ok: true,
            paFt: p.value,
            oatF: t.value,
            stdTempF: ts,
            isaDevF: t.value - ts,
            rows: pcts.map(pct => ({
                pct,
                cells: rpms.map(rpm => ({ rpm, ...mpForPower(chart, { pct, rpm, paFt: p.value, oatF: t.value }) })),
            })),
        };
    }

    return {
        O360_A1A, PA_MIN_FT, PA_MAX_FT, OAT_MIN_F, OAT_MAX_F,
        chartU, stdTempF, tempFactor, hpStandard, fullThrottle, mpForPower, table,
        parseNumber, checkPa, checkOat,
    };
})();

if (typeof window !== 'undefined') window.PowerChart = PowerChart;
