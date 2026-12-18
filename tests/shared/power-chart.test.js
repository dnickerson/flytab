/**
 * Power by MP / RPM math (web/shared/power-chart.js).
 *
 * The procedure is tested on a SYNTHETIC chart with round numbers, so every expected value can
 * be worked by hand. The shipped Lycoming chart (curve 13358, read off the printed graph) is only
 * checked for properties: monotonic in the right directions, rated power at sea level, and
 * Lycoming's own worked example printed on the chart. No flight data is used here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const PC = new Function(readFileSync('web/shared/power-chart.js', 'utf8') + '\nreturn PowerChart;')();

const near = (got, want, tol = 1e-6) => expect(Math.abs(got - want)).toBeLessThanOrEqual(tol);

// Synthetic chart. Linear altitude axis (u = ft / 24,000). Sea-level line HP = 10*MP - 100.
// Full throttle: 200 HP at SL (MP 30), 150 HP at MP 20 (u 0.5 = 12,000 ft), 80 HP at MP 10 (u 1).
const SYN = {
    ratedHp: 100,
    slMinReadMp: 15,
    altGridU: Array.from({ length: 25 }, (_, i) => i / 24),
    rpms: {
        2000: { sl: [10, -100], ftSlHp: 200, ft: [[20, 0.5, 150], [10, 1.0, 80]] },
        // Same, but weak at altitude: full throttle at 18,000 ft (u 0.75) is 95 HP at MP 15.
        2100: { sl: [10, -100], ftSlHp: 200, ft: [[20, 0.5, 150], [10, 1.0, 40]] },
    },
};

describe('standard temperature and temperature factor', () => {
    it('ISA: 59 F at sea level, 3.566 F per 1,000 ft', () => {
        near(PC.stdTempF(0), 59);
        near(PC.stdTempF(10000), 23.34);
    });
    it('factor is 1 at standard temperature, below 1 when hotter, above 1 when colder', () => {
        near(PC.tempFactor(8000, PC.stdTempF(8000)), 1);
        expect(PC.tempFactor(0, 100)).toBeLessThan(1);
        expect(PC.tempFactor(0, 20)).toBeGreaterThan(1);
        near(PC.tempFactor(0, 100), Math.sqrt(519 / 560));
    });
});

describe('chartU', () => {
    it('is linear between 1,000 ft gridlines of the shipped chart', () => {
        const g = PC.O360_A1A.altGridU;
        near(PC.chartU(PC.O360_A1A, 500), (g[0] + g[1]) / 2);
        near(PC.chartU(PC.O360_A1A, 10000), g[10]);
    });
    it('clamps to the chart ends', () => {
        expect(PC.chartU(SYN, -500)).toBe(0);
        expect(PC.chartU(SYN, 30000)).toBe(1);
    });
});

describe('hpStandard (Lycoming steps 1-3) on the synthetic chart', () => {
    it('sea level is the sea-level line (C)', () => {
        near(PC.hpStandard(SYN, 2000, 25, 0), 150);
    });
    it('at the full-throttle altitude for the MP it is point A', () => {
        // MP 25 is halfway between the 30 in. (u 0) and 20 in. (u 0.5) points: A = (u 0.25, 175 HP)
        near(PC.hpStandard(SYN, 2000, 25, 6000), 175);
    });
    it('between, it is the straight line C-A in chart position', () => {
        near(PC.hpStandard(SYN, 2000, 25, 3000), 162.5);
    });
    it('is null above full throttle for that MP, off the MP lines, or for an RPM not drawn', () => {
        expect(PC.hpStandard(SYN, 2000, 25, 7000)).toBeNull();
        expect(PC.hpStandard(SYN, 2000, 31, 0)).toBeNull();
        expect(PC.hpStandard(SYN, 2000, 9, 0)).toBeNull();
        expect(PC.hpStandard(SYN, 2300, 25, 0)).toBeNull();
        expect(PC.hpStandard(SYN, 2000, 25, -1)).toBeNull();
    });
});

describe('fullThrottle', () => {
    it('interpolates the full-throttle MP and HP at an altitude', () => {
        const a = PC.fullThrottle(SYN, 2000, 12000);
        near(a.mp, 20); near(a.hpStd, 150);
        const b = PC.fullThrottle(SYN, 2000, 18000);
        near(b.mp, 15); near(b.hpStd, 115);
        const c = PC.fullThrottle(SYN, 2000, 0);
        near(c.mp, 30); near(c.hpStd, 200);
    });
});

describe('mpForPower on the synthetic chart', () => {
    it('sea level, standard day: inverts the sea-level line', () => {
        const r = PC.mpForPower(SYN, { pct: 75, rpm: 2000, paFt: 0, oatF: 59 });
        expect(r.ok).toBe(true);
        near(r.mp, 17.5, 1e-6);
        expect(r.extrapolated).toBe(false);
    });
    it('the MP found gives the target HP to 1e-6', () => {
        const r = PC.mpForPower(SYN, { pct: 60, rpm: 2000, paFt: 5000, oatF: PC.stdTempF(5000) });
        expect(r.ok).toBe(true);
        near(PC.hpStandard(SYN, 2000, r.mp, 5000), 60, 1e-6);
    });
    it('a hot day needs more MP than a standard day; a cold day less', () => {
        const std = PC.mpForPower(SYN, { pct: 75, rpm: 2000, paFt: 0, oatF: 59 }).mp;
        const hot = PC.mpForPower(SYN, { pct: 75, rpm: 2000, paFt: 0, oatF: 100 });
        const cold = PC.mpForPower(SYN, { pct: 75, rpm: 2000, paFt: 0, oatF: 20 });
        near(hot.mp, (75 / Math.sqrt(519 / 560) + 100) / 10, 1e-6);
        expect(hot.mp).toBeGreaterThan(std);
        expect(cold.mp).toBeLessThan(std);
    });
    it('more power than full throttle gives: full-throttle with the most available', () => {
        const r = PC.mpForPower(SYN, { pct: 100, rpm: 2100, paFt: 18000, oatF: PC.stdTempF(18000) });
        expect(r.ok).toBe(false);
        expect(r.reason).toBe('full-throttle');
        near(r.maxPct, 95, 1e-6);
        near(r.fullThrottleMp, 15, 1e-6);
    });
    it('full-throttle max % follows temperature: a hot day has less', () => {
        const r = PC.mpForPower(SYN, { pct: 100, rpm: 2100, paFt: 18000, oatF: PC.stdTempF(18000) + 40 });
        expect(r.reason).toBe('full-throttle');
        near(r.maxPct, 95 * PC.tempFactor(18000, PC.stdTempF(18000) + 40), 1e-6);
    });
    it('less power than the lowest MP line gives: below-chart, never an extrapolated MP', () => {
        const r = PC.mpForPower(SYN, { pct: 30, rpm: 2000, paFt: 12000, oatF: PC.stdTempF(12000) });
        expect(r).toEqual({ ok: false, reason: 'below-chart' });
    });
    it('flags a result that uses the sea-level line below its read range', () => {
        const r = PC.mpForPower(SYN, { pct: 50, rpm: 2000, paFt: 12000, oatF: PC.stdTempF(12000) });
        expect(r.ok).toBe(true);
        expect(r.mp).toBeLessThan(15);
        expect(r.extrapolated).toBe(true);
    });
    it.each([
        [{ pct: NaN, rpm: 2000, paFt: 0, oatF: 59 }],
        [{ pct: 0, rpm: 2000, paFt: 0, oatF: 59 }],
        [{ pct: 101, rpm: 2000, paFt: 0, oatF: 59 }],
        [{ pct: 75, rpm: 2500, paFt: 0, oatF: 59 }],
        [{ pct: 75, rpm: 2000, paFt: -1, oatF: 59 }],
        [{ pct: 75, rpm: 2000, paFt: 20001, oatF: 59 }],
        [{ pct: 75, rpm: 2000, paFt: 0, oatF: 131 }],
        [{ pct: 75, rpm: 2000, paFt: '0', oatF: 59 }],
        [{}],
    ])('bad input %j -> bad-input', (args) => {
        expect(PC.mpForPower(SYN, args)).toEqual({ ok: false, reason: 'bad-input' });
    });
});

describe('input checks', () => {
    it('pressure altitude', () => {
        expect(PC.checkPa('')).toEqual({ ok: false, error: 'Enter Pressure altitude' });
        expect(PC.checkPa('abc').ok).toBe(false);
        expect(PC.checkPa('5,500')).toEqual({ ok: true, value: 5500 });
        expect(PC.checkPa('12,500.5')).toEqual({ ok: true, value: 12500.5 });
        expect(PC.checkPa('5,5').ok).toBe(false);          // decimal comma: refused, not 55
        expect(PC.checkPa('55,00').ok).toBe(false);
        expect(PC.checkPa('25000').ok).toBe(false);
        expect(PC.checkPa('-100').ok).toBe(false);
        expect(PC.checkPa(null).ok).toBe(false);
    });
    it('OAT', () => {
        expect(PC.checkOat('-10')).toEqual({ ok: true, value: -10 });
        expect(PC.checkOat('131').ok).toBe(false);
        expect(PC.checkOat('1e3').ok).toBe(false);
        expect(PC.checkOat('-3,5').ok).toBe(false);         // not -35
    });
});

describe('table', () => {
    it('six % rows x three RPM cells for valid input', () => {
        const t = PC.table(PC.O360_A1A, { pa: '6000', oat: '50' });
        expect(t.ok).toBe(true);
        expect(t.rows.map(r => r.pct)).toEqual([75, 70, 65, 60, 55, 50]);
        for (const r of t.rows) expect(r.cells.map(c => c.rpm)).toEqual([2200, 2400, 2600]);
        near(t.isaDevF, 50 - PC.stdTempF(6000));
    });
    it('invalid input: no rows and the reason', () => {
        const t = PC.table(PC.O360_A1A, { pa: '', oat: '50' });
        expect(t).toEqual({ ok: false, error: 'Enter Pressure altitude', rows: [] });
    });
});

describe('shipped chart (Lycoming curve 13358) properties', () => {
    const C = PC.O360_A1A;
    const RPMS = [2000, 2200, 2400, 2600, 2700];

    it('each RPM: full throttle and hpStandard agree exactly at sea level; MP lines descend', () => {
        for (const rpm of RPMS) {
            const c = C.rpms[rpm];
            const ft = PC.fullThrottle(C, rpm, 0);
            near(PC.hpStandard(C, rpm, ft.mp, 0), ft.hpStd, 1e-9);
            near(ft.hpStd, c.ftSlHp, 1e-9);
            const mps = [ft.mp, ...c.ft.map(p => p[0])];
            const us = [0, ...c.ft.map(p => p[1])];
            for (let i = 1; i < mps.length; i++) {
                expect(mps[i]).toBeLessThan(mps[i - 1]);
                expect(us[i]).toBeGreaterThan(us[i - 1]);
            }
        }
    });

    it('a hot day needs more MP than a cold day, at altitude too', () => {
        for (const pa of [0, 4000, 8000]) {
            const isa = PC.stdTempF(pa);
            const mp = (oat) => PC.mpForPower(C, { pct: 60, rpm: 2400, paFt: pa, oatF: oat }).mp;
            expect(mp(isa - 30)).toBeLessThan(mp(isa));
            expect(mp(isa + 30)).toBeGreaterThan(mp(isa));
        }
    });

    it('rated: about 180 HP at 2700 RPM full throttle at sea level', () => {
        near(PC.fullThrottle(C, 2700, 0).hpStd, 180, 1);
    });

    it("Lycoming's printed example: 2000 RPM, 23.7 in. (C about 102 HP, D at 2,600 ft about 109 HP)", () => {
        near(PC.hpStandard(C, 2000, 23.7, 0), 102.5, 1.5);
        near(PC.hpStandard(C, 2000, 23.7, 2600), 109, 1.5);
    });

    it('MP rises with % power, falls with RPM, and falls with altitude on a standard day', () => {
        for (const pa of [0, 3000, 6000, 9000]) {
            const isa = PC.stdTempF(pa);
            for (const rpm of [2200, 2400, 2600]) {
                let prev = -Infinity;
                for (const pct of [50, 55, 60, 65, 70, 75]) {
                    const r = PC.mpForPower(C, { pct, rpm, paFt: pa, oatF: isa });
                    if (!r.ok) continue;
                    expect(r.mp).toBeGreaterThan(prev);
                    prev = r.mp;
                }
            }
            for (const pct of [55, 65]) {
                const a = PC.mpForPower(C, { pct, rpm: 2200, paFt: pa, oatF: isa });
                const b = PC.mpForPower(C, { pct, rpm: 2400, paFt: pa, oatF: isa });
                const d = PC.mpForPower(C, { pct, rpm: 2600, paFt: pa, oatF: isa });
                if (a.ok && b.ok) expect(a.mp).toBeGreaterThan(b.mp);
                if (b.ok && d.ok) expect(b.mp).toBeGreaterThan(d.mp);
                expect(b.ok && d.ok).toBe(true);
            }
        }
        for (const rpm of [2200, 2400, 2600]) {
            let prev = Infinity;
            for (const pa of [0, 2000, 4000, 6000]) {
                const r = PC.mpForPower(C, { pct: 55, rpm, paFt: pa, oatF: PC.stdTempF(pa) });
                expect(r.ok).toBe(true);
                expect(r.mp).toBeLessThan(prev);
                prev = r.mp;
            }
        }
    });

    it('never returns an MP above full throttle at that altitude', () => {
        for (let pa = 0; pa <= 20000; pa += 1000) {
            for (const rpm of [2200, 2400, 2600]) {
                const ft = PC.fullThrottle(C, rpm, pa);
                for (const pct of [50, 55, 60, 65, 70, 75]) {
                    const r = PC.mpForPower(C, { pct, rpm, paFt: pa, oatF: PC.stdTempF(pa) + 30 });
                    if (r.ok) expect(r.mp).toBeLessThanOrEqual(ft.mp + 1e-9);
                    else expect(['full-throttle', 'below-chart']).toContain(r.reason);
                }
            }
        }
    });
});
