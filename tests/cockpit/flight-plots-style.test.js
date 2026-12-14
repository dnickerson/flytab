/**
 * Flight Data page styling against the spec's visual system ("The look", Dana approved the
 * mockups 2026-12-13). Ruling R2: inside the Flight Data block the spec's ground-tool rules
 * override CLAUDE.md's cockpit type and touch rules (ground tool, Dana 2026-12-10):
 * - hex colours appear only in the .fp-page rule, as --fp-* custom properties;
 * - font-family is var(--font-ui) or Roboto; font-weight >= 500;
 * - colours are only var(--fp-...) or app text tokens;
 * - title-bar buttons are min-height var(--fp-touch), and --fp-touch is 48px;
 * - a CSS comment says the page departs from the cockpit rules on purpose.
 * Chart.js (cannot read CSS variables): every series colour >= 3:1 on white (WCAG non-text
 * contrast, the spec's validator bar).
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

const HEX = /#[0-9a-f]{3,8}\b/i;
const TOKEN = /^var\(--(fp-[a-z0-9-]+|text-(primary|secondary|label|muted)|accent)\)$/;
const KEYWORD = new Set(['inherit', 'transparent', 'currentColor', 'none']);
const COLOUR_PROPS = /^(color|background|background-color|border|border-(top|right|bottom|left)|border-color|outline|outline-color|box-shadow|fill|stroke|caret-color|accent-color)$/;

describe('Flight Data CSS', () => {
    it('the block exists', () => {
        expect(START).toBeGreaterThan(0);
        expect(rules(BLOCK).length).toBeGreaterThan(20);
    });

    it('the comment saying the page departs from the cockpit rules is present', () => {
        expect(BLOCK).toMatch(/\/\*[^*]*departs from the cockpit type and touch rules on purpose[^*]*ground tool[^*]*Dana 2026-12-10[^*]*\*\//i);
    });

    it('.fp-page declares every colour once, as --fp-* custom properties, and --fp-touch: 48px', () => {
        const d = rule('.fp-page');
        const want = { '--fp-bg': '#ffffff', '--fp-panel': '#f4f6f8', '--fp-ink': '#15181d', '--fp-ink-2': '#434b57',
            '--fp-muted': '#5f6875', '--fp-rule': '#dfe3e8', '--fp-grid': '#edf0f3', '--fp-amber': '#f2a600',
            '--fp-cyl-1': '#1b64be', '--fp-cyl-2': '#d4570f', '--fp-cyl-3': '#008a6e', '--fp-cyl-4': '#e05a9e',
            '--fp-slate': '#7c8796', '--fp-touch': '48px' };
        for (const [k, v] of Object.entries(want)) expect(d[k], k).toBe(v);
        for (const [k, v] of Object.entries(d)) if (HEX.test(v)) expect(k.startsWith('--fp-'), k).toBe(true);
        expect(rules(BLOCK).filter((r) => r.selector === '.fp-page')).toHaveLength(1);
    });

    it.each(rules(BLOCK).map((r) => [r.selector, r.decls]))('%s', (selector, d) => {
        if (d['font-family']) expect(d['font-family'] === 'var(--font-ui)' || d['font-family'] === 'inherit' || /^Roboto\b/.test(d['font-family']), `font-family ${d['font-family']}`).toBe(true);
        if (d['font-weight']) expect(Number(d['font-weight']), 'font-weight').toBeGreaterThanOrEqual(500);
        for (const [prop, v] of Object.entries(d)) {
            if (selector === '.fp-page' && prop.startsWith('--fp-')) continue;   // the one place hex is declared
            expect(HEX.test(v), `${prop}: ${v}`).toBe(false);
            expect(/rgba?\(|hsla?\(/.test(v), `${prop}: ${v}`).toBe(false);
            if (prop === 'color') expect(TOKEN.test(v) || KEYWORD.has(v), `color ${v}`).toBe(true);
            if (COLOUR_PROPS.test(prop)) {
                for (const m of v.matchAll(/var\([^)]*\)/g)) expect(TOKEN.test(m[0]), `${prop}: ${v}`).toBe(true);
            }
        }
    });

    it('the page font is Roboto, numbers in tabular figures', () => {
        expect(rule('.fp-page')['font-family']).toMatch(/^Roboto\b/);
        expect(rule('.fp-page')['font-variant-numeric']).toBe('tabular-nums');
        expect(rule('.fp-page button, .fp-page input')['font-family']).toBe('inherit');
    });

    it('title-bar buttons are min-height var(--fp-touch)', () => {
        for (const sel of ['.fp-page .fp-maint-btn', '.fp-page .fp-close', '.fp-page .fp-flights',
            '.fp-page .fp-add-chart, .fp-page .fp-edit-charts']) {
            expect(rule(sel)['min-height'], sel).toBe('var(--fp-touch)');
        }
    });

    it('segmented controls are 30-48 px tall (list CHT | EGT, plot − | + | Whole flight)', () => {
        const px = (v) => Number(/^(\d+)px$/.exec(v || '')?.[1]);
        for (const sel of ['.fp-seg', '.fp-page .fp-zoom-seg']) {
            const h = rule(sel)['height'] === 'var(--fp-touch)' ? 48 : px(rule(sel)['height']);
            expect(h, sel).toBeGreaterThanOrEqual(30);
            expect(h, sel).toBeLessThanOrEqual(48);
        }
    });

    it('the overview strip is 78 px on the panel colour; the route title is 24/700', () => {
        expect(rule('.fp-over')['height']).toBe('78px');
        expect(rule('.fp-over')['background']).toBe('var(--fp-panel)');
        expect(rule('.fp-over-canvas')['touch-action']).toBe('none');
    });

    it('title 24/700, table rows 52 px, trend about 44 % of the list', () => {
        expect(rule('.fp-page .fp-title')['font-size']).toBe('24px');
        expect(rule('.fp-page .fp-title')['font-weight']).toBe('700');
        expect(rule('.fp-row')['height']).toBe('52px');
        expect(rule('.fp-trend')['flex']).toBe('0 0 44%');
    });
});

// ---- Chart.js options ----

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const FlightPlotsData = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
const FlightPlotsList = globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
const FlightPlotsOverview = globalThis.FlightPlotsOverview = load('web/cockpit/flight-plots-overview.js', 'FlightPlotsOverview');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');

function contrastOnWhite(hex) {
    const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const L = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    return 1.05 / (L + 0.05);
}

describe('Flight Data chart colours and text', () => {
    it('every series colour is at least 3:1 on white (WCAG non-text contrast)', () => {
        const cols = new Set();
        for (const n of ['EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4']) cols.add(FlightPlotsData.color(n));
        for (let i = 0; i < 400; i++) for (const ax of ['yLeft', 'yRight']) for (const k of [0, 1, 2]) cols.add(FlightPlotsData.color('reading ' + i, ax, k));
        for (const c of cols) expect(contrastOnWhite(c), c).toBeGreaterThanOrEqual(3);
    });

    it("the trend chart's hex constants are the .fp-page custom properties", () => {
        const d = rule('.fp-page');
        expect(FlightPlotsList.INK).toBe(d['--fp-ink']);
        expect(FlightPlotsList.INK_2).toBe(d['--fp-ink-2']);
        expect(FlightPlotsList.MUTED).toBe(d['--fp-muted']);
        expect(FlightPlotsList.GRID).toBe(d['--fp-grid']);
        for (let i = 1; i <= 4; i++) expect(FlightPlotsData.color('CHT ' + i)).toBe(d['--fp-cyl-' + i]);
        expect(FlightPlotsData.color('MP', 'yRight', 0)).toBe(d['--fp-slate']);
        expect(FlightPlotsData.color('MP', 'yLeft', 0)).toBe(d['--fp-ink']);
    });

    it("the overview strip's hex constants are the .fp-page custom properties", () => {
        const d = rule('.fp-page');
        const O = FlightPlotsOverview.COLORS;
        expect(O).toEqual({ bg: d['--fp-bg'], panel: d['--fp-panel'], ink: d['--fp-ink'], ink2: d['--fp-ink-2'],
            muted: d['--fp-muted'], rule: d['--fp-rule'], grid: d['--fp-grid'], amber: d['--fp-amber'] });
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
