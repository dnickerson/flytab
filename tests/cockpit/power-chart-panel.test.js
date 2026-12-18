/**
 * Power by MP / RPM page (web/cockpit/power-chart-panel.js): altimeter + altitude + OAT entry,
 * pressure altitude, steppers, the table, full-throttle and ~ cells, persistence, no NaN on
 * screen. The MP math is covered by tests/shared/power-chart.test.js and the pressure-altitude
 * formula by tests/shared/airspeed-limits.test.js.
 * Design: docs/superpowers/specs/2026-12-17-power-mp-chart-design.md.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
globalThis.wireTap = (el, fn) => el && el.addEventListener('click', fn);
globalThis.AirspeedLimits = new Function(read('web/shared/airspeed-limits.js') + '\nreturn AirspeedLimits;')();
globalThis.PowerChart = new Function(read('web/shared/power-chart.js') + '\nreturn PowerChart;')();
const PowerChartPanel = new Function(read('web/cockpit/power-chart-panel.js') + '\nreturn PowerChartPanel;')();
const PC = PowerChart;
const AL = AirspeedLimits;

let panel;
const $ = (sel) => panel._el.querySelector(sel);
const input = (field) => $(`[data-field="${field}"] input`);
const type = (field, value) => {
    const el = input(field);
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
};
const enter = (altimeter, alt, oat) => { type('altimeter', altimeter); type('alt', alt); type('oat', oat); };
const tap = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const step = (field, delta) => tap($(`[data-field="${field}"] [data-step="${delta}"]`));
const rows = () => [...panel._el.querySelectorAll('tbody tr')];
const cellTexts = () => rows().map(r => [...r.querySelectorAll('td')].map(td => td.textContent.trim()));
const error = () => $('[data-out="error"]').textContent;
const open = () => {
    if (panel) panel.destroy();
    document.body.innerHTML = '';
    panel = new PowerChartPanel(document.body);
    panel.show();
};

beforeEach(() => { localStorage.clear(); panel = null; open(); });
afterEach(() => { panel?.destroy(); panel = null; });

describe('PowerChartPanel', () => {
    it('is hidden until show(); ✕ closes it', () => {
        const p2 = new PowerChartPanel(document.body);
        expect(p2.visible).toBe(false);
        p2.show();
        expect(p2.visible).toBe(true);
        tap(p2._el.querySelector('.pc-close'));
        expect(p2.visible).toBe(false);
        p2.destroy();
    });

    it('has altimeter, altitude and OAT fields, in that order', () => {
        expect([...panel._el.querySelectorAll('[data-field]')].map(e => e.dataset.field))
            .toEqual(['altimeter', 'alt', 'oat']);
    });

    it('empty inputs: a plain message, no table numbers', () => {
        expect(error()).toBe('Enter the altimeter setting');
        expect(rows()).toHaveLength(0);
        expect($('[data-out="table"]').hidden).toBe(true);
        expect($('[data-out="unit-note"]').hidden).toBe(true);
        type('altimeter', '30.12');
        expect(error()).toBe('Enter the altitude');
        type('alt', '6500');
        expect(error()).toBe('Enter OAT');
    });

    it('at 29.92 the pressure altitude is the indicated altitude', () => {
        enter('29.92', '4000', '50');
        expect($('[data-out="std"]').textContent)
            .toBe('Pressure altitude 4,000 ft · standard temperature 45°F · ISA +5°F');
        expect($('[data-out="unit-note"]').hidden).toBe(false);
        const want = PC.mpForPower(PC.O360_A1A, { pct: 65, rpm: 2400, paFt: 4000, oatF: 50 });
        expect(cellTexts()[2][2]).toBe((Math.round(want.mp * 10) / 10).toFixed(1));
    });

    it('another setting: the table is worked out at the pressure altitude, not the indicated one', () => {
        enter('30.42', '6500', '50');
        const pa = AL.pressureAltitudeFt(6500, 30.42);
        expect(pa).toBeGreaterThan(5900);
        expect(pa).toBeLessThan(6100);                  // about 1,000 ft per inch
        expect($('[data-out="std"]').textContent).toMatch(new RegExp(`^Pressure altitude ${
            (Math.round(pa / 10) * 10).toLocaleString('en-US')} ft`));
        const t = cellTexts();
        PC.table(PC.O360_A1A, { pa, oat: 50 }).rows.forEach((row, i) => row.cells.forEach((c, j) => {
            if (c.ok) expect(t[i][j + 1]).toBe(`${c.extrapolated ? '~' : ''}${(Math.round(c.mp * 10) / 10).toFixed(1)}`);
        }));
        // ... and differs from what the indicated altitude would give
        const atInd = PC.mpForPower(PC.O360_A1A, { pct: 55, rpm: 2400, paFt: 6500, oatF: 50 }).mp;
        expect(t[4][2]).not.toBe((Math.round(atInd * 10) / 10).toFixed(1));
    });

    it('a pressure altitude below sea level is refused with the reason, not clamped', () => {
        enter('30.50', '0', '59');
        expect(error()).toMatch(/^Pressure altitude −5\d0 ft is below sea level/);
        expect(rows()).toHaveLength(0);
    });

    it('a power above full throttle shows FULL THR and the most available, rounded down', () => {
        enter('29.92', '9000', '27');
        const r = PC.mpForPower(PC.O360_A1A, { pct: 75, rpm: 2200, paFt: 9000, oatF: 27 });
        expect(r.reason).toBe('full-throttle');
        expect(cellTexts()[0][1]).toBe(`FULL THRmax ${Math.floor(r.maxPct)}%`);
    });

    it('a cell below 17 in. carries ~ and shows the extension note; none, no note', () => {
        enter('29.92', '3000', '48');
        expect($('[data-out="extrap-note"]').hidden).toBe(true);
        expect(panel._el.querySelector('.pc-mp--extrap')).toBeNull();
        enter('29.92', '12000', '16');
        const ex = [...panel._el.querySelectorAll('.pc-mp--extrap')];
        expect(ex.length).toBeGreaterThan(0);
        for (const td of ex) {
            expect(td.textContent).toMatch(/^~\d\d\.\d$/);
            expect(Number(td.textContent.slice(1))).toBeLessThan(17);
        }
        expect($('[data-out="extrap-note"]').hidden).toBe(false);
    });

    it('junk or out-of-range input never puts NaN on screen', () => {
        for (const [a, h, o] of [['abc', '5000', '50'], ['32.5', '5000', '50'], ['27', '5000', '50'],
            ['29.92', 'x', '50'], ['29.92', '25000', '50'], ['29.92', '5000', '200'], ['29,92', '5000', '50'],
            ['29.92', '5000', '']]) {
            enter(a, h, o);
            expect(rows()).toHaveLength(0);
            expect(error()).not.toBe('');
            expect(panel._el.textContent).not.toMatch(/NaN|undefined|Infinity/);
        }
    });

    it('steppers: altimeter .01 from 29.92, altitude 500 from 0, OAT 5 from standard temperature', () => {
        step('altimeter', 0.01);
        expect(input('altimeter').value).toBe('29.93');
        step('altimeter', -0.01); step('altimeter', -0.01);
        expect(input('altimeter').value).toBe('29.91');
        step('alt', 500);
        expect(input('alt').value).toBe('500');
        type('alt', '6000'); type('altimeter', '29.92');
        step('oat', 5);
        expect(input('oat').value).toBe(String(Math.round(PC.stdTempF(6000)) + 5));
        type('altimeter', '31.50');
        step('altimeter', 0.01);
        expect(input('altimeter').value).toBe('31.50');   // clamped
    });

    it('keeps the last entries across a reopen', () => {
        enter('30.01', '7500', '41');
        open();
        expect(input('altimeter').value).toBe('30.01');
        expect(input('alt').value).toBe('7500');
        expect(input('oat').value).toBe('41');
        expect(rows()).toHaveLength(6);
    });

    it('corrupt stored entries: opens with empty fields, no exception', () => {
        for (const bad of ['{not json', '[1,2]', '{"altimeter":30,"alt":null}', 'null']) {
            localStorage.setItem(PowerChartPanel.STORAGE_KEY, bad);
            expect(() => open()).not.toThrow();
            for (const f of ['altimeter', 'alt', 'oat']) expect(input(f).value).toBe('');
        }
    });

    it('typed text is never parsed as HTML', () => {
        type('altimeter', '<img src=x onerror=alert(1)>');
        expect(panel._el.querySelector('img')).toBeNull();
    });
});
