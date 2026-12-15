/**
 * PR #221 review fixes (2026-12-10):
 *  1. a recording gap (> GAP_MS between rows) breaks the line instead of being drawn across;
 *  2. rows dropped for being out of time order are counted and shown to the pilot;
 *  3. own min-max decimation: a blank cell never hides a bucket's real min/max (Chart.js 4.4.1's
 *     min-max compares null < min, i.e. as 0);
 *  4. Chart.js runs no event handling of its own (FlyTab's pointer handlers do all input);
 *  5. traffic logs (*_traffic.csv) are not listed;
 *  6. the picker's Done button is a 56 px tap target;
 *  8. a pinch with one finger on each of two charts zooms (fingers tracked across all charts);
 *  9. the page is started inside app._guard.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const F = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')());
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')());
globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
globalThis.FlightPlotsOverview = load('web/cockpit/flight-plots-overview.js', 'FlightPlotsOverview');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');

const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);
const at = (s) => T0 + s * 1000;

describe('linePoints (gaps and decimation)', () => {
    it('a step over GAP_MS puts a null point between the two samples; 4 s does not', () => {
        expect(F.GAP_MS).toBe(5000);
        const times = [at(0), at(2), at(6), at(13), at(15)];
        const col = Float64Array.from([1, 2, 3, 4, 5]);
        const pts = F.linePoints(times, col, at(0), at(15), 10000);
        expect(pts.map((p) => p.y)).toEqual([1, 2, 3, null, 4, 5]);
        const gap = pts[3].x;
        expect(gap).toBeGreaterThan(at(6));
        expect(gap).toBeLessThan(at(13));
    });

    it('a blank cell is a null point; a run of blanks gives one null', () => {
        const times = [0, 2, 4, 6, 8, 10].map(at);
        const col = Float64Array.from([1, NaN, NaN, NaN, 5, 6]);
        expect(F.linePoints(times, col, at(0), at(10), 10000).map((p) => p.y)).toEqual([1, null, 5, 6]);
    });

    it('with enough buckets the points are the samples themselves', () => {
        const times = [0, 2, 4, 6].map(at);
        const col = Float64Array.from([10, 20, 15, 30]);
        expect(F.linePoints(times, col, at(0), at(6), 10000)).toEqual(
            times.map((x, i) => ({ x, y: col[i] })));
    });

    it('only the visible range plus one sample each side', () => {
        const times = [0, 2, 4, 6, 8, 10, 12].map(at);
        const col = Float64Array.from([0, 1, 2, 3, 4, 5, 6]);
        expect(F.linePoints(times, col, at(5), at(7), 10000).map((p) => p.y)).toEqual([2, 3, 4]);
    });

    it('decimates to at most 4 points per bucket, keeping each bucket min and max', () => {
        const n = 2000;
        const times = Array.from({ length: n }, (_, i) => at(i * 2));
        const col = Float64Array.from({ length: n }, (_, i) => 300 + 50 * Math.sin(i / 7) + (i === 777 ? 400 : 0) - (i === 1333 ? 250 : 0));
        const pts = F.linePoints(times, col, times[0], times[n - 1], 50);
        expect(pts.length).toBeLessThanOrEqual(50 * 4 + 2);
        const ys = pts.map((p) => p.y);
        expect(Math.max(...ys)).toBe(Math.max(...col));
        expect(Math.min(...ys)).toBe(Math.min(...col));
        for (let i = 1; i < pts.length; i++) expect(pts[i].x).toBeGreaterThan(pts[i - 1].x);
    });

    it('a blank cell inside a bucket does not replace the bucket minimum (Chart.js treats null as 0)', () => {
        const n = 100;
        const times = Array.from({ length: n }, (_, i) => at(i * 2));
        const col = Float64Array.from({ length: n }, (_, i) => (i === 50 ? NaN : i === 60 ? 12 : 20));
        const pts = F.linePoints(times, col, times[0], times[n - 1], 2);   // 50 samples per bucket
        const ys = pts.map((p) => p.y);
        expect(ys).toContain(12);
        expect(ys).toContain(null);
        expect(ys.filter((y) => y !== null).every((y) => y >= 12)).toBe(true);
    });

    it('empty times give no points', () => {
        expect(F.linePoints([], new Float64Array(0), 0, 1, 10)).toEqual([]);
    });
});

describe('parseCsv dropped rows', () => {
    const csv = (rows) => ['Zulu_Time,date,RPM', ...rows].join('\n');
    it('counts rows out of time order', () => {
        const d = F.parseCsv(csv(['15:00:00,2026-12-07,1', '15:00:02,2026-12-07,2', '14:55:00,2026-12-07,3',
            '14:55:02,2026-12-07,4', '15:00:04,2026-12-07,5']));
        expect(d.times).toEqual([at(0), at(2), at(4)]);
        expect(d.dropped).toBe(2);
    });
    it('is 0 for a clean file', () => {
        expect(F.parseCsv(csv(['15:00:00,2026-12-07,1', '15:00:02,2026-12-07,2'])).dropped).toBe(0);
    });
});

// ---- page ----

class StubChart {
    constructor(canvas, cfg) { this.canvas = canvas; this.config = cfg; this.options = cfg.options; this.data = cfg.data; StubChart.instances.push(this); }
    update() {}
    destroy() {}
}
const ok = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => body });
let files, list, fp;
const page = () => document.querySelector('.fp-page');
const q = (sel) => [...page().querySelectorAll(sel)];
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
    document.body.textContent = '';
    localStorage.clear();
    StubChart.instances = [];
    globalThis.Chart = StubChart;
    window.app = undefined;
    const body = ['Zulu_Time,date,RPM,CHT 1,EGT 1', '15:00:00,2026-12-07,2400,350,1400', '15:00:02,2026-12-07,2410,351,1410',
        '14:00:00,2026-12-07,1,1,1', '15:00:04,2026-12-07,2420,352,1420'].join('\n');
    files = { 'a.csv': body };
    list = [{ name: '20261207_KLKR-KLKR.csv', size_bytes: 100, modified_ms: T0 }, { name: '20260424_1319Z_traffic.csv', size_bytes: 100, modified_ms: T0 }];
    globalThis.fetch = vi.fn(async (url) => {
        if (url.endsWith('/flights/list')) return ok(list);
        const name = decodeURIComponent(url.split('/flights/')[1]);
        return name in files ? ok(files[name]) : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    });
    fp = new FlightPlots();
});

describe('Flight Data page fixes', () => {
    it('traffic logs are not listed', async () => {
        await fp.show(); await flush();
        expect(q('.fp-row').map((e) => e.dataset.name)).toEqual(['20261207_KLKR-KLKR.csv']);
    });

    it('Chart.js handles no events itself and its decimation is off', async () => {
        await fp.open('a.csv');
        const o = StubChart.instances[0].options;
        expect(o.events).toEqual([]);
        expect(o.plugins.decimation?.enabled).not.toBe(true);
    });

    it('datasets get gap-aware points, refreshed before every Chart.js update', async () => {
        localStorage.flytab_plot_smoothing = 'raw';   // the raw column (the 30 s average needs 8 rows here)
        await fp.open('a.csv');
        const c = StubChart.instances[0];
        const plugin = c.config.plugins.find((p) => p.id === 'fpLines');
        expect(plugin && typeof plugin.beforeUpdate).toBe('function');
        const fake = { width: 10000, options: { scales: { x: { min: fp._range.min, max: fp._range.max } } }, data: c.config.data };
        plugin.beforeUpdate(fake);
        expect(c.config.data.datasets[0].data.map((p) => p.y)).toEqual([350, 351, 352]);
    });

    it('the line under the title says how many rows were left out (Task 9: moved out of the readout)', async () => {
        await fp.open('a.csv');
        expect(q('.fp-note')[0].textContent).toMatch(/1 row out of time order not shown/);
        fp._reset();
        expect(q('.fp-note')[0].textContent).toMatch(/1 row out of time order not shown/);
    });

    it('a pinch with one finger on each of two charts zooms in', async () => {
        const rows = ['Zulu_Time,date,RPM,CHT 1,EGT 1'];
        for (let i = 0; i < 300; i++) rows.push(new Date(at(i * 2)).toISOString().slice(11, 19) + ',2026-12-07,2400,350,1400');
        files['long.csv'] = rows.join('\n');   // 10 min: room to zoom in above the 30 s minimum
        await fp.open('long.csv');
        const before = fp._range.max - fp._range.min;
        fp._charts.forEach((c) => {
            c.scales = { x: { getValueForPixel: (px) => fp._bounds.min + px * 10 } };
            c.chartArea = { left: 0, right: 1000, top: 0, bottom: 100 };
        });
        const [c1, c2] = q('canvas.fp-canvas');
        const ptr = (el, type, x, id) => {
            const e = new Event(type, { bubbles: true });
            Object.assign(e, { pointerId: id, clientX: x, clientY: 50 });
            el.dispatchEvent(e);
        };
        ptr(c1, 'pointerdown', 300, 1);
        ptr(c2, 'pointerdown', 400, 2);
        ptr(c1, 'pointermove', 200, 1);
        ptr(c2, 'pointermove', 500, 2);    // fingers 100 px -> 300 px apart: zoom in
        ptr(c1, 'pointerup', 200, 1);
        ptr(c2, 'pointerup', 500, 2);
        expect(fp._range.max - fp._range.min).toBeLessThan(before);
    });

    it('fingers stacked one above the other (a few px apart sideways) do not jump the zoom (PR #221 review)', async () => {
        const rows = ['Zulu_Time,date,RPM,CHT 1,EGT 1'];
        for (let i = 0; i < 300; i++) rows.push(new Date(at(i * 2)).toISOString().slice(11, 19) + ',2026-12-07,2400,350,1400');
        files['long.csv'] = rows.join('\n');
        await fp.open('long.csv');
        const before = fp._range.max - fp._range.min;
        fp._charts.forEach((c) => {
            c.scales = { x: { getValueForPixel: (px) => fp._bounds.min + px * 10 } };
            c.chartArea = { left: 0, right: 1000, top: 0, bottom: 100 };
        });
        const [c1, c2] = q('canvas.fp-canvas');
        const ptr = (el, type, x, id) => {
            const e = new Event(type, { bubbles: true });
            Object.assign(e, { pointerId: id, clientX: x, clientY: 50 });
            el.dispatchEvent(e);
        };
        ptr(c1, 'pointerdown', 400, 1);
        ptr(c2, 'pointerdown', 401, 2);    // 1 px apart sideways
        ptr(c2, 'pointermove', 404, 2);    // 3 px of jitter: used to zoom 4x out at once
        const span = fp._range.max - fp._range.min;
        expect(span / before).toBeGreaterThan(0.9);
        expect(span / before).toBeLessThan(1.1);
        ptr(c1, 'pointerup', 400, 1);
        ptr(c2, 'pointerup', 404, 2);
    });
});

describe('CSS and app wiring', () => {
    const CSS = readFileSync('web/style.css', 'utf8');
    it('the picker Done button is a 56 px tap target in the type scale', () => {
        const m = /\.fp-picker-done\s*\{([^}]*)\}/.exec(CSS);
        expect(m).not.toBeNull();
        expect(m[1]).toMatch(/min-height:\s*var\(--touch-min, 56px\)/);
        expect(m[1]).toMatch(/font-size:\s*var\(--text-sm\)/);
    });
    it('the page is started inside app._guard', () => {
        const app = readFileSync('web/app.js', 'utf8');
        expect(app).toMatch(/this\._guard\('Flight Data', \(\) => \{\s*this\.flightPlots = new FlightPlots\(\);\s*\}\)/);
    });
});

// ---- tablet test 2026-12-10 (landscape 1385x866): compact layout, recording names only ----
describe('compact landscape layout (Dana 2026-12-10)', () => {
    it('lists only recordings (names starting with a date), not Engine ML logs', async () => {
        list = [{ name: 'engineml_d15b2aa1.csv' }, { name: '20261022_KLKR-KORL.csv' }, { name: '20260319_1429Z.csv' }, { name: 'a.csv' }];
        await fp.show(); await flush();
        expect(q('.fp-row').map((e) => e.dataset.name)).toEqual(['20261022_KLKR-KORL.csv', '20260319_1429Z.csv']);
    });

    it('a logbook file name without a date still opens', async () => {
        await fp.open('a.csv');
        expect(fp._charts.length).toBeGreaterThan(0);
    });

    it('‹ Flights, − | + | Whole flight, + Add chart and Edit charts sit in the title bar, shown only with a plot (+ Add chart in Edit charts mode)', async () => {
        await fp.show(); await flush();
        const head = page().querySelector('.logbook-header');
        for (const sel of ['.fp-flights', '.fp-zoom-in', '.fp-zoom-out', '.fp-whole', '.fp-add-chart', '.fp-edit-charts']) {
            expect(head.querySelector(sel), sel).not.toBeNull();
        }
        const tools = head.querySelector('.fp-tools');
        const flights = head.querySelector('.fp-flights');
        expect(tools.style.display).toBe('none');
        expect(flights.style.display).toBe('none');
        await fp.open('a.csv');
        expect(tools.style.display).toBe('');
        expect(flights.style.display).toBe('');
        expect(page().querySelector('.fp-toolbar')).toBeNull();
        expect(head.querySelector('.fp-add-chart').hidden).toBe(true);
        fp._setEditing(true);
        expect(head.querySelector('.fp-add-chart').hidden).toBe(false);
    });

    it('no Chart.js legend (the lane keys are the legend); every chip and line is solid', async () => {
        await fp.open('a.csv');
        expect(StubChart.instances[0].options.plugins.legend.display).toBe(false);
        fp._addReading(0, 'right', 'RPM');
        expect(q('.fp-block')[0].querySelector('.fp-chip')).toBeNull();   // chips only in Edit charts mode
        fp._setEditing(true);
        const right = q('.fp-block')[0].querySelector('.fp-axis-right .fp-chip');
        expect(right.textContent).toBe('RPM');
        expect(right.classList.contains('fp-chip-right')).toBe(false);
        expect(right.closest('.fp-axis-right')).not.toBeNull();   // the axis is told by the "Right:" group
        expect(StubChart.instances.at(-1).config.data.datasets.every((d) => d.borderDash.length === 0)).toBe(true);
    });

    it('time labels only under the bottom chart, also after adding and removing charts', async () => {
        await fp.open('a.csv');
        const shown = () => fp._charts.map((c) => c.options.scales.x.ticks.display);
        expect(shown()).toEqual([false, true]);
        fp._addChart();
        expect(shown()).toEqual([false, false, true]);
        fp._removeChart(2);
        expect(shown()).toEqual([false, true]);
        fp._addReading(0, 'left', 'RPM');   // rebuilds chart 0 alone
        expect(shown()).toEqual([false, true]);
    });

    it('CSS: no dashed right-axis chips', () => {
        expect(readFileSync('web/style.css', 'utf8')).not.toMatch(/\.fp-chip-right/);
    });
});

describe('close button (tablet 2026-12-10)', () => {
    it('✕ cancels the browser click, so it cannot also close the logbook underneath', () => {
        fp._makeVisible();
        const btn = page().querySelector('.fp-close');
        const t = (type, x) => {
            const e = new Event(type, { bubbles: true, cancelable: true });
            Object.assign(e, { touches: type === 'touchstart' ? [{ clientX: x, clientY: 5 }] : [], changedTouches: [{ clientX: x, clientY: 5 }] });
            btn.dispatchEvent(e);
            return e;
        };
        t('touchstart', 10);
        const end = t('touchend', 10);
        expect(end.defaultPrevented).toBe(true);
        expect(page().classList.contains('visible')).toBe(false);
    });
});

describe('fixed vertical scale (Dana 2026-12-13: zooming must not re-fit the y axis)', () => {
    it('extent: lowest and highest finite value of the named readings over the whole flight', () => {
        const columns = { a: Float64Array.from([5, NaN, -2, 9]), b: Float64Array.from([NaN, 12, 3, NaN]), c: Float64Array.from([NaN, NaN]) };
        expect(F.extent(columns, ['a'])).toEqual({ min: -2, max: 9 });
        expect(F.extent(columns, ['a', 'b'])).toEqual({ min: -2, max: 12 });
        expect(F.extent(columns, ['c'])).toBeNull();
        expect(F.extent(columns, [])).toBeNull();
        expect(F.extent(columns, ['missing'])).toBeNull();
    });

    it('both axes span the whole flight and stay put through zoom and pan', async () => {
        const rows = ['Zulu_Time,date,RPM,CHT 1,EGT 1'];
        // CHT climbs 300 -> 449 over 10 min; RPM swings 2000 -> 2598
        for (let i = 0; i < 300; i++) rows.push(new Date(at(i * 2)).toISOString().slice(11, 19) + `,2026-12-07,${2000 + 2 * i},${300 + i / 2},1400`);
        files['long.csv'] = rows.join('\n');
        await fp.open('long.csv');
        fp._addReading(0, 'right', 'RPM');
        const chart = () => fp._charts[0];
        const y = () => {
            const s = chart().options.scales;
            return [s.yLeft.suggestedMin, s.yLeft.suggestedMax, s.yRight.suggestedMin, s.yRight.suggestedMax];
        };
        const whole = [300, 449.5, 2000, 2598];
        expect(y()).toEqual(whole);
        fp._setRange({ min: at(0), max: at(60) });        // zoom to the first minute (CHT 300-315 only)
        expect(y()).toEqual(whole);
        fp._setRange({ min: at(500), max: at(560) });     // pan to the end
        expect(y()).toEqual(whole);
        fp._reset();
        expect(y()).toEqual(whole);
        expect(fp._charts[1].options.scales.yLeft.suggestedMin).toBe(1400);   // EGT chart: its own readings
    });
});
