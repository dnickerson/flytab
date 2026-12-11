/**
 * Flight Data page styling against FlyTab's cockpit rules (CLAUDE.md design tokens, the
 * layers slide-out type scale of Dana 2026-11-06, sunlight readability):
 * - CSS: var(--text-sm) 16 px for everything read or tapped, var(--text-xs) 14 px for labels
 *   only, ✕/+ glyphs var(--text-xl); weight >= 700; text colours only from the >= 7:1 list;
 *   no hex; every tap target at least var(--touch-min, 56px).
 * - Chart.js (cannot read CSS variables): tick and legend text 14 px bold in --text-primary's
 *   hex, readout line in the accent hex, and every series colour >= 4.5:1 on white.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const CSS = readFileSync('web/style.css', 'utf8');
const START = CSS.indexOf('/* Flight Data plots */');
const BLOCK = CSS.slice(START, CSS.indexOf('/* ==========', START));

function rules(css) {
    const out = [];
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const decls = {};
        for (const d of m[2].split(';')) {
            const i = d.indexOf(':');
            if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim();
        }
        out.push({ selector: m[1].trim(), decls });
    }
    return out;
}
const rule = (sel) => rules(BLOCK).find((r) => r.selector === sel)?.decls || {};

const TEXT_COLOURS = new Set(['var(--text-primary)', 'var(--text-secondary)', 'var(--accent)', 'inherit']);
const FONT_SIZES = new Set(['var(--text-xs)', 'var(--text-sm)', 'var(--text-xl)', 'inherit']);

describe('Flight Data CSS', () => {
    it('the block exists', () => {
        expect(START).toBeGreaterThan(0);
        expect(rules(BLOCK).length).toBeGreaterThan(20);
    });

    it.each(rules(BLOCK).map((r) => [r.selector, r.decls]))('%s', (selector, d) => {
        if (d['font-size']) expect(FONT_SIZES.has(d['font-size']), `font-size ${d['font-size']}`).toBe(true);
        if (d['font-family']) expect(d['font-family'], 'font-family').toBe('var(--font-ui)');
        if (d['font-weight']) expect(Number(d['font-weight']), 'font-weight').toBeGreaterThanOrEqual(700);
        if (d.color) expect(TEXT_COLOURS.has(d.color), `color ${d.color}`).toBe(true);
        for (const [prop, v] of Object.entries(d)) expect(/#[0-9a-f]{3,6}\b/i.test(v), `${prop}: ${v}`).toBe(false);
    });

    it('labels 14 px, entries and values 16 px', () => {
        for (const sel of ['.fp-row-meta', '.fp-axis-label', '.fp-picker-group']) {
            expect(rule(sel)['font-size'], sel).toBe('var(--text-xs)');
        }
        expect(rule('.fp-tools .logbook-btn')['font-size']).toBe('var(--text-sm)');
        expect(rule('.fp-add-chart')['font-size']).toBe('var(--text-sm)');
        expect(rule('.fp-tools .fp-zoom-in, .fp-tools .fp-zoom-out')['font-size']).toBe('var(--text-xl)');
        for (const sel of ['.fp-row-name', '.fp-readout', '.fp-chip', '.fp-picker-row']) {
            expect(rule(sel)['font-size'], sel).toBe('var(--text-sm)');
        }
    });

    it('every tap target is at least --touch-min', () => {
        for (const sel of ['.fp-row', '.fp-chip', '.fp-add, .fp-remove-chart', '.fp-picker-row', '.fp-add-chart']) {
            expect(rule(sel)['min-height'], sel).toBe('var(--touch-min, 56px)');
        }
    });
});

// ---- Chart.js options ----

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const FlightPlotsData = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');

function contrastOnWhite(hex) {
    const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const L = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    return 1.05 / (L + 0.05);
}

describe('Flight Data chart colours and text', () => {
    it('every series colour is at least 4.5:1 on white', () => {
        const names = ['EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4'];
        for (let i = 0; i < 400; i++) names.push('reading ' + i);
        for (const n of new Set(names.map((n) => FlightPlotsData.color(n)))) {
            expect(contrastOnWhite(n), n).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('ticks are 14 px bold dark text, no legend; readout line is the accent', async () => {
        const configs = [];
        globalThis.Chart = class { constructor(c, cfg) { configs.push(cfg); this.options = cfg.options; } update() {} destroy() {} };
        const header = 'Zulu_Time,date,CHT 1,EGT 1';
        const body = [header, '15:00:00,2026-12-07,350,1400', '15:01:00,2026-12-07,355,1410'].join('\n');
        globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => body });
        document.body.textContent = '';
        const fp = new FlightPlots();
        await fp.open('a.csv');
        expect(configs.length).toBe(2);
        const o = configs[0].options;
        const TEXT = { size: 14, weight: 700 };
        for (const s of ['x', 'yLeft', 'yRight']) {
            expect(o.scales[s].ticks.font, s).toMatchObject(TEXT);
            expect(o.scales[s].ticks.color, s).toBe('#1a1a2e');
        }
        expect(o.plugins.legend.display).toBe(false);   // the chips are the legend (compact layout)
        expect(FlightPlots.READOUT_LINE_COLOR).toBe('#0066cc');
        expect(configs[0].data.datasets[0].borderWidth).toBeGreaterThanOrEqual(2);
    });
});
