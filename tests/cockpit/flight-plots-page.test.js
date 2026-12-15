/**
 * Flight Data page (web/cockpit/flight-plots.js). Chart.js is stubbed; real
 * rendering and pointer gestures are not testable in jsdom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const FlightPlotsData = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')());
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')());
globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
globalThis.FlightPlotsOverview = load('web/cockpit/flight-plots-overview.js', 'FlightPlotsOverview');
const FlightRecorder = load('web/cockpit/flight-recorder.js', 'FlightRecorder');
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

const flush = () => new Promise((r) => setTimeout(r, 0));
const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => body });

/** CSV text: header names, one row per `rows` entry (object name -> cell); time spaced 60 s from 15:00:00Z. */
function csv(header, rows) {
    const cols = header.split(',');
    const lines = [header];
    rows.forEach((r, i) => {
        const sec = i * 60;
        const t = `15:${String(Math.floor(sec / 60)).padStart(2, '0')}:00`;
        lines.push(cols.map((c) => (c === 'Zulu_Time' ? t : c === 'date' ? '2026-12-07'
            : c === 'time_z' ? t : (c in r ? r[c] : ''))).join(','));
    });
    return lines.join('\n') + '\n';
}
const HDR = 'Zulu_Time,date,RPM,EGT 1,EGT 2,EGT 3,EGT 4,CHT 1,CHT 2,CHT 3,CHT 4';
const row = (n) => ({ RPM: 2400 + n, 'EGT 1': 1400 + n, 'EGT 2': 1410, 'EGT 3': 1420, 'EGT 4': 1430,
    'CHT 1': 370 + n, 'CHT 2': 367, 'CHT 3': 360, 'CHT 4': 355 });
const FLIGHT = csv(HDR, [row(0), row(1), row(2), row(3)]);

let files, list, fetchMock, fp;
function setup() {
    fetchMock = vi.fn(async (url) => {
        if (url === 'http://localhost:9090/flights/list') return ok(list);
        const name = decodeURIComponent(url.split('/flights/')[1]);
        if (name in files) return ok(files[name]);
        return { ok: false, status: 404, text: async () => '' };
    });
    globalThis.fetch = fetchMock;
}
const page = () => document.querySelector('.fp-page');
const q = (sel) => [...page().querySelectorAll(sel)];
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
/** Edit charts mode on (the ✕ / + / remove controls live there since Task 10). */
const editOn = () => { if (!fp._editing) click(q('.fp-edit-charts')[0]); };
const editOff = () => { if (fp._editing) click(q('.fp-edit-charts')[0]); };
/** Lane i's legend keys as { name: value } (Task 10: the keys are the readout). */
const keyVals = (i) => Object.fromEntries([...q('.fp-block')[i].querySelectorAll('.fp-lkey')]
    .map((k) => [k.querySelector('.fp-lkey-name').textContent, k.querySelector('.fp-lkey-val').textContent.trim()]));
const pickerAdd = (chartIdx, side, name) => {
    editOn();
    click(q('.fp-block')[chartIdx].querySelector(`.fp-add-${side}`));
    const r = q('.fp-picker-row').find((e) => e.fpName === name);   // rows show display names (R20)
    click(r);
};

beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
    StubChart.instances = [];
    globalThis.Chart = StubChart;
    window.app = { flightRecorder: { recording: false, fileName: null } };
    files = { '20261207_KLKR-KLKR.csv': FLIGHT };
    list = [{ name: '20261207_KLKR-KLKR.csv', size_bytes: FLIGHT.length, modified_ms: 1 }];
    setup();
    fp = new FlightPlots();
});
afterEach(() => { vi.restoreAllMocks(); });

describe('FlightPlots page', () => {
    it('list hides bad names and the file being recorded', async () => {
        list = ['20261207_KLKR-KLKR.csv', '../x.csv', '20261210_1500Z.csv']
            .map((name) => ({ name, size_bytes: 10, modified_ms: 1 }));
        window.app.flightRecorder = { recording: true, fileName: '20261210_1500Z.csv' };
        await fp.show(); await flush();
        const rows = q('.fp-row');
        expect(rows).toHaveLength(1);
        expect(rows[0].dataset.name).toBe('20261207_KLKR-KLKR.csv');
        expect(rows[0].textContent).toContain('KLKR');
        expect(rows[0].textContent).not.toContain('..');
    });

    it('open draws the default layout', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(StubChart.instances).toHaveLength(2);
        const c0 = StubChart.instances[0];
        expect(c0.config.data.datasets.map((d) => d.label)).toEqual(['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4']);
        expect(c0.config.data.datasets.every((d) => d.yAxisID === 'yLeft')).toBe(true);
        expect(c0.options.scales.yRight.display).toBe(false);
        expect(c0.options.scales.yLeft.display).toBe(true);
        expect(c0.config.type).toBe('line');
        expect(fetchMock).toHaveBeenCalledWith('http://localhost:9090/flights/20261207_KLKR-KLKR.csv', expect.anything());
    });

    it('line colours: cylinders fixed, the first other reading charcoal (left) or slate (right), the next from the palette', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1', 'RPM', 'EGT 2'], right: ['CHT 3', 'RPM'] }]);
        files['20261207_KLKR-KLKR.csv'] = csv(HDR, [row(0), row(1), row(2), row(3)]);
        await fp.open('20261207_KLKR-KLKR.csv');
        const ds = Object.fromEntries(StubChart.instances[0].config.data.datasets.map((d) => [d.label + '|' + d.yAxisID, d.borderColor]));
        expect(ds['CHT 1|yLeft']).toBe('#1b64be');
        expect(ds['EGT 2|yLeft']).toBe('#d4570f');
        expect(ds['RPM|yLeft']).toBe('#15181d');
        expect(ds['CHT 3|yRight']).toBe('#008a6e');
        expect(ds['RPM|yRight']).toBe('#7c8796');
        expect(q('.fp-chip')).toHaveLength(0);   // no chips outside Edit charts
        editOn();
        const chips = q('.fp-chip').map((c) => c.style.borderColor);
        expect(chips).toHaveLength(5);
        // the keys' swatches carry the same colours as the lines
        editOff();
        const sw = [...q('.fp-block')[0].querySelectorAll('.fp-lkey-sw')].map((e) => e.style.background);
        expect(sw).toHaveLength(5);
        expect(sw[0]).toMatch(/27, 100, 190|#1b64be/);   // CHT 1 blue
    });

    it('every chart gives its y axes the same fixed width so the time axes line up', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(FlightPlots.Y_AXIS_WIDTH).toBe(58);
        for (const c of StubChart.instances) {
            for (const id of ['yLeft', 'yRight']) {
                const scale = { width: 31 };
                c.options.scales[id].afterFit(scale);
                expect(scale.width).toBe(58);
            }
        }
    });

    it('zoom and pan apply to all charts', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        click(q('.fp-add-chart')[0]);
        expect(StubChart.instances.filter((c) => !c.destroyed)).toHaveLength(3);
        const before = fp._charts.map((c) => c.updated || 0);
        click(q('.fp-zoom-in')[0]);
        expect(fp._charts).toHaveLength(3);
        fp._charts.forEach((c, i) => {
            expect(c.options.scales.x.min).toBe(fp._range.min);
            expect(c.options.scales.x.max).toBe(fp._range.max);
            expect(c.updated).toBeGreaterThan(before[i]);
        });
        const bounds = { min: fp._data.times[0], max: fp._data.times[3] };
        expect(fp._range.max - fp._range.min).toBe(Math.max(30000, (bounds.max - bounds.min) / 2));
    });

    it('layout change is saved and restored', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        pickerAdd(0, 'right', 'RPM');
        expect(JSON.parse(localStorage.flytab_plot_layout)[0].right).toEqual(['RPM']);
        fp.hide();
        const fp2 = new FlightPlots();
        StubChart.instances = [];
        await fp2.open('20261207_KLKR-KLKR.csv');
        const rpm = StubChart.instances[0].config.data.datasets.find((d) => d.label === 'RPM');
        expect(rpm.yAxisID).toBe('yRight');
        expect(rpm.borderDash).toEqual([]);   // solid: dashes looked jittery on noisy data (Dana 2026-12-13)
    });

    it('at most 4 charts', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        editOn();   // + Add chart is shown in Edit charts mode only
        for (let i = 0; i < 5; i++) {
            const b = q('.fp-add-chart')[0];
            if (!b.hidden) click(b);
        }
        expect(fp._layout).toHaveLength(4);
        expect(q('.fp-add-chart')[0].hidden).toBe(true);
    });

    it('refuses a listed file over MAX_BYTES without fetching it', async () => {
        list = [{ name: '20261207_KLKR-KLKR.csv', size_bytes: FlightPlotsData.MAX_BYTES + 1, modified_ms: 1 }];
        await fp.show(); await flush();
        click(q('.fp-row')[0]); await flush();
        expect(fetchMock.mock.calls.some((c) => c[0].includes('20261207'))).toBe(false);
        expect(page().textContent).toMatch(/too large/i);
        expect(fp._charts).toHaveLength(0);
    });

    it('refuses fetched text over MAX_BYTES without parsing', async () => {
        const spy = vi.spyOn(FlightPlotsData, 'parseCsv');
        files['20261207_KLKR-KLKR.csv'] = 'x'.repeat(FlightPlotsData.MAX_BYTES + 1);
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(spy).not.toHaveBeenCalled();
        expect(page().textContent).toMatch(/too large/i);
    });

    it('refuses a bad name before any fetch', async () => {
        await fp.open('../etc/passwd.csv');
        expect(fetchMock).not.toHaveBeenCalled();
        expect(page().textContent).toContain('Couldn\'t open');
    });

    it('a 404 shows a message and Back returns to the list', async () => {
        delete files['20261207_KLKR-KLKR.csv'];
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(page().textContent).toContain("Couldn't open 20261207_KLKR-KLKR.csv");
        click(q('.fp-back')[0]); await flush();
        expect(q('.fp-row')).toHaveLength(1);
    });

    it('a parse error shows its text', async () => {
        files['20261207_KLKR-KLKR.csv'] = 'Zulu_Time,date\n';
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(page().textContent).toContain('no data');
    });

    it('a saved layout naming missing readings still draws, and storage is unchanged', async () => {
        const saved = JSON.stringify([{ left: ['ml_score'], right: [] }]);
        localStorage.flytab_plot_layout = saved;
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(StubChart.instances).toHaveLength(1);
        expect(StubChart.instances[0].config.data.datasets).toHaveLength(0);
        expect(StubChart.instances[0].options.scales.yLeft.display).toBe(false);
        expect(localStorage.flytab_plot_layout).toBe(saved);
        // editing keeps the missing name in the saved layout
        pickerAdd(0, 'left', 'RPM');
        expect(JSON.parse(localStorage.flytab_plot_layout)[0].left).toEqual(['ml_score', 'RPM']);
    });

    it('the keys show a dash for a blank reading', async () => {
        const rows = [row(0), { ...row(1), 'EGT 1': '' }, row(2), row(3)];
        files['20261207_KLKR-KLKR.csv'] = csv(HDR, rows);
        await fp.open('20261207_KLKR-KLKR.csv');
        fp._setReadout(fp._data.times[1]);
        expect(fp._readoutT).toBe(Date.UTC(2026, 11, 7, 15, 1, 0));
        expect(keyVals(1)['Cyl 1']).toBe('—');      // EGT lane
        expect(keyVals(0)['Cyl 1']).toBe('371');   // CHT lane
        expect(page().textContent).not.toContain('NaN');
    });

    it('untrusted text stays text', async () => {
        const evil = '<img src=x onerror=alert(1)>';
        files['20261207_KLKR-KLKR.csv'] = csv(HDR + ',' + evil, [{ ...row(0), [evil]: '5' }, { ...row(1), [evil]: '6' }]);
        await fp.open('20261207_KLKR-KLKR.csv');
        pickerAdd(0, 'left', evil);
        expect(page().querySelector('img')).toBeNull();
        expect(q('.fp-chip').some((c) => c.textContent === evil)).toBe(true);
        editOff();
        expect(Object.keys(keyVals(0))).toContain(evil);
        expect(page().querySelector('img')).toBeNull();
    });

    it('no limit on readings', async () => {
        const cols = FlightRecorder.CSV_HEADER.split(',');
        const r = {};
        cols.forEach((c) => { r[c] = '5'; });
        r.ml_phase = 'cruise'; r.Operating_Condition = 'x'; r.event = '';
        files['20261207_KLKR-KLKR.csv'] = csv(FlightRecorder.CSV_HEADER, [r, r, r]);
        await fp.open('20261207_KLKR-KLKR.csv');
        const { plottable } = fp._data;
        expect(plottable.length).toBeGreaterThan(8);
        editOn();
        click(q('.fp-block')[0].querySelector('.fp-add-left'));
        for (const n of plottable) {
            const row_ = q('.fp-picker-row').find((e) => e.fpName === n);
            expect(row_.disabled).toBeFalsy();
            click(row_);
            click(q('.fp-block')[0].querySelector('.fp-add-left'));
        }
        expect(fp._charts[0].config.data.datasets).toHaveLength(plottable.length);
        editOff();
        fp._setReadout(fp._data.times[0]);
        const vals = keyVals(0);
        for (const n of plottable) expect(vals[FlightPlotsData.displayName(n)], n).toMatch(/^5/);
    });

    it('hide destroys charts and drops data', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        fp.hide();
        expect(StubChart.instances.length).toBeGreaterThan(0);
        expect(StubChart.instances.every((c) => c.destroyed === true)).toBe(true);
        expect(fp._data).toBeNull();
        expect(page().classList.contains('visible')).toBe(false);
    });

    it('a slow file A finishing after file B was opened is not drawn', async () => {
        let release;
        files['20261207_KAAA-KAAA.csv'] = FLIGHT;
        files['20261207_KBBB-KBBB.csv'] = FLIGHT;
        const inner = fetchMock.getMockImplementation();
        globalThis.fetch = vi.fn(async (url, o) => {
            if (url.includes('20261207_KAAA-KAAA.csv')) await new Promise((r) => { release = r; });
            return inner(url, o);
        });
        const a = fp.open('20261207_KAAA-KAAA.csv');
        await flush();
        await fp.open('20261207_KBBB-KBBB.csv');
        const drawn = StubChart.instances.length;
        release(); await a;
        expect(StubChart.instances).toHaveLength(drawn);
        expect(page().querySelector('.fp-title').textContent).toBe('KBBB → KBBB');   // the title bar shows the route (Task 9)
    });

    it('remove-chart button is hidden when one chart is left, also after edits', async () => {
        localStorage.flytab_plot_layout = JSON.stringify([{ left: ['CHT 1'], right: [] }]);
        await fp.open('20261207_KLKR-KLKR.csv');
        pickerAdd(0, 'left', 'RPM');
        expect(q('.fp-remove-chart')[0].hidden).toBe(true);
        click(q('.fp-add-chart')[0]);
        expect(q('.fp-remove-chart').map((b) => b.hidden)).toEqual([false, false]);
    });

    it('hides Leaflet map controls while visible and restores them on hide', async () => {
        document.body.insertAdjacentHTML('beforeend', '<div class="leaflet-control-container"></div>');
        const lc = document.querySelector('.leaflet-control-container');
        await fp.show();
        expect(lc.style.display).toBe('none');
        fp.hide();
        expect(lc.style.display).toBe('');
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(lc.style.display).toBe('none');
        fp.hide();
        expect(lc.style.display).toBe('');
    });

    it('the keys follow layout edits', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        fp._setReadout(fp._data.times[1]);
        pickerAdd(0, 'left', 'RPM');
        editOff();
        expect(keyVals(0).RPM).toBe('2,401');
        editOn();
        click(q('.fp-chip').find((c) => c.textContent === 'RPM'));
        editOff();
        expect(keyVals(0)).not.toHaveProperty('RPM');
        expect(keyVals(0)['Cyl 1']).toBe('371');
    });

    it('open() with a bad name closes the picker', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        editOn();
        click(q('.fp-add-left')[0]);
        const row_ = q('.fp-picker-row')[0];
        await fp.open('../x.csv');
        expect(page().querySelector('.fp-picker')).toBeNull();
        expect(() => click(row_)).not.toThrow();
    });

    it('show() cancels a pending open and drops a plotted file', async () => {
        let release;
        const inner = fetchMock.getMockImplementation();
        globalThis.fetch = vi.fn(async (url, o) => {
            if (url.includes('20261207_KLKR-KLKR.csv')) await new Promise((r) => { release = r; });
            return inner(url, o);
        });
        const a = fp.open('20261207_KLKR-KLKR.csv');
        await flush();
        await fp.show();
        release(); await a; await flush();
        expect(StubChart.instances.filter((c) => c.config.type === 'line')).toHaveLength(0);
        expect(fp._data).toBeNull();
        expect(q('.fp-row')).toHaveLength(1);
        expect(page().querySelector('.fp-plot').style.display).toBe('none');
    });

    it('show() after a plotted file destroys the charts', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        await fp.show();
        expect(StubChart.instances.every((c) => c.destroyed)).toBe(true);
        expect(fp._data).toBeNull();
    });

    it('a huge modified_ms does not break the list', async () => {
        list = [{ name: '20261207_KLKR-KLKR.csv', size_bytes: 10, modified_ms: 1e20 }];
        await fp.show(); await flush();
        expect(q('.fp-row')).toHaveLength(1);
    });

    const ptr = (canvas, type, x, y, id = 1) => {
        const e = new Event(type, { bubbles: true });
        Object.assign(e, { pointerId: id, clientX: x, clientY: y });
        canvas.dispatchEvent(e);
    };
    const giveScales = () => fp._charts.forEach((c) => {
        c.scales = { x: { getValueForPixel: (px) => fp._bounds.min + px * 1000 } };
        c.chartArea = { left: 10, right: 300, top: 20, bottom: 100 };
    });

    it('pan applies to all charts', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        const n = fp._charts.length;
        editOn();                             // + Add chart is shown only in Edit charts
        click(q('.fp-add-chart')[0]);
        editOff();
        expect(fp._charts.length).toBe(n + 1);
        click(q('.fp-zoom-in')[0]);
        giveScales();
        const before = fp._range.min;
        const canvas = q('canvas.fp-canvas')[0];
        ptr(canvas, 'pointerdown', 100, 50);
        ptr(canvas, 'pointermove', 80, 50);   // finger left 20 px -> range moves later
        ptr(canvas, 'pointerup', 80, 50);
        expect(fp._range.min).toBeGreaterThan(before);
        fp._charts.forEach((c) => {
            expect(c.options.scales.x.min).toBe(fp._range.min);
            expect(c.options.scales.x.max).toBe(fp._range.max);
        });
    });

    it('a redraw mid-drag leaves no stale finger: the next drag pans (not a pinch) and a tap still sets the readout', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        click(q('.fp-zoom-in')[0]);
        giveScales();
        ptr(q('canvas.fp-canvas')[0], 'pointerdown', 100, 50, 1);
        fp._renderAll();                      // e.g. the model arrives: every canvas is replaced
        giveScales();                         // the finger then lifts outside the charts: no pointerup here
        const canvas = q('canvas.fp-canvas')[0];
        const span = fp._range.max - fp._range.min, before = fp._range.min;
        ptr(canvas, 'pointerdown', 100, 50, 2);
        ptr(canvas, 'pointermove', 80, 50, 2);
        ptr(canvas, 'pointerup', 80, 50, 2);
        expect(fp._range.min).toBeGreaterThan(before);
        expect(fp._range.max - fp._range.min).toBe(span);   // a pan keeps the span; a pinch would not
        ptr(canvas, 'pointerdown', 50, 50, 3); ptr(canvas, 'pointerup', 50, 50, 3);
        expect(fp._readoutT).not.toBeNull();
    });

    it('lostpointercapture ends that finger like a cancel', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        giveScales();
        const canvas = q('canvas.fp-canvas')[0];
        ptr(canvas, 'pointerdown', 100, 50, 1);
        ptr(canvas, 'lostpointercapture', 100, 50, 1);
        ptr(canvas, 'pointerdown', 50, 50, 2); ptr(canvas, 'pointerup', 50, 50, 2);
        expect(fp._readoutT).not.toBeNull();  // a one-finger tap again, not the second finger of a pinch
        fp._readoutT = null;
        ptr(canvas, 'pointerdown', 60, 50, 4);
        ptr(canvas, 'lostpointercapture', 60, 50, 4);
        expect(fp._readoutT).toBeNull();      // a lost finger is no tap
    });

    it('a tap sets the readout only inside the chart area', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        giveScales();
        const canvas = q('canvas.fp-canvas')[0];
        ptr(canvas, 'pointerdown', 50, 5); ptr(canvas, 'pointerup', 50, 5);   // legend area
        expect(fp._readoutT).toBeNull();
        ptr(canvas, 'pointerdown', 50, 50); ptr(canvas, 'pointerup', 50, 50);
        expect(fp._readoutT).not.toBeNull();
    });
});

describe('review fixes', () => {
    const ctl = () => { const d = document.createElement('div'); d.className = 'leaflet-control-container'; document.body.appendChild(d); return d; };

    it('hide() with another full-screen page open keeps the map controls hidden', async () => {
        const c = ctl();
        await fp.show(); await flush();
        expect(c.style.display).toBe('none');
        const lb = document.createElement('div'); lb.className = 'logbook-page visible'; document.body.appendChild(lb);
        fp.hide();
        expect(c.style.display).toBe('none');
    });

    it('hide() with nothing else open restores the map controls; a hide when not visible does nothing', async () => {
        const c = ctl();
        await fp.show(); await flush();
        fp.hide();
        expect(c.style.display).toBe('');
        c.style.display = 'none';           // another page hid them
        fp.hide();                          // not visible: must not touch them
        expect(c.style.display).toBe('none');
    });

    it('a listed Content-Length over MAX_BYTES cancels the body and never reads the text', async () => {
        const text = vi.fn(async () => 'x');
        const cancel = vi.fn();
        globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, text,
            headers: { get: (h) => (h === 'Content-Length' ? String(FlightPlotsData.MAX_BYTES + 1) : null) },
            body: { cancel } }));
        const spy = vi.spyOn(FlightPlotsData, 'parseCsv');
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(text).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalled();
        expect(spy).not.toHaveBeenCalled();
        expect(page().textContent).toMatch(/too large/i);
    });

    it('datasets have no hover dot', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        const ds = StubChart.instances[0].config.data.datasets;
        expect(ds.length).toBeGreaterThan(0);
        for (const d of ds) expect(d.pointHoverRadius).toBe(0);
    });

    it('the picker does not offer a reading name longer than 64 characters', async () => {
        const long = 'L'.repeat(65);
        files['20261207_KLKR-KLKR.csv'] = csv(HDR + ',' + long, [{ ...row(0), [long]: '5' }, { ...row(1), [long]: '6' }]);
        await fp.open('20261207_KLKR-KLKR.csv');
        editOn();
        click(q('.fp-block')[0].querySelector('.fp-add-left'));
        const names = q('.fp-picker-row').map((e) => e.textContent);
        expect(names).toContain('RPM');
        expect(names).not.toContain(long);
    });

    it('the time axis uses timeTicks via afterBuildTicks, with unique labels', async () => {
        await fp.open('20261207_KLKR-KLKR.csv');
        const x = StubChart.instances[0].options.scales.x;
        expect(typeof x.afterBuildTicks).toBe('function');
        const scale = { min: Date.UTC(2026, 11, 7, 15, 0, 3), max: Date.UTC(2026, 11, 7, 15, 0, 33), ticks: [] };
        x.afterBuildTicks(scale);
        expect(scale.ticks.map((t) => FlightPlotsData.formatZulu(t.value))).toEqual(
            ['15:00:05', '15:00:10', '15:00:15', '15:00:20', '15:00:25', '15:00:30']);
        const labels = scale.ticks.map((t, i, a) => x.ticks.callback.call(scale, t.value, i, a));
        expect(labels[0]).toBe('15:00:05');
        expect(new Set(labels).size).toBe(labels.length);
        const wide = { min: Date.UTC(2026, 11, 7, 15, 23, 5), max: Date.UTC(2026, 11, 7, 16, 25, 38), ticks: [] };
        x.afterBuildTicks(wide);
        expect(wide.ticks.map((t, i, a) => x.ticks.callback.call(wide, t.value, i, a))).toEqual(
            ['15:30', '15:40', '15:50', '16:00', '16:10', '16:20']);
    });
});
