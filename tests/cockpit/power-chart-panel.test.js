/**
 * Power by MP / RPM page (web/cockpit/power-chart-panel.js): inputs, steppers, the table,
 * full-throttle cells, persistence, no NaN on screen. The math is covered by
 * tests/shared/power-chart.test.js. Design: docs/superpowers/specs/2026-12-17-power-mp-chart-design.md.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
globalThis.wireTap = (el, fn) => el && el.addEventListener('click', fn);
globalThis.PowerChart = new Function(read('web/shared/power-chart.js') + '\nreturn PowerChart;')();
const PowerChartPanel = new Function(read('web/cockpit/power-chart-panel.js') + '\nreturn PowerChartPanel;')();

let panel;
const $ = (sel) => panel._el.querySelector(sel);
const input = (field) => $(`[data-field="${field}"] input`);
const type = (field, value) => {
    const el = input(field);
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
};
const tap = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const step = (field, delta) => tap($(`[data-field="${field}"] [data-step="${delta}"]`));
const rows = () => [...panel._el.querySelectorAll('tbody tr')];
const cellTexts = () => rows().map(r => [...r.querySelectorAll('td')].map(td => td.textContent.trim()));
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

    it('empty inputs: a plain message, no table numbers', () => {
        expect($('[data-out="error"]').textContent).toBe('Enter Pressure altitude');
        expect(rows()).toHaveLength(0);
        expect($('[data-out="table"]').hidden).toBe(true);
    });

    it('valid inputs: six % rows x three RPM cells, MP to 0.1', () => {
        type('pa', '4000'); type('oat', '50');
        const t = cellTexts();
        expect(t.map(r => r[0])).toEqual(['75%', '70%', '65%', '60%', '55%', '50%']);
        for (const r of t) {
            expect(r).toHaveLength(4);
            for (const c of r.slice(1)) expect(c).toMatch(/^~?\d\d\.\d$|^FULL THR/);
        }
        const want = PowerChart.mpForPower(PowerChart.O360_A1A, { pct: 65, rpm: 2400, paFt: 4000, oatF: 50 });
        expect(t[2][2]).toBe((Math.round(want.mp * 10) / 10).toFixed(1));
        expect($('[data-out="std"]').textContent).toMatch(/Standard temperature 45°F · ISA \+5°F/);
    });

    it('a cell below 17 in. carries ~ and shows the extension note; none, no note', () => {
        type('pa', '3000'); type('oat', '48');
        expect($('[data-out="extrap-note"]').hidden).toBe(true);
        expect(panel._el.querySelector('.pc-mp--extrap')).toBeNull();
        type('pa', '12000'); type('oat', '16');
        const ex = [...panel._el.querySelectorAll('.pc-mp--extrap')];
        expect(ex.length).toBeGreaterThan(0);
        for (const td of ex) {
            expect(td.textContent).toMatch(/^~\d\d\.\d$/);
            expect(Number(td.textContent.slice(1))).toBeLessThan(17);
        }
        expect($('[data-out="extrap-note"]').hidden).toBe(false);
    });

    it('a power above full throttle shows FULL THR and the most available, rounded down', () => {
        type('pa', '9000'); type('oat', '27');
        const r = PowerChart.mpForPower(PowerChart.O360_A1A, { pct: 75, rpm: 2200, paFt: 9000, oatF: 27 });
        expect(r.reason).toBe('full-throttle');
        expect(cellTexts()[0][1]).toBe(`FULL THRmax ${Math.floor(r.maxPct)}%`);
    });

    it('out-of-range or junk input never puts NaN on screen', () => {
        for (const [pa, oat] of [['abc', '50'], ['25000', '50'], ['5000', '200'], ['-50', '50'], ['5000', '']]) {
            type('pa', pa); type('oat', oat);
            expect(rows()).toHaveLength(0);
            expect($('[data-out="error"]').textContent).not.toBe('');
            expect(panel._el.textContent).not.toMatch(/NaN|undefined/);
        }
    });

    it('steppers: PA by 500 from empty starts at 0; OAT by 5 from empty starts at standard temperature', () => {
        step('pa', 500);
        expect(input('pa').value).toBe('500');
        step('pa', -500); step('pa', -500);
        expect(input('pa').value).toBe('0');        // clamped at sea level
        type('pa', '6000');
        step('oat', 5);
        expect(input('oat').value).toBe(String(Math.round(PowerChart.stdTempF(6000)) + 5));
        step('oat', -5);
        expect(input('oat').value).toBe(String(Math.round(PowerChart.stdTempF(6000))));
    });

    it('keeps the last entries across a reopen', () => {
        type('pa', '7500'); type('oat', '41');
        open();
        expect(input('pa').value).toBe('7500');
        expect(input('oat').value).toBe('41');
        expect(rows()).toHaveLength(6);
    });

    it('corrupt stored entries: opens with empty fields, no exception', () => {
        for (const bad of ['{not json', '[1,2]', '{"pa":5,"oat":null}', 'null']) {
            localStorage.setItem(PowerChartPanel.STORAGE_KEY, bad);
            expect(() => open()).not.toThrow();
            expect(input('pa').value).toBe('');
            expect(input('oat').value).toBe('');
        }
    });

    it('typed text is never parsed as HTML', () => {
        type('pa', '<img src=x onerror=alert(1)>');
        expect(panel._el.querySelector('img')).toBeNull();
    });
});
