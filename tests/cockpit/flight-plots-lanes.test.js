/**
 * Flight Data lanes (Task 10): legend keys as the readout, Edit charts mode, Actual | vs normal,
 * 30 s average | Raw, attention shading. Chart.js is stubbed; drawing plugins are called with a
 * recording context.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const FlightPlotsData = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const FlightNormal = globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
const FlightAttention = globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')());
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')());
globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
globalThis.FlightPlotsOverview = load('web/cockpit/flight-plots-overview.js', 'FlightPlotsOverview');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');

class StubChart {
    constructor(canvas, cfg) {
        this.canvas = canvas; this.config = cfg; this.options = cfg.options; this.data = cfg.data;
        StubChart.instances.push(this);
    }
    update() { this.updated = (this.updated || 0) + 1; }
    destroy() { this.destroyed = true; }
}
StubChart.instances = [];

const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);
const EVIL = '<img src=x onerror=1>';

/**
 * 10 min at 1 Hz from 15:00:00Z: 3 min taxi (10 kt, 1000 RPM), then cruise (140 kt, 2400 RPM).
 * Cruise CHTs: CHT 1 350..356 (varies), CHT 2 360, CHT 3 380, CHT 4 370; EGTs 1400..1430.
 * opts.noCarb leaves out Carb Temp; opts.extra = [name, (i) => value] adds a column; opts.over(i, row)
 * may change any cell of row i.
 */
function flightCsv(opts = {}) {
    const cols = ['Zulu_Time', 'date', 'MP', 'RPM', 'Fuel Flow', ...(opts.noCarb ? [] : ['Carb Temp']), 'altitude_ft', 'speed_kts',
        'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'Operating_Condition',
        ...(opts.extra ? [opts.extra[0]] : [])];
    const lines = [cols.join(',')];
    for (let i = 0; i < 600; i++) {
        const taxi = i < 180;
        const v = {
            Zulu_Time: new Date(T0 + i * 1000).toISOString().slice(11, 19), date: '2026-12-07',
            MP: taxi ? 12 : 22, RPM: taxi ? 1000 : 2400, 'Fuel Flow': taxi ? 3 : 8, 'Carb Temp': 50,
            altitude_ft: taxi ? 1000 : 5000, speed_kts: taxi ? 10 : 140,
            'CHT 1': 350 + (i % 7), 'CHT 2': 360, 'CHT 3': 380, 'CHT 4': 370,
            'EGT 1': 1400, 'EGT 2': 1410, 'EGT 3': 1420, 'EGT 4': 1430, Operating_Condition: 'LEAN',
        };
        if (opts.extra) v[opts.extra[0]] = opts.extra[1](i);
        if (opts.over) opts.over(i, v);
        lines.push(cols.map((c) => v[c]).join(','));
    }
    return lines.join('\n') + '\n';
}

/** A model whose prediction is a constant per output (intercept only): residual = ybar - B[out]. */
function fakeModel(intercepts) {
    const B = new Float64Array(FlightNormal.N_TERMS * FlightNormal.N_OUT);
    intercepts.forEach((v, o) => { B[o] = v; });
    return { B, sd: new Float64Array(8).fill(10), n: 1000, id: 'fake' };
}
// CHT 1 +(-3..+9), CHT 2 +4, CHT 3 +14, CHT 4 +2; EGTs +20
const MODEL = fakeModel([347, 356, 366, 368, 1380, 1390, 1400, 1410]);

const flush = () => new Promise((r) => setTimeout(r, 0));
const ok = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => body });
const NAME = '20261207_KLKR-KLKR.csv';
let files, fp;
const page = () => document.querySelector('.fp-page');
const q = (sel) => [...page().querySelectorAll(sel)];
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const block = (i) => q('.fp-block')[i];
const keys = (i) => [...block(i).querySelectorAll('.fp-lkey')].map((k) => ({
    name: k.querySelector('.fp-lkey-name').textContent,
    val: k.querySelector('.fp-lkey-val').textContent.trim(),
    unit: k.querySelector('.fp-lkey-unit').textContent.trim(),
    side: k.querySelector('.fp-lkey-side').textContent,
}));
/** Each key as the pilot reads it: "Name value unit" plus ", right" (R20). */
const keyTexts = (i) => [...block(i).querySelectorAll('.fp-lkey')].map((k) => k.textContent);
const key = (i, name) => keys(i).find((k) => k.name === name);
const ds = (chart, name) => chart.config.data.datasets.find((d) => d.fpName === name);
const withModel = (model = MODEL) => { fp._model = model; fp._modelInfo = { model, airborne: 20, reason: null }; };
const idx = (sec) => sec;   // rows are 1 s apart from T0
/** A 2D context that records every call and property set. */
const recCtx = () => {
    const calls = [];
    const ctx = new Proxy({}, {
        get: (t, k) => (k in t ? t[k] : (...a) => calls.push([k, ...a])),
        set: (t, k, v) => { t[k] = v; calls.push(['set', k, v]); return true; },
    });
    return { ctx, calls };
};

beforeEach(() => {
    document.body.textContent = '';
    localStorage.clear();
    StubChart.instances = [];
    globalThis.Chart = StubChart;
    window.app = { flightRecorder: { recording: false, fileName: null } };
    files = { [NAME]: flightCsv() };
    globalThis.fetch = vi.fn(async (url) => {
        if (url.endsWith('/flights/list')) return ok([{ name: NAME, size_bytes: files[NAME].length, modified_ms: 1 }]);
        const name = decodeURIComponent(url.split('/flights/')[1]);
        return name in files ? ok(files[name]) : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
    });
    fp = new FlightPlots();
    fp._openStore = async () => null;   // no IndexedDB in jsdom: run without the cache
});
afterEach(async () => {
    if (fp) { fp.hide(); await fp._marksDone; }
    vi.restoreAllMocks();
});

// ---- data helpers ----

describe('FlightPlotsData: chart names, layout mode, smoothing key', () => {
    it('chartName: CHT °F, EGT °F, Power, Flight, else the readings joined', () => {
        const n = (left, right = []) => FlightPlotsData.chartName({ left, right });
        expect(n(['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4'])).toBe('CHT °F');
        expect(n(['CHT 3'])).toBe('CHT °F');
        expect(n(['EGT 1'], ['EGT 2'])).toBe('EGT °F');
        expect(n(['MP'], ['RPM'])).toBe('Power');
        expect(n(['CHT 1'], ['RPM'])).toBe('CHT °F');               // one cylinder group plus others (R20)
        expect(n(['altitude_ft'], ['speed_kts'])).toBe('Flight');
        expect(n(['MP', 'altitude_ft'])).toBe('Power');          // MP/RPM is checked before altitude/speed
        expect(n(['CHT 1', 'EGT 1'])).toBe('CHT 1, EGT 1');
        expect(n(['Oil Temp'], ['Volts'])).toBe('Oil temp, Volts');   // display names (R20)
        expect(n([EVIL])).toBe(EVIL);
        expect(n([], [])).toBe('');
    });

    it('_validLayout keeps mode actual | normal and drops anything else', () => {
        const v = FlightPlotsData._validLayout([
            { left: ['CHT 1'], right: [], mode: 'normal' },
            { left: [], right: ['RPM'], mode: 'actual' },
            { left: [], right: [], mode: 'x' },
            { left: [], right: [], mode: 1 },
        ]);
        expect(v).toEqual([
            { left: ['CHT 1'], right: [], mode: 'normal' },
            { left: [], right: ['RPM'], mode: 'actual' },
            { left: [], right: [] },
            { left: [], right: [] },
        ]);
        expect('mode' in v[2]).toBe(false);
    });

    it('a stored mode: "x" is dropped on load, the chart kept', () => {
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1'], right: [], mode: 'x' }]);
        expect(FlightPlotsData.loadLayout()).toEqual([{ left: ['CHT 1'], right: [] }]);
    });

    it('smoothing: flytab_plot_smoothing, default smooth, only smooth | raw saved', () => {
        expect(FlightPlotsData.SMOOTH_KEY).toBe('flytab_plot_smoothing');
        expect(FlightPlotsData.loadSmoothing()).toBe('smooth');
        FlightPlotsData.saveSmoothing('raw');
        expect(localStorage.flytab_plot_smoothing).toBe('raw');
        expect(FlightPlotsData.loadSmoothing()).toBe('raw');
        FlightPlotsData.saveSmoothing('bogus');
        expect(FlightPlotsData.loadSmoothing()).toBe('raw');
        localStorage.flytab_plot_smoothing = 'junk';
        expect(FlightPlotsData.loadSmoothing()).toBe('smooth');
    });
});

// ---- the page ----

describe('lane header and default modes', () => {
    it('with a model a CHT chart defaults to vs normal; the MP/RPM chart has no switch', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([
            { left: ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4'], right: [] }, { left: ['MP'], right: ['RPM'] }]);
        withModel();
        await fp.open(NAME);
        expect(fp._chartMode(0)).toBe('normal');
        expect(fp._chartMode(1)).toBe('actual');
        expect(block(0).querySelector('.fp-lane-name').textContent).toBe('CHT °F');
        expect(block(1).querySelector('.fp-lane-name').textContent).toBe('Power');
        const sw = block(0).querySelector('.fp-mode');
        expect([...sw.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Actual', 'vs normal']);
        expect(sw.querySelector('.fp-mode-normal').classList.contains('fp-on')).toBe(true);
        expect(sw.querySelector('.fp-mode-normal').disabled).toBe(false);
        expect(block(1).querySelector('.fp-mode')).toBeNull();
    });

    it('with no model the switch is disabled and the chart is actual', async () => {
        await fp.open(NAME);
        expect(fp._chartMode(0)).toBe('actual');
        const sw = block(0).querySelector('.fp-mode');
        expect(sw).not.toBeNull();
        expect(sw.querySelector('.fp-mode-normal').disabled).toBe(true);
        expect(sw.querySelector('.fp-mode-actual').classList.contains('fp-on')).toBe(true);
        click(sw.querySelector('.fp-mode-normal'));
        expect(fp._chartMode(0)).toBe('actual');
    });

    it('a model whose residuals can\'t be worked out also disables the switch', async () => {
        withModel();
        vi.spyOn(FlightNormal, 'rows').mockImplementation(() => { throw new Error('boom'); });
        await fp.open(NAME);
        expect(fp._residuals()).toBeNull();
        expect(fp._chartMode(0)).toBe('actual');
        const sw = block(0).querySelector('.fp-mode');
        expect(sw.querySelector('.fp-mode-normal').disabled).toBe(true);
        expect(sw.querySelector('.fp-mode-actual').disabled).toBe(true);
        expect(sw.querySelector('.fp-mode-actual').classList.contains('fp-on')).toBe(true);
    });

    it('keys: swatch, "Cyl N" for a CHT chart, the column name otherwise; names only before the first tap', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([
            { left: ['CHT 1', 'CHT 2'], right: [] }, { left: ['MP'], right: ['RPM'] }, { left: ['CHT 1', 'EGT 1'], right: [] }]);
        await fp.open(NAME);
        expect(keys(0).map((k) => k.name)).toEqual(['Cyl 1', 'Cyl 2']);
        expect(keys(1).map((k) => k.name)).toEqual(['MP', 'RPM']);
        expect(keys(2).map((k) => k.name)).toEqual(['CHT 1', 'EGT 1']);   // mixed chart: Cyl 1 would be ambiguous
        for (const i of [0, 1, 2]) for (const k of keys(i)) expect([k.val, k.unit]).toEqual(['', '']);
        expect(keyTexts(1)).toEqual(['MP', 'RPM, right']);
        const sw = block(0).querySelector('.fp-lkey-sw');
        expect(sw.style.background).not.toBe('');
    });

    it('a tap places the cursor: every lane\'s keys show the recorded values, units and "right"', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([
            { left: ['CHT 1', 'CHT 3'], right: [] }, { left: ['MP'], right: ['RPM'] }]);
        await fp.open(NAME);
        fp._charts.forEach((c) => {
            c.scales = { x: { getValueForPixel: (px) => T0 + px * 1000 } };
            c.chartArea = { left: 0, right: 1000, top: 0, bottom: 100 };
        });
        const canvas = q('canvas.fp-canvas')[1];
        const ptr = (type, x) => { const e = new Event(type, { bubbles: true }); Object.assign(e, { pointerId: 1, clientX: x, clientY: 50 }); canvas.dispatchEvent(e); };
        ptr('pointerdown', 400); ptr('pointerup', 400);       // 15:06:40Z, cruise
        expect(fp._readoutT).toBe(T0 + 400000);
        expect(key(0, 'Cyl 1')).toEqual({ name: 'Cyl 1', val: String(350 + (400 % 7)), unit: '°F', side: '' });
        expect(key(0, 'Cyl 3').val).toBe('380');
        expect(key(1, 'MP')).toEqual({ name: 'MP', val: '22.0', unit: 'inHg', side: '' });
        expect(key(1, 'RPM')).toEqual({ name: 'RPM', val: '2,400', unit: 'rpm', side: ', right' });
        expect(page().querySelector('.fp-readout')).toBeNull();
        expect(fp._readoutEl).toBeUndefined();
        expect(fp._idleReadout).toBeUndefined();
        for (const c of fp._charts) expect(c.updated).toBeGreaterThan(0);
    });

    it('Whole flight clears the cursor: names only again', async () => {
        await fp.open(NAME);
        fp._setReadout(T0 + 400000);
        expect(keys(0)[0].val).not.toBe('');
        click(q('.fp-whole')[0]);
        expect(keys(0).every((k) => k.val === '' && k.unit === '')).toBe(true);
    });
});

describe('vs normal', () => {
    it('lines are residual60 per row: NaN (a gap) on taxi rows, +14 for CHT 3 in cruise; a zero line on its axis', async () => {
        withModel();
        await fp.open(NAME);
        const c = fp._charts[0];
        const cht3 = ds(c, 'CHT 3');
        expect(Number.isNaN(cht3.fpCol[idx(100)])).toBe(true);     // taxi
        expect(cht3.fpCol[idx(400)]).toBeCloseTo(14, 9);
        // nothing is drawn over the taxi rows (a gap at the file start gives no points at all)
        expect(cht3.data.length).toBeGreaterThan(0);
        expect(cht3.data.every((p) => p.y === null || p.x >= T0 + 180000)).toBe(true);
        expect(cht3.data.filter((p) => p.y !== null).every((p) => Math.abs(p.y - 14) < 1e-9)).toBe(true);
        // zero line
        const plugin = c.config.plugins.find((p) => p.id === 'fpShade');
        const { ctx, calls } = recCtx();
        const chart = { ctx, chartArea: { left: 0, right: 1000, top: 0, bottom: 100 },
            scales: { x: { min: fp._range.min, max: fp._range.max, getPixelForValue: (v) => (v - fp._range.min) / 1000 },
                yLeft: { getPixelForValue: (v) => 50 - v } } };
        plugin.beforeDatasetsDraw(chart);
        expect(calls).toContainEqual(['moveTo', 0, 50]);
        expect(calls).toContainEqual(['lineTo', 1000, 50]);
    });

    it('key reads "no normal here" on a taxi row and "Cyl 3 +14°" in cruise', async () => {
        withModel();
        await fp.open(NAME);
        fp._setReadout(T0 + 100000);
        expect(key(0, 'Cyl 3')).toEqual({ name: 'Cyl 3', val: 'no normal here', unit: '', side: '' });
        fp._setReadout(T0 + 400000);
        const k = key(0, 'Cyl 3');
        expect(k.name + ' ' + k.val).toBe('Cyl 3 +14°');
    });

    it('on a chart with both CHTs and EGTs, other readings stay Actual (unchanged by R20)', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 3', 'EGT 3'], right: ['RPM'] }]);
        withModel();
        await fp.open(NAME);
        const c = fp._charts[0];
        expect(fp._chartMode(0)).toBe('normal');
        expect(block(0).querySelector('.fp-lane-name').textContent).toBe('Power');
        expect(ds(c, 'RPM').fpCol[idx(400)]).toBe(2400);
        expect(c.options.scales.yRight.display).toBe(true);
        expect(c.options.scales.yRight.suggestedMin).toBe(1000);
        expect(c.options.scales.yRight.suggestedMax).toBe(2400);
        expect(block(0).querySelector('.fp-lane-note')).toBeNull();
        fp._setReadout(T0 + 400000);
        expect(keys(0).map((k) => k.name)).toEqual(['CHT 3', 'EGT 3', 'RPM']);
        expect(key(0, 'RPM')).toEqual({ name: 'RPM', val: '2,400', unit: 'rpm', side: ', right' });
    });

    it('fixed scale: the y range is the whole-flight residual extent including 0, unchanged by zoom and pan', async () => {
        withModel();
        await fp.open(NAME);
        const rows = FlightNormal.rows(fp._data);
        const wm = FlightNormal.windowMeans(rows, 60000);
        let max = -Infinity, min = Infinity;
        for (let i = 0; i < rows.n; i++) for (let o = 0; o < 4; o++) {
            const r = FlightNormal.residual60(MODEL, wm, i, o);
            if (r > max) max = r;
            if (r < min) min = r;
        }
        expect(min).toBeGreaterThan(0);   // every residual is above 0 here, so 0 must widen the range
        const y = () => [fp._charts[0].options.scales.yLeft.suggestedMin, fp._charts[0].options.scales.yLeft.suggestedMax];
        expect(y()).toEqual([0, max]);
        fp._setRange({ min: T0 + 300000, max: T0 + 360000 });
        expect(y()).toEqual([0, max]);
        fp._setRange({ min: T0 + 500000, max: T0 + 560000 });
        expect(y()).toEqual([0, max]);
        fp._reset();
        expect(y()).toEqual([0, max]);
    });

    it('the switch persists mode through flytab_plot_layout', async () => {
        withModel();
        await fp.open(NAME);
        click(block(0).querySelector('.fp-mode-actual'));
        expect(fp._chartMode(0)).toBe('actual');
        expect(JSON.parse(localStorage.flytab_plot_layout)[0].mode).toBe('actual');
        expect(ds(fp._charts[0], 'CHT 3').fpCol[idx(100)]).toBeGreaterThan(300);   // actual temperatures again
        fp.hide();
        document.body.textContent = '';
        fp = new FlightPlots();
        fp._openStore = async () => null;
        withModel();
        await fp.open(NAME);
        expect(fp._chartMode(0)).toBe('actual');
        expect(fp._chartMode(1)).toBe('normal');
    });

    it('a model arriving after the first draw switches the CHT/EGT charts to vs normal', async () => {
        vi.spyOn(FlightNormalCache, 'model').mockReturnValue({ model: MODEL, airborne: 20, reason: null });
        fp._openStore = async () => ({ getAll: async () => [], close() {} });
        await fp.open(NAME);
        expect(fp._chartMode(0)).toBe('actual');
        expect(block(0).querySelector('.fp-mode-normal').disabled).toBe(true);
        await fp._marksDone;
        expect(fp._chartMode(0)).toBe('normal');
        expect(block(0).querySelector('.fp-mode-normal').disabled).toBe(false);
        expect(ds(fp._charts[0], 'CHT 3').fpCol[idx(400)]).toBeCloseTo(14, 9);
    });

    it('a file without Carb Temp opens; vs normal shows "no normal here" throughout', async () => {
        files[NAME] = flightCsv({ noCarb: true });
        withModel();
        await fp.open(NAME);
        expect(fp._charts.length).toBe(2);
        expect(fp._chartMode(0)).toBe('normal');
        for (const d of fp._charts[0].config.data.datasets) expect(Array.from(d.fpCol).every(Number.isNaN)).toBe(true);
        const s = fp._charts[0].options.scales.yLeft;
        expect(Number.isFinite(s.suggestedMin) && Number.isFinite(s.suggestedMax)).toBe(true);
        expect(s.suggestedMin).toBeLessThan(s.suggestedMax);
        for (const t of [0, 100, 400, 599]) {
            fp._setReadout(T0 + t * 1000);
            for (const k of keys(0)) expect(k.val).toBe('no normal here');
        }
    });
});

describe('smoothing', () => {
    const half = () => FlightPlotsData.halfWindowCount(FlightPlotsData.rowStepMs(fp._data.times), 30000);

    it('Actual lines are the 30 s trailing average by default; Raw (in Edit charts) gives the raw column; key values stay raw', async () => {
        await fp.open(NAME);
        const times = fp._data.times, raw = fp._data.columns['CHT 1'];
        const smooth = FlightPlotsData.trailingMean(times, raw, 30000, half());
        expect(Array.from(ds(fp._charts[0], 'CHT 1').fpCol)).toEqual(Array.from(smooth));
        fp._setReadout(T0 + 400000);
        expect(key(0, 'Cyl 1').val).toBe(String(raw[idx(400)]));
        expect(raw[idx(400)]).not.toBe(smooth[idx(400)]);
        click(q('.fp-edit-charts')[0]);
        const seg = page().querySelector('.logbook-header .fp-smooth');
        expect([...seg.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Raw', '30 s average']);
        expect(seg.querySelector('.fp-smooth-avg').classList.contains('fp-on')).toBe(true);
        click(seg.querySelector('.fp-smooth-raw'));
        expect(localStorage.flytab_plot_smoothing).toBe('raw');
        expect(Array.from(ds(fp._charts[0], 'CHT 1').fpCol)).toEqual(Array.from(raw));
        expect(keys(0)).toEqual([]);                    // Edit charts shows the editing controls, not the keys
        click(q('.fp-edit-charts')[0]);                 // Done
        expect(key(0, 'Cyl 1').val).toBe(String(raw[idx(400)]));
        click(q('.fp-edit-charts')[0]);
        click(page().querySelector('.fp-smooth-avg'));
        expect(localStorage.flytab_plot_smoothing).toBe('smooth');
        expect(Array.from(ds(fp._charts[0], 'CHT 1').fpCol)).toEqual(Array.from(smooth));
    });

    it('the fpLines plugin refreshes points from the plotted series', async () => {
        localStorage.flytab_plot_smoothing = 'raw';
        await fp.open(NAME);
        const c = fp._charts[0];
        const plugin = c.config.plugins.find((p) => p.id === 'fpLines');
        plugin.beforeUpdate({ width: 100000, options: { scales: { x: { min: T0 + 400000, max: T0 + 402000 } } }, data: c.config.data });
        // rows 400-402 plus the row before (linePoints); row 402 sits exactly on max
        expect(ds(c, 'CHT 1').data.map((p) => p.y)).toEqual([350 + (399 % 7), 350 + (400 % 7), 350 + (401 % 7), 350 + (402 % 7)]);
    });
});

describe('Edit charts', () => {
    it('Edit charts shows ✕ / + / remove chart / + Add chart / Raw | 30 s average; Done hides them; its pressed state follows', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1'], right: [] }, { left: ['MP'], right: ['RPM'] }]);
        await fp.open(NAME);
        const edit = q('.fp-edit-charts')[0];
        const controls = () => ({
            chips: q('.fp-chip').length, add: q('.fp-add').length, remove: q('.fp-remove-chart').length,
            addChart: q('.fp-add-chart')[0].hidden, smooth: page().querySelector('.fp-smooth').hidden,
        });
        expect(controls()).toEqual({ chips: 0, add: 0, remove: 0, addChart: true, smooth: true });
        expect(edit.textContent).toBe('Edit charts');
        expect(edit.getAttribute('aria-pressed')).toBe('false');
        expect(page().classList.contains('fp-editing')).toBe(false);
        click(edit);
        expect(controls()).toEqual({ chips: 3, add: 4, remove: 2, addChart: false, smooth: false });
        expect(edit.textContent).toBe('Done');
        expect(edit.getAttribute('aria-pressed')).toBe('true');
        expect(page().classList.contains('fp-editing')).toBe(true);
        expect(q('.fp-chip').map((c) => c.textContent)).toEqual(['CHT 1', 'MP', 'RPM']);
        // edits still work and keep edit mode
        click(q('.fp-chip').find((c) => c.textContent === 'MP'));
        expect(JSON.parse(localStorage.flytab_plot_layout)[1]).toEqual({ left: [], right: ['RPM'] });
        expect(q('.fp-chip').map((c) => c.textContent)).toEqual(['CHT 1', 'RPM']);
        click(edit);
        expect(controls()).toEqual({ chips: 0, add: 0, remove: 0, addChart: true, smooth: true });
        expect(edit.textContent).toBe('Edit charts');
        expect(edit.getAttribute('aria-pressed')).toBe('false');
        expect(page().classList.contains('fp-editing')).toBe(false);
    });

    it('layout and mode persist through flytab_plot_layout after edits in edit mode', async () => {
        withModel();
        await fp.open(NAME);
        click(q('.fp-edit-charts')[0]);
        click(block(1).querySelector('.fp-mode-actual'));
        click(q('.fp-add-chart')[0]);
        expect(q('.fp-chip').length).toBeGreaterThan(0);          // still in edit mode after the rebuild
        const saved = JSON.parse(localStorage.flytab_plot_layout);
        expect(saved).toEqual([
            { left: ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4'], right: [] },
            { left: ['EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'], right: [], mode: 'actual' },
            { left: [], right: [] },
        ]);
    });

    it('opening another flight leaves edit mode', async () => {
        await fp.open(NAME);
        click(q('.fp-edit-charts')[0]);
        await fp.open(NAME);
        expect(q('.fp-chip')).toHaveLength(0);
        expect(q('.fp-edit-charts')[0].textContent).toBe('Edit charts');
    });
});

describe('untrusted text', () => {
    it('a header named <img src=x onerror=1> shows as key text and chart name, never as an element', async () => {
        files[NAME] = flightCsv({ extra: [EVIL, (i) => i] });
        localStorage.flytab_plot_layout = JSON.stringify([{ left: [EVIL], right: [] }]);
        await fp.open(NAME);
        expect(page().querySelector('img')).toBeNull();
        expect(block(0).querySelector('.fp-lane-name').textContent).toBe(EVIL);
        expect(keys(0).map((k) => k.name)).toEqual([EVIL]);
        fp._setReadout(T0 + 5000);
        expect(key(0, EVIL).val).toBe('5');
        click(q('.fp-edit-charts')[0]);
        expect(q('.fp-chip').map((c) => c.textContent)).toEqual([EVIL]);
        expect(page().querySelector('img')).toBeNull();
    });

    it('the lane code uses no innerHTML', () => {
        const src = readFileSync('web/cockpit/flight-plots.js', 'utf8');
        expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    });
});

describe('attention shading', () => {
    const fakeChart = (ctx) => ({ ctx, chartArea: { left: 10, right: 1010, top: 0, bottom: 100 },
        scales: { x: { min: fp._range.min, max: fp._range.max,
            getPixelForValue: (v) => 10 + (v - fp._range.min) / (fp._range.max - fp._range.min) * 1000 },
        yLeft: { getPixelForValue: () => 50 } } });

    it('one amber 13 % rectangle per mark in range (one fill), on every lane; redrawn when the marks arrive', async () => {
        const marks = [
            { kind: 'off', reading: 'CHT 3', startMs: T0 + 200000, endMs: T0 + 330000, peak: 14, text: 'a' },
            { kind: 'off', reading: 'CHT 1', startMs: T0 + 400000, endMs: T0 + 530000, peak: 9, text: 'b' },
            { kind: 'limit', reading: 'CHT 1', startMs: T0 + 560000, endMs: T0 + 590000, peak: 0, text: 'c' },
        ];
        vi.spyOn(FlightAttention, 'marks').mockReturnValue(marks);
        await fp.open(NAME);
        expect(fp._marks).toEqual([]);
        const before = fp._charts.map((c) => c.updated || 0);
        await fp._marksDone;
        expect(fp._marks).toBe(marks);
        fp._charts.forEach((c, i) => expect(c.updated).toBeGreaterThan(before[i]));
        for (const c of fp._charts) {
            const { ctx, calls } = recCtx();
            c.config.plugins.find((p) => p.id === 'fpShade').beforeDatasetsDraw(fakeChart(ctx));
            expect(calls.filter((x) => x[0] === 'rect')).toHaveLength(3);
            expect(calls.filter((x) => x[0] === 'fill')).toHaveLength(1);   // one fill: overlaps don't stack darker
            expect(calls).toContainEqual(['set', 'fillStyle', '#f2a600']);
            expect(calls).toContainEqual(['set', 'globalAlpha', 0.13]);
        }
        fp._setRange({ min: T0 + 380000, max: T0 + 550000 });   // only the second mark is in range
        const { ctx, calls } = recCtx();
        fp._charts[0].config.plugins.find((p) => p.id === 'fpShade').beforeDatasetsDraw(fakeChart(ctx));
        const rects = calls.filter((x) => x[0] === 'rect');
        expect(rects).toHaveLength(1);
        const [, x, y, w, h] = rects[0];
        expect([y, h]).toEqual([0, 100]);
        expect(x).toBeCloseTo(10 + (20000 / 170000) * 1000, 6);
        expect(x + w).toBeCloseTo(10 + (150000 / 170000) * 1000, 6);
    });

    it('marks are dropped with the flight', async () => {
        vi.spyOn(FlightAttention, 'marks').mockReturnValue([{ kind: 'off', startMs: T0, endMs: T0 + 1, text: 'a' }]);
        await fp.open(NAME);
        await fp._marksDone;
        expect(fp._marks).toHaveLength(1);
        fp.hide();
        expect(fp._marks).toEqual([]);
    });
});

describe('axes', () => {
    it('y labels are 58 px on both sides, also on a hidden axis, so the lanes line up', async () => {
        expect(FlightPlots.Y_AXIS_WIDTH).toBe(58);
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1'], right: [] }, { left: ['MP'], right: ['RPM'] }]);
        await fp.open(NAME);
        for (const c of fp._charts) for (const id of ['yLeft', 'yRight']) {
            const s = { width: 31 };
            c.options.scales[id].afterFit(s);
            expect(s.width).toBe(58);
        }
        // the hidden right axis of lane 0 still gets afterFit (Chart.js runs it after fit() even
        // with display false), so no extra padding: measured in Chrome, both plot areas end at x 1327
        expect(fp._charts[0].options.scales.yRight.display).toBe(false);
        expect(fp._charts[0].options.layout.padding.right ?? 0).toBe(0);
        expect(fp._charts.map((c) => c.options.scales.x.ticks.display)).toEqual([false, true]);
    });
});

// ---- R20: display names, one key format, mixed charts, vs normal gap bands ----

describe('display names and units (R20)', () => {
    it('the nine named readings; any other column shows its own name; hostile names are kept as text', () => {
        const d = FlightPlotsData.displayName;
        expect(['altitude_ft', 'speed_kts', 'Final_Percent_Power', 'Fuel Flow', 'Oil Temp', 'Oil Pressure', 'Carb Temp', 'RPM', 'MP'].map(d))
            .toEqual(['Altitude', 'Ground speed', '% power', 'Fuel flow', 'Oil temp', 'Oil pressure', 'Carb temp', 'RPM', 'MP']);
        for (const n of ['CHT 1', 'EGT 4', 'Volts', 'Gallons Remaining', EVIL, '__proto__', 'constructor', 'hasOwnProperty', 'toString', ''])
            expect(d(n)).toBe(n);
    });

    it('key units: ft, kt, %, gph, °F, psi, rpm, inHg', () => {
        const u = (n, v) => FlightPlotsData.keyValue(n, v);
        expect(u('altitude_ft', 4512.4)).toEqual({ value: '4,512', unit: 'ft' });
        expect(u('speed_kts', 141.6)).toEqual({ value: '142', unit: 'kt' });
        expect(u('Final_Percent_Power', 64.6)).toEqual({ value: '65', unit: '%' });
        expect(u('Fuel Flow', 8.04)).toEqual({ value: '8.0', unit: 'gph' });
        expect(u('Oil Temp', 185)).toEqual({ value: '185', unit: '°F' });
        expect(u('Carb Temp', 47)).toEqual({ value: '47', unit: '°F' });
        expect(u('CHT 3', 380)).toEqual({ value: '380', unit: '°F' });
        expect(u('Oil Pressure', 71.2)).toEqual({ value: '71', unit: 'psi' });
        expect(u('RPM', 2380)).toEqual({ value: '2,380', unit: 'rpm' });
        expect(u('MP', 22)).toEqual({ value: '22.0', unit: 'inHg' });
        expect(u('RPM', NaN)).toEqual({ value: '—', unit: 'rpm' });
        expect(u(EVIL, 5)).toEqual({ value: '5', unit: '' });
    });

    it('chart names use display names; the stored layout keeps column names', () => {
        const n = (left, right = []) => FlightPlotsData.chartName({ left, right });
        expect(n(['Final_Percent_Power'])).toBe('% power');
        expect(n(['Oil Temp', 'Carb Temp'], ['Fuel Flow'])).toBe('Oil temp, Carb temp, Fuel flow');
        expect(n([EVIL, 'Oil Pressure'])).toBe(EVIL + ', Oil pressure');
    });
});

describe('one key format (R20)', () => {
    beforeEach(() => {
        files[NAME] = flightCsv({ extra: ['Final_Percent_Power', () => 65] });
        localStorage.flytab_plot_layout = JSON.stringify([
            { left: ['MP', 'Fuel Flow'], right: ['RPM', 'Final_Percent_Power'] },
            { left: ['altitude_ft'], right: ['speed_kts'] },
            { left: ['Carb Temp'], right: [] }]);
    });

    it('before the first tap "Name" / "Name, right"', async () => {
        await fp.open(NAME);
        expect(keyTexts(0)).toEqual(['MP', 'Fuel flow', 'RPM, right', '% power, right']);
        expect(keyTexts(1)).toEqual(['Altitude', 'Ground speed, right']);
        expect(keyTexts(2)).toEqual(['Carb temp']);
    });

    it('at the cursor every key reads "Name value unit", a right-axis one adds ", right"', async () => {
        await fp.open(NAME);
        fp._setReadout(T0 + 400000);
        expect(keyTexts(0)).toEqual(['MP 22.0 inHg', 'Fuel flow 8.0 gph', 'RPM 2,400 rpm, right', '% power 65 %, right']);
        expect(keyTexts(1)).toEqual(['Altitude 5,000 ft', 'Ground speed 140 kt, right']);
        expect(keyTexts(2)).toEqual(['Carb temp 50 °F']);
        // the value and the unit keep their own elements (value weight 600)
        expect(key(0, 'RPM')).toEqual({ name: 'RPM', val: '2,400', unit: 'rpm', side: ', right' });
    });

    it('edit chips and the add-reading picker show display names; the layout keeps column names', async () => {
        await fp.open(NAME);
        click(q('.fp-edit-charts')[0]);
        expect(q('.fp-chip').map((c) => c.textContent)).toEqual(
            ['MP', 'Fuel flow', 'RPM', '% power', 'Altitude', 'Ground speed', 'Carb temp']);
        const ff = q('.fp-chip').find((c) => c.textContent === 'Fuel flow');
        expect(ff.getAttribute('aria-label')).toBe('Remove Fuel flow');
        click(ff);
        expect(JSON.parse(localStorage.flytab_plot_layout)[0].left).toEqual(['MP']);
        click(block(2).querySelector('.fp-add-left'));
        const rows = q('.fp-picker-row');
        const texts = rows.map((r) => r.textContent);
        for (const t of ['Altitude', 'Ground speed', '% power', 'Fuel flow', 'Oil temp', 'Carb temp', 'RPM', 'MP']) {
            if (t === 'Oil temp') continue;          // the fixture has no Oil Temp column
            expect(texts).toContain(t);
        }
        expect(texts).not.toContain('altitude_ft');
        expect(texts).not.toContain('Final_Percent_Power');
        expect(rows.find((r) => r.textContent === 'Carb temp').classList.contains('fp-picked')).toBe(true);
        click(rows.find((r) => r.textContent === '% power'));
        expect(JSON.parse(localStorage.flytab_plot_layout)[2]).toEqual({ left: ['Carb Temp', 'Final_Percent_Power'], right: [] });
        expect(q('.fp-picker-row').find((r) => r.textContent === '% power').classList.contains('fp-picked')).toBe(true);
    });
});

describe('mixed charts (R20)', () => {
    const MIXED = [{ left: ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4'], right: ['Final_Percent_Power'] }, { left: ['EGT 1', 'EGT 2'], right: ['MP', 'RPM'] }];
    beforeEach(() => {
        files[NAME] = flightCsv({ extra: ['Final_Percent_Power', () => 65] });
        localStorage.flytab_plot_layout = JSON.stringify(MIXED);
    });

    it('one cylinder group plus other readings: named by the group, cylinder keys "Cyl N"', async () => {
        await fp.open(NAME);
        expect(block(0).querySelector('.fp-lane-name').textContent).toBe('CHT °F');
        expect(block(1).querySelector('.fp-lane-name').textContent).toBe('EGT °F');
        expect(keyTexts(0)).toEqual(['Cyl 1', 'Cyl 2', 'Cyl 3', 'Cyl 4', '% power, right']);
        expect(keyTexts(1)).toEqual(['Cyl 1', 'Cyl 2', 'MP, right', 'RPM, right']);
    });

    it('in vs normal its other readings are hidden and the header says so; in Actual everything shows', async () => {
        withModel();
        await fp.open(NAME);
        expect(fp._chartMode(0)).toBe('normal');
        const c0 = fp._charts[0], c1 = fp._charts[1];
        expect(c0.config.data.datasets.map((d) => d.fpName)).toEqual(['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4']);
        expect(c0.options.scales.yRight.display).toBe(false);
        expect(c1.config.data.datasets.map((d) => d.fpName)).toEqual(['EGT 1', 'EGT 2']);
        expect(keyTexts(0)).toEqual(['Cyl 1', 'Cyl 2', 'Cyl 3', 'Cyl 4']);
        const note = block(0).querySelector('.fp-lane-note');
        expect(note.textContent).toBe('% power hidden in vs normal');
        expect(block(1).querySelector('.fp-lane-note').textContent).toBe('MP, RPM hidden in vs normal');
        fp._setReadout(T0 + 400000);
        expect(keyTexts(0)).toEqual(['Cyl 1 +6°', 'Cyl 2 +4°', 'Cyl 3 +14°', 'Cyl 4 +2°']);
        // Actual: everything, no note
        click(block(0).querySelector('.fp-mode-actual'));
        const a = fp._charts[0];
        expect(a.config.data.datasets.map((d) => d.fpName)).toEqual(['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'Final_Percent_Power']);
        expect(a.options.scales.yRight.display).toBe(true);
        expect(block(0).querySelector('.fp-lane-note')).toBeNull();
        expect(keyTexts(0)).toEqual(['Cyl 1 351 °F', 'Cyl 2 360 °F', 'Cyl 3 380 °F', 'Cyl 4 370 °F', '% power 65 %, right']);
        // the stored layout still names the columns
        expect(JSON.parse(localStorage.flytab_plot_layout)[0]).toEqual({ ...MIXED[0], mode: 'actual' });
    });

    it('with no model a mixed chart shows everything', async () => {
        await fp.open(NAME);
        expect(fp._charts[0].config.data.datasets).toHaveLength(5);
        expect(block(0).querySelector('.fp-lane-note')).toBeNull();
    });

    it('a chart with both CHTs and EGTs keeps column-name keys and no note in vs normal', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1', 'EGT 1'], right: ['Final_Percent_Power'] }]);
        withModel();
        await fp.open(NAME);
        expect(fp._chartMode(0)).toBe('normal');
        expect(keyTexts(0)).toEqual(['CHT 1', 'EGT 1', '% power, right']);
        expect(fp._charts[0].config.data.datasets).toHaveLength(3);
        expect(block(0).querySelector('.fp-lane-note')).toBeNull();
    });

    it('a hostile header in a mixed chart reaches the note, keys and chips only as text', async () => {
        files[NAME] = flightCsv({ extra: [EVIL, (i) => i] });
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1'], right: [EVIL] }]);
        await fp.open(NAME);
        expect(keyTexts(0)).toEqual(['Cyl 1', EVIL + ', right']);
        withModel();
        fp._renderAll();
        expect(block(0).querySelector('.fp-lane-note').textContent).toBe(EVIL + ' hidden in vs normal');
        click(block(0).querySelector('.fp-mode-actual'));
        click(q('.fp-edit-charts')[0]);
        expect(q('.fp-chip').map((c) => c.textContent)).toEqual(['CHT 1', EVIL]);
        expect(page().querySelector('img')).toBeNull();
    });
});

describe('vs normal gaps: grey bands with a reason (R20)', () => {
    const fake = (ctx, range = fp._range) => ({ ctx, chartArea: { left: 10, right: 1010, top: 0, bottom: 100 },
        scales: { x: { min: range.min, max: range.max,
            getPixelForValue: (v) => 10 + (v - range.min) / (range.max - range.min) * 1000 },
        yLeft: { getPixelForValue: () => 50 } } });
    const shade = (i, range) => {
        const { ctx, calls } = recCtx();
        ctx.measureText = (s) => ({ width: String(s).length * 7 });
        fp._charts[i].config.plugins.find((p) => p.id === 'fpShade').beforeDatasetsDraw(fake(ctx, range));
        return calls;
    };
    const greyRects = (calls) => {
        const out = [];
        let fill = null;
        for (const c of calls) {
            if (c[0] === 'set' && c[1] === 'fillStyle') fill = c[2];
            if (c[0] === 'fillRect' && fill === FlightPlots.COLORS.grid) out.push(c.slice(1));
        }
        return out;
    };

    it('the taxi and the window warm-up after it are one band, "On the ground or low power"', async () => {
        withModel();
        await fp.open(NAME);
        const st = fp._noNormalStretches(0);
        expect(st).toHaveLength(1);
        expect(st[0].startMs).toBe(T0);
        expect(st[0].reason).toBe('On the ground or low power');
        const lastNone = st[0].endMs;
        expect(Number.isNaN(fp._residuals()['CHT 1'][(lastNone - T0) / 1000])).toBe(true);
        expect(Number.isFinite(fp._residuals()['CHT 1'][(lastNone - T0) / 1000 + 1])).toBe(true);
        const calls = shade(0);
        const rects = greyRects(calls);
        expect(rects).toHaveLength(1);
        const [x, y, w, h] = rects[0];
        expect([x, y, h]).toEqual([10, 0, 100]);
        expect(x + w).toBeCloseTo(10 + (lastNone - T0) / (fp._range.max - fp._range.min) * 1000, 6);
        const texts = calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
        expect(texts).toEqual(['On the ground or low power']);
    });

    it('bands only in vs normal; never amber; under the amber shading and the lines', async () => {
        vi.spyOn(FlightAttention, 'marks').mockReturnValue([{ kind: 'off', reading: 'CHT 3', startMs: T0 + 100000, endMs: T0 + 300000, peak: 14, text: 'a' }]);
        withModel();
        await fp.open(NAME);
        await fp._marksDone;
        const calls = shade(0);
        const firstGrey = calls.findIndex((c) => c[0] === 'set' && c[1] === 'fillStyle' && c[2] === FlightPlots.COLORS.grid);
        const amber = calls.findIndex((c) => c[0] === 'set' && c[1] === 'fillStyle' && c[2] === FlightPlots.COLORS.amber);
        expect(firstGrey).toBeGreaterThanOrEqual(0);
        expect(amber).toBeGreaterThan(firstGrey);
        expect(FlightPlots.COLORS.grid).not.toBe(FlightPlots.COLORS.amber);
        expect(fp._charts[0].config.plugins.find((p) => p.id === 'fpShade').beforeDatasetsDraw).toBeTypeOf('function');
        // Actual: no band, the amber stays
        click(block(0).querySelector('.fp-mode-actual'));
        const a = shade(0);
        expect(greyRects(a)).toHaveLength(0);
        expect(a.filter((c) => c[0] === 'fillText')).toHaveLength(0);
        expect(a).toContainEqual(['set', 'fillStyle', FlightPlots.COLORS.amber]);
    });

    it('a stretch under 30 s gets no band; 30 s or more does', async () => {
        // ground speed under 70 kt for 20 s in cruise: those rows lose their normal, the window stays full
        files[NAME] = flightCsv({ over: (i, v) => { if (i >= 400 && i < 420) v.speed_kts = 60; } });
        withModel();
        await fp.open(NAME);
        const r = fp._residuals()['CHT 1'];
        expect(Number.isNaN(r[410]) && Number.isFinite(r[399]) && Number.isFinite(r[425])).toBe(true);
        expect(fp._noNormalStretches(0).map((s) => s.startMs)).toEqual([T0]);   // the taxi only
        expect(greyRects(shade(0))).toHaveLength(1);
        fp.hide();
        files[NAME] = flightCsv({ over: (i, v) => { if (i >= 400 && i < 431) v.speed_kts = 60; } });
        fp = new FlightPlots();
        fp._openStore = async () => null;
        withModel();
        await fp.open(NAME);
        const st = fp._noNormalStretches(0);
        expect(st.map((s) => [s.startMs - T0, s.endMs - T0, s.reason])).toContainEqual([400000, 459000, 'On the ground or low power']);   // then 29 s of the window refilling joins it
        expect(greyRects(shade(0))).toHaveLength(2);
    });

    it('a label that does not fit is cut with "…", one that cannot fit at all is left out', async () => {
        withModel();
        await fp.open(NAME);
        const end = fp._noNormalStretches(0)[0].endMs;
        // zoomed so only 20 s of the band shows: 20/120 of 1000 px = 167 px; the label is 26 chars x 7 = 182 px
        const range = { min: end - 20000, max: end + 100000 };
        const texts = shade(0, range).filter((c) => c[0] === 'fillText');
        expect(texts).toHaveLength(1);
        const [, text, tx] = texts[0];
        expect(text.endsWith('…')).toBe(true);
        expect('On the ground or low power'.startsWith(text.slice(0, -1))).toBe(true);
        expect(tx + text.length * 7).toBeLessThanOrEqual(10 + (20000 / 120000) * 1000);
        // 2 s of band (17 px): nothing fits
        const tiny = { min: end - 2000, max: end + 118000 };
        expect(shade(0, tiny).filter((c) => c[0] === 'fillText')).toHaveLength(0);
        expect(greyRects(shade(0, tiny))).toHaveLength(1);
    });

    it('band labels are canvas text from fixed strings only', () => {
        const src = readFileSync('web/cockpit/flight-normal.js', 'utf8');
        for (const r of ['On the ground or low power', 'No normal: fuel flow reads 0', 'No normal: MP missing',
            'No normal: carb temp missing', 'No normal: GPS glitch', 'No normal: mixture state missing', 'No normal: averages filling'])
            expect(src).toContain(`'${r}'`);
    });
});

describe('run-up and magneto marks on the engine charts', () => {
    const EV = { 200: 'runup_start', 260: 'runup_end', 262: 'mag_L', 400: 'mag_BOTH', 450: 'mag_R', 590: 'a very long custom event text' };
    const fake = (ctx, range = fp._range) => ({ ctx, chartArea: { left: 10, right: 1010, top: 0, bottom: 100 },
        scales: { x: { min: range.min, max: range.max,
            getPixelForValue: (v) => 10 + (v - range.min) / (range.max - range.min) * 1000 },
        yLeft: { getPixelForValue: () => 50 } } });
    const draw = (i, range, chartOver) => {
        const { ctx, calls } = recCtx();
        ctx.measureText = (s) => ({ width: String(s).length * 7 });
        const plugin = fp._charts[i].config.plugins.find((p) => p.id === 'fpEvents');
        plugin.afterDatasetsDraw({ ...fake(ctx, range), ...chartOver });
        return calls;
    };
    const xs = (calls) => calls.filter((c) => c[0] === 'moveTo').map((c) => c[1]);
    const labels = (calls) => calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
    beforeEach(() => { files[NAME] = flightCsv({ extra: ['event', (i) => EV[i] || ''] }); });

    it('draws a vertical line per in-range event on every lane, with mapped labels on the top lane only', async () => {
        await fp.open(NAME);
        expect(fp._events.map((e) => e.text)).toEqual(Object.values(EV));
        const top = draw(0);
        expect(xs(top)).toHaveLength(6);
        expect(xs(top)[0]).toBeCloseTo(10 + (200 / 599) * 1000, 3);
        // runup_end (260) and mag_L (262) are 3 px apart: the later label is skipped, its line kept
        expect(labels(top)).toEqual(['RUN-UP', 'RUN-UP END', 'BOTH', 'R', 'a very long']);
        expect(top).toContainEqual(['set', 'strokeStyle', FlightPlots.COLORS.ink2]);
        expect(top).toContainEqual(['set', 'lineWidth', 1.5]);
        const lower = draw(1);
        expect(xs(lower)).toHaveLength(6);
        expect(labels(lower)).toEqual([]);
    });

    it('maps mag_L to L when it does not overlap, and skips events outside the visible range', async () => {
        await fp.open(NAME);
        const r = { min: T0 + 255000, max: T0 + 420000 };   // runup_end, mag_L, mag_BOTH
        const calls = draw(0, r);
        expect(xs(calls)).toHaveLength(3);
        expect(labels(calls)).toEqual(['RUN-UP END', 'BOTH']);
        const wide = draw(0, { min: T0 + 261000, max: T0 + 263000 });
        expect(labels(wide)).toEqual(['L']);
    });

    it('a joined cell maps each code and joins them with a dot', () => {
        expect(FlightPlots.eventLabel('runup_end|mag_L')).toBe('RUN-UP END · L');
        expect(FlightPlots.eventLabel('mag_L|mag_R')).toBe('L · R');
        expect(FlightPlots.eventLabel('mag_BOTH|something odd here')).toBe('BOTH · something od');
    });

    it('a label near the right edge is right-aligned and does not cross the plot area', async () => {
        await fp.open(NAME);
        const calls = draw(0, { min: T0 + 580000, max: T0 + 590200 });   // the long event at 590 s is near the right
        const ft = calls.filter((c) => c[0] === 'fillText');
        expect(ft).toHaveLength(1);
        const x = ft[0][2];
        expect(calls).toContainEqual(['set', 'textAlign', 'right']);
        expect(x).toBeLessThanOrEqual(1010);
        expect(x - 'a very long'.length * 7).toBeGreaterThan(10);
    });

    it('a label over a vs normal band reason is drawn one row lower; without bands it stays at the top', async () => {
        await fp.open(NAME);
        const ys = (calls) => calls.filter((c) => c[0] === 'fillText').map((c) => c[3]);
        expect(ys(draw(0)).every((y) => y === 2)).toBe(true);   // no model: no bands
        await fp.hide();
        withModel();
        await fp.open(NAME);
        withModel();
        fp._renderAll();
        const inBand = ys(draw(0, { min: T0 + 100000, max: T0 + 300000 }));
        expect(inBand).toContain(20);
    });

    it('save and restore are balanced in the event plugin', async () => {
        await fp.open(NAME);
        for (const i of [0, 1]) {
            const calls = draw(i);
            expect(calls.filter((c) => c[0] === 'save').length).toBe(calls.filter((c) => c[0] === 'restore').length);
            expect(calls.filter((c) => c[0] === 'save').length).toBe(1);
        }
    });

    it('a flight with no event column draws nothing and does not throw', async () => {
        files[NAME] = flightCsv();
        await fp.open(NAME);
        expect(fp._events).toEqual([]);
        expect(draw(0).filter((c) => c[0] === 'moveTo' || c[0] === 'fillText')).toEqual([]);
    });

    it('the event list is cleared when the flight closes, and runs under the cursor', async () => {
        await fp.open(NAME);
        const ids = fp._charts[0].config.plugins.map((p) => p.id);
        expect(ids.indexOf('fpEvents')).toBeLessThan(ids.indexOf('fpCursor'));
        fp._dropFlightData();
        expect(fp._events).toEqual([]);
    });
});
