/**
 * Flight list screen (web/cockpit/flight-plots-list.js) and the page's list pipeline
 * (web/cockpit/flight-plots.js: listing -> stored records -> sync -> model -> recount),
 * plus the FlightPlotsData helpers it uses (parseName, sortRows, loadSort/saveSort, color).
 * Chart.js is stubbed; real drawing is checked in headless Chrome, not here.
 */
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const F = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const FN = globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
const { FlightNormalStore, FlightNormalCache } = new Function(
    readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')();
globalThis.FlightNormalStore = FlightNormalStore;
globalThis.FlightNormalCache = FlightNormalCache;
const M = new Function(readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')();
globalThis.FlightMaintenanceLog = M.FlightMaintenanceLog;
globalThis.FlightMaintenanceEditor = M.FlightMaintenanceEditor;
const FlightPlotsList = globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');

class StubChart {
    constructor(canvas, cfg) {
        this.canvas = canvas; this.config = cfg; this.options = cfg.options; this.data = cfg.data;
        StubChart.instances.push(this);
    }
    update() {}
    destroy() { this.destroyed = true; }
}
StubChart.instances = [];

const flush = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const DAY = 86400000;
const T0 = Date.UTC(2026, 11, 7, 15, 0, 0);

function contrastOnWhite(hex) {
    const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const L = 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    return 1.05 / (L + 0.05);
}

/** Cruise sums whose mean difference from a zero model is `diffs` (8 outputs). */
function sums(n, diffs = [0, 0, 0, 0, 0, 0, 0, 0]) {
    const s = FN.emptySums();
    s.n = n;
    for (let o = 0; o < 8; o++) s.sy[o] = diffs[o] * n;
    return s;
}
const ZERO_MODEL = { id: 'm1', B: new Float64Array(FN.N_TERMS * FN.N_OUT) };
function rec(name, { first = T0, durMs = 28 * 60000, airborne = true, cruiseN = 300, stepMs = 1000, diffs, marks = { modelId: 'm1', count: 0 }, size = 1000, error = null } = {}) {
    return { name, size, modified: 1, firstMs: first, lastMs: first + durMs, maxSpeed: airborne ? 140 : 0, airborne, rowStepMs: stepMs,
        sums: sums(airborne ? 500 : 0, diffs), cruise: sums(airborne ? cruiseN : 0, diffs), series: { t: new Float64Array(0) },
        error, marks, version: FN.FEATURE_VERSION };
}
const entry = (name, size = 1000) => ({ name, size_bytes: size, modified_ms: 1 });

beforeEach(() => {
    document.body.textContent = '';
    localStorage.clear();
    StubChart.instances = [];
    globalThis.Chart = StubChart;
});

// ---------------------------------------------------------------- data helpers

describe('FlightPlotsData.parseName', () => {
    it('a route name gives date, from and to', () => {
        expect(F.parseName('20261207_KLKR-KLKR.csv')).toEqual({ date: '2026-12-07', from: 'KLKR', to: 'KLKR', part: null });
    });
    it('a split flight gives its part number', () => {
        expect(F.parseName('20261114_KLKR-KAFP_2.csv')).toEqual({ date: '2026-11-14', from: 'KLKR', to: 'KAFP', part: 2 });
    });
    it('a time-stamped name keeps the date and has no route', () => {
        expect(F.parseName('20260410_1347Z.csv')).toEqual({ date: '2026-04-10', from: null, to: null, part: null });
    });
    it('a hostile name is rejected by RECORDING_RE before it gets here, and parses to nothing', () => {
        const evil = '<img src=x onerror=alert(1)>.csv';
        expect(F.RECORDING_RE.test(evil)).toBe(false);
        expect(F.parseName(evil)).toEqual({ date: null, from: null, to: null, part: null });
    });
    it('an impossible date is null', () => {
        expect(F.parseName('20261345_KLKR-KLKR.csv').date).toBeNull();
    });
});

describe('FlightPlotsData.sortRows', () => {
    const r = (name, date, route, durationMs, firstMs) => ({ name, date, route, durationMs, firstMs });
    // the three 14 Nov flights: name order is not flight order
    const rows = [
        r('20261114_KSVH-KLKR.csv', '2026-11-14', 'KSVH → KLKR', 52 * 60000, Date.UTC(2026, 10, 14, 20)),
        r('20261114_KLKR-KSVH.csv', '2026-11-14', 'KLKR → KSVH', 63 * 60000, Date.UTC(2026, 10, 14, 15)),
        r('20261114_KSVH-KSVH.csv', '2026-11-14', 'KSVH → KSVH', 23 * 60000, Date.UTC(2026, 10, 14, 17)),
        r('20261207_KLKR-KLKR.csv', '2026-12-07', 'KLKR → KLKR', 28 * 60000, Date.UTC(2026, 11, 7, 15)),
        r('20260410_1347Z.csv', '2026-04-10', null, null, null),
    ];
    const names = (a) => a.map((x) => x.name);

    it('date, newest first: same-day flights by first time, not by name', () => {
        expect(names(F.sortRows(rows, { key: 'date', dir: 'desc' }))).toEqual([
            '20261207_KLKR-KLKR.csv', '20261114_KSVH-KLKR.csv', '20261114_KSVH-KSVH.csv', '20261114_KLKR-KSVH.csv', '20260410_1347Z.csv']);
    });
    it('date reversed', () => {
        expect(names(F.sortRows(rows, { key: 'date', dir: 'asc' }))).toEqual([
            '20260410_1347Z.csv', '20261114_KLKR-KSVH.csv', '20261114_KSVH-KSVH.csv', '20261114_KSVH-KLKR.csv', '20261207_KLKR-KLKR.csv']);
    });
    it('route: alphabetical; no route last in either direction', () => {
        const asc = names(F.sortRows(rows, { key: 'route', dir: 'asc' }));
        expect(asc).toEqual(['20261207_KLKR-KLKR.csv', '20261114_KLKR-KSVH.csv', '20261114_KSVH-KLKR.csv', '20261114_KSVH-KSVH.csv', '20260410_1347Z.csv']);
        const desc = names(F.sortRows(rows, { key: 'route', dir: 'desc' }));
        expect(desc).toEqual(['20261114_KSVH-KSVH.csv', '20261114_KSVH-KLKR.csv', '20261114_KLKR-KSVH.csv', '20261207_KLKR-KLKR.csv', '20260410_1347Z.csv']);
    });
    it('duration: longest first, unknown last; reversed', () => {
        expect(names(F.sortRows(rows, { key: 'duration', dir: 'desc' }))).toEqual([
            '20261114_KLKR-KSVH.csv', '20261114_KSVH-KLKR.csv', '20261207_KLKR-KLKR.csv', '20261114_KSVH-KSVH.csv', '20260410_1347Z.csv']);
        expect(names(F.sortRows(rows, { key: 'duration', dir: 'asc' }))).toEqual([
            '20261114_KSVH-KSVH.csv', '20261207_KLKR-KLKR.csv', '20261114_KSVH-KLKR.csv', '20261114_KLKR-KSVH.csv', '20260410_1347Z.csv']);
    });
    it('returns a new array and leaves the input alone', () => {
        const copy = rows.slice();
        const out = F.sortRows(rows, { key: 'date', dir: 'desc' });
        expect(out).not.toBe(rows);
        expect(rows).toEqual(copy);
    });
});

describe('FlightPlotsData.loadSort / saveSort', () => {
    it('default is date, newest first', () => {
        expect(F.SORT_KEY).toBe('flytab_plot_list_sort');
        expect(F.loadSort()).toEqual({ key: 'date', dir: 'desc' });
    });
    it.each(['garbage', '{"key":"size","dir":"asc"}', '{"key":"route","dir":"up"}', 'null', '[1]'])('garbage %s gives the default', (raw) => {
        localStorage.setItem(F.SORT_KEY, raw);
        expect(F.loadSort()).toEqual({ key: 'date', dir: 'desc' });
    });
    it('round-trips a valid sort; saveSort ignores an invalid one', () => {
        F.saveSort({ key: 'route', dir: 'asc' });
        expect(F.loadSort()).toEqual({ key: 'route', dir: 'asc' });
        F.saveSort({ key: 'size', dir: 'asc' });
        expect(F.loadSort()).toEqual({ key: 'route', dir: 'asc' });
    });
});

describe('FlightPlotsData.color (visual system palette)', () => {
    it('cylinders 1-4 are blue, orange, teal, pink for CHT and EGT', () => {
        const want = ['#1b64be', '#d4570f', '#008a6e', '#e05a9e'];
        for (let i = 1; i <= 4; i++) {
            expect(F.color('CHT ' + i)).toBe(want[i - 1]);
            expect(F.color('EGT ' + i, 'yRight', 3)).toBe(want[i - 1]);
        }
    });
    it('the first other reading is charcoal on the left axis, slate on the right', () => {
        expect(F.color('RPM')).toBe('#15181d');
        expect(F.color('RPM', 'yLeft', 0)).toBe('#15181d');
        expect(F.color('MP', 'yRight', 0)).toBe('#7c8796');
    });
    it('further readings use the stable hash palette', () => {
        expect(F.color('RPM', 'yLeft', 1)).toBe(F.color('RPM', 'yRight', 2));
        expect(F.color('RPM', 'yLeft', 1)).not.toBe('#15181d');
        expect(F.color('__proto__', 'yLeft', 1)).toMatch(/^#[0-9a-f]{6}$/);
    });
    it('every series colour is at least 3:1 on white (WCAG non-text contrast)', () => {
        const seen = new Set();
        for (const n of ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4']) seen.add(F.color(n));
        for (let i = 0; i < 400; i++) for (const ax of ['yLeft', 'yRight']) for (const k of [0, 1, 2]) seen.add(F.color('r' + i, ax, k));
        for (const c of seen) expect(contrastOnWhite(c), c).toBeGreaterThanOrEqual(3);
    });
});

// ---------------------------------------------------------------- list screen

function makeList(opts = {}) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onOpen = vi.fn(), onMaintenance = vi.fn();
    const list = new FlightPlotsList(host, { onOpen, onMaintenance, ...opts });
    return { host, list, onOpen, onMaintenance };
}
const rowsOf = (host) => [...host.querySelectorAll('.fp-row')];
const MI = { model: ZERO_MODEL, airborne: 12, reason: null };

// Table and trend labels depend on the current year: pin the clock (Date only; timers stay real).
const pinDate = () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.UTC(2026, 11, 13, 12)); });
    afterEach(() => { vi.useRealTimers(); });
};

describe('FlightPlotsList table', () => {
    pinDate();
    it('columns Date | Route | Duration | Marks; date bold with muted weekday; route with arrow; h:mm', () => {
        const { host, list } = makeList();
        list.render([entry('20261207_KLKR-KLKR.csv')], [rec('20261207_KLKR-KLKR.csv')], MI, []);
        const heads = [...host.querySelectorAll('.fp-th')].map((h) => h.textContent.replace(/[▾▴]/g, '').trim());
        expect(heads).toEqual(['Date', 'Route', 'Duration', 'Marks']);
        const [r] = rowsOf(host);
        expect(r.querySelector('.fp-date b').textContent).toBe('7 Dec');
        expect(r.querySelector('.fp-weekday').textContent).toBe('Mon');
        expect(r.querySelector('.fp-route').textContent).toBe('KLKR→KLKR');
        expect(r.querySelector('.fp-arrow').textContent).toBe('→');
        expect(r.querySelector('.fp-dur').textContent).toBe('0:28');
    });

    it('year shown only when not the current year', () => {
        vi.setSystemTime(Date.UTC(2027, 0, 5));
        const { host, list } = makeList();
        list.render([entry('20261207_KLKR-KLKR.csv')], [], null, []);
        expect(host.querySelector('.fp-date b').textContent).toBe('7 Dec 2026');
    });

    it('no route in the name; duration "—" before the file is cached', () => {
        const { host, list } = makeList();
        list.render([entry('20260410_1347Z.csv')], [], null, []);
        const [r] = rowsOf(host);
        expect(r.querySelector('.fp-route').textContent).toBe('No route in file name');
        expect(r.querySelector('.fp-dur').textContent).toBe('—');
        expect(r.querySelector('.fp-marks').textContent).toBe('—');
    });

    it('a hostile name is not listed and nothing file-derived becomes markup', () => {
        const { host, list } = makeList();
        const evil = ['<img src=x onerror=alert(1)>.csv', '20261207_<img src=x onerror=alert(1)>.csv', '20261207_A<b>B-C.csv'];
        list.render([entry('20261207_KLKR-KLKR.csv'), ...evil.map((n) => entry(n))], [], null,
            [{ date: '2026-12-01', text: '<img src=x onerror=alert(1)>' }]);
        expect(host.querySelector('img')).toBeNull();
        expect(host.querySelector('b:not(.fp-date-b)')).toBeNull();
        expect(rowsOf(host).map((r) => r.dataset.name)).toEqual(['20261207_KLKR-KLKR.csv']);
    });

    it('a route-like name with odd text still shows only as text', () => {
        const { host, list } = makeList();
        list.render([entry('20261207_IMG-ONERROR.csv')], [], null, []);
        expect(host.querySelector('.fp-route').textContent).toBe('IMG→ONERROR');
        expect(host.querySelector('img')).toBeNull();
    });

    it('duplicates are hidden (same size, first and last time; the route name wins)', () => {
        const { host, list } = makeList();
        const a = rec('20261207_1500Z.csv'), b = rec('20261207_KLKR-KLKR.csv'), c = rec('20261203_KLKR-KLKR.csv', { first: T0 - 4 * DAY });
        list.render([a, b, c].map((x) => entry(x.name)), [a, b, c], MI, []);
        expect(rowsOf(host).map((r) => r.dataset.name)).toEqual(['20261207_KLKR-KLKR.csv', '20261203_KLKR-KLKR.csv']);
    });

    it('recordings with no engine data are not listed: one muted line under the table counts them (R20)', () => {
        const { host, list } = makeList();
        const ok = rec('20261207_KLKR-KLKR.csv');
        const nd = (name, size) => rec(name, { size, error: 'no data', first: null, durMs: 0 });
        const empties = [nd('20261027_1449Z.csv', 405), nd('20261018_KN52-KN52_3.csv', 18133), nd('20260529_2249Z.csv', 18298)];
        list.render([ok, ...empties].map((r) => entry(r.name, r.size)), [ok, ...empties], MI, []);
        expect(rowsOf(host).map((r) => r.dataset.name)).toEqual([ok.name]);
        const note = host.querySelector('.fp-nodata');
        expect(note.textContent).toBe('3 recordings have no engine data (not shown)');
        expect(note.hidden).toBe(false);
        expect(note.closest('.fp-table')).not.toBeNull();
        expect(host.querySelector('.fp-tbody').contains(note)).toBe(false);   // under the table, not a row
        // singular
        list.render([ok, empties[0]].map((r) => entry(r.name, r.size)), [ok, empties[0]], MI, []);
        expect(note.textContent).toBe('1 recording has no engine data (not shown)');
        // none: no line
        list.render([entry(ok.name)], [ok], MI, []);
        expect(note.hidden).toBe(true);
        expect(note.textContent).toBe('');
    });

    it('five header-only start attempts of one day (same size) count as five', () => {
        const { host, list } = makeList();
        const five = ['1449Z', '1451Z', '1453Z', '1455Z', '1458Z'].map((t) => rec(`20261027_${t}.csv`, { size: 405, error: 'no data' }));
        list.render(five.map((r) => entry(r.name, 405)), five, MI, []);
        expect(host.querySelector('.fp-nodata').textContent).toBe('5 recordings have no engine data (not shown)');
    });

    it('two route-named no-data files of one size and date count as two', () => {
        const { host, list } = makeList();
        const a = rec('20261018_KN52-KN52.csv', { size: 50, error: 'no data' }), b = rec('20261018_KN52-KN52_2.csv', { size: 50, error: 'no data' });
        list.render([a, b].map((r) => entry(r.name, 50)), [a, b], MI, []);
        expect(host.querySelector('.fp-nodata').textContent).toBe('2 recordings have no engine data (not shown)');
    });

    it('a no-data copy (same size and date, route name) counts once', () => {
        const { host, list } = makeList();
        const a = rec('20261018_2225Z.csv', { size: 19856, error: 'no data' }), b = rec('20261018_KN52-20NR.csv', { size: 19856, error: 'no data' });
        list.render([a, b].map((r) => entry(r.name, r.size)), [a, b], MI, []);
        expect(rowsOf(host)).toHaveLength(0);
        expect(host.querySelector('.fp-nodata').textContent).toBe('1 recording has no engine data (not shown)');
    });

    it('another unreadable file keeps its "Couldn\'t read file" row, once per copy pair', () => {
        const { host, list } = makeList();
        const a = rec('20261018_2225Z.csv', { size: 99, error: 'too many rows' }), b = rec('20261018_KN52-20NR.csv', { size: 99, error: 'too many rows' });
        list.render([a, b].map((r) => entry(r.name, r.size)), [a, b], MI, []);
        const rows = rowsOf(host);
        expect(rows.map((r) => r.dataset.name)).toEqual([b.name]);
        expect(rows[0].querySelector('.fp-marks').textContent).toBe('Couldn\'t read file');
        expect(host.querySelector('.fp-nodata').hidden).toBe(true);
    });

    it('the no-data line goes while a message replaces the table', () => {
        const { host, list } = makeList();
        const nd = rec('20261027_1449Z.csv', { size: 405, error: 'no data' });
        list.render([entry(nd.name, 405)], [nd], MI, []);
        expect(host.querySelector('.fp-nodata').hidden).toBe(false);
        expect(host.querySelector('.fp-empty').textContent).toBe('No recorded flights');
        list.setMessage('Loading…');
        expect(host.querySelector('.fp-nodata').hidden).toBe(true);
    });

    it('"Ground run" for a file that is not airborne', () => {
        const { host, list } = makeList();
        const g = rec('20261203_KLKR-KLKR.csv', { airborne: false, durMs: 4 * 60000 });
        list.render([entry(g.name)], [g], MI, []);
        expect(host.querySelector('.fp-marks').textContent).toBe('Ground run');
        expect(host.querySelector('.fp-dur').textContent).toBe('0:04');
    });

    it('counts for another model are greyed; current ones are not', () => {
        const { host, list } = makeList();
        const cur = rec('20261207_KLKR-KLKR.csv', { marks: { modelId: 'm1', count: 3 } });
        const old = rec('20261203_KLKR-KLKR.csv', { first: T0 - 4 * DAY, marks: { modelId: 'old', count: 1 } });
        list.render([entry(cur.name), entry(old.name)], [cur, old], MI, []);
        const [r1, r2] = rowsOf(host);
        expect(r1.querySelector('.fp-marks').textContent).toBe('3');
        expect(r1.querySelector('.fp-marks').classList.contains('fp-stale')).toBe(false);
        expect(r2.querySelector('.fp-marks').textContent).toBe('1');
        expect(r2.querySelector('.fp-marks').classList.contains('fp-stale')).toBe(true);
    });

    it('with no model the marks compare against "none"', () => {
        const { host, list } = makeList();
        const r = rec('20261207_KLKR-KLKR.csv', { marks: { modelId: 'none', count: 2 } });
        list.render([entry(r.name)], [r], { model: null, airborne: 1, reason: 'few' }, []);
        expect(host.querySelector('.fp-marks').classList.contains('fp-stale')).toBe(false);
    });

    it('a row tap opens that flight', () => {
        const { host, list, onOpen } = makeList();
        list.render([entry('20261207_KLKR-KLKR.csv')], [], null, []);
        click(rowsOf(host)[0]);
        expect(onOpen).toHaveBeenCalledWith('20261207_KLKR-KLKR.csv');
    });

    it('header tap sorts, a second tap reverses, and the sort is saved', () => {
        const { host, list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv', { durMs: 28 * 60000 });
        const b = rec('20261114_KSVH-KAFP.csv', { first: T0 - 23 * DAY, durMs: 63 * 60000 });
        list.render([entry(a.name), entry(b.name)], [a, b], MI, []);
        const names = () => rowsOf(host).map((r) => r.dataset.name);
        const th = (k) => host.querySelector(`.fp-th[data-key="${k}"]`);
        expect(names()).toEqual([a.name, b.name]);
        click(th('date'));
        expect(names()).toEqual([b.name, a.name]);
        expect(JSON.parse(localStorage.getItem('flytab_plot_list_sort'))).toEqual({ key: 'date', dir: 'asc' });
        click(th('duration'));
        expect(names()).toEqual([b.name, a.name]);
        click(th('duration'));
        expect(names()).toEqual([a.name, b.name]);
        click(th('route'));
        expect(names()).toEqual([a.name, b.name]);
        expect(F.loadSort()).toEqual({ key: 'route', dir: 'asc' });
        expect(th('route').classList.contains('fp-sorted')).toBe(true);
        const { host: h2, list: l2 } = makeList();     // a new list starts from the saved sort
        l2.render([entry(a.name), entry(b.name)], [a, b], MI, []);
        expect(rowsOf(h2).map((r) => r.dataset.name)).toEqual([a.name, b.name]);
        expect(h2.querySelector('.fp-th[data-key="route"]').classList.contains('fp-sorted')).toBe(true);
    });

    it('progress reads "Learning normal: 42 of 153" and clears', () => {
        const { host, list } = makeList();
        list.render([entry('20261207_KLKR-KLKR.csv')], [], null, []);
        list.setProgress(42, 153);
        expect(host.textContent).toContain('Learning normal: 42 of 153');
        list.setProgress(null);
        expect(host.textContent).not.toContain('Learning normal: 42');
    });

    it('Maintenance log button calls onMaintenance', () => {
        const { list, onMaintenance } = makeList();
        expect(list.maintenanceButton.textContent).toBe('Maintenance log');
        click(list.maintenanceButton);
        expect(onMaintenance).toHaveBeenCalledTimes(1);
    });
});

// ---------------------------------------------------------------- trend panel

function nine() {
    return Array.from({ length: 9 }, (_, k) => rec(`202611${String(10 + k)}_KLKR-KLKR.csv`, { first: T0 - (20 - k) * DAY }));
}

describe('FlightPlotsList trend', () => {
    pinDate();
    it('9 airborne flights: "Not enough flights yet to learn normal (9 of 10)"', () => {
        const { host, list } = makeList();
        const recs = nine();
        const mi = FlightNormalCache.model(recs);
        expect(mi).toMatchObject({ model: null, airborne: 9, reason: 'few' });
        list.render(recs.map((r) => entry(r.name)), recs, mi, []);
        expect(host.querySelector('.fp-trend-msg').textContent).toBe('Not enough flights yet to learn normal (9 of 10)');
        expect(StubChart.instances).toHaveLength(0);
    });

    it('a failed fit or no cache: "Couldn\'t learn normal from these flights"', () => {
        for (const reason of ['singular', 'nocache']) {
            const { host, list } = makeList();
            list.render([entry('20261207_KLKR-KLKR.csv')], [], { model: null, airborne: 0, reason }, []);
            expect(host.querySelector('.fp-trend-msg').textContent).toBe('Couldn\'t learn normal from these flights');
        }
    });

    it('a minute of cruise is time, not rows: at 0.5 Hz 30 rows count, 29 do not', () => {
        const { list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv', { cruiseN: 30, stepMs: 2000, diffs: [5, 5, 5, 5, 5, 5, 5, 5] });
        const b = rec('20261203_KLKR-KLKR.csv', { first: T0 - 4 * DAY, cruiseN: 29, stepMs: 2000, diffs: [9, 9, 9, 9, 9, 9, 9, 9] });
        const c = rec('20261201_KLKR-KLKR.csv', { first: T0 - 6 * DAY, cruiseN: 60, stepMs: 1000, diffs: [7, 7, 7, 7, 7, 7, 7, 7] });
        list.render([entry(a.name), entry(b.name), entry(c.name)], [a, b, c], MI, []);
        const xs = StubChart.instances.at(-1).data.datasets[0].data.map((p) => p.x).sort();
        expect(xs).toEqual([T0 - 6 * DAY, T0]);
    });

    it('a 0.5 Hz recording with 70 s of cruise (35 rows) is in the trend', () => {
        // 2 s rows: 600 s at 90 kt, 70 s at 120 kt (cruise), then 90 kt again; steady RPM and altitude
        const n = 500, times = Array.from({ length: n }, (_, i) => T0 + i * 2000);
        const val = {
            'MP': (i) => 23 + Math.sin(i / 7), 'RPM': (i) => 2400 + 20 * Math.sin(i / 5), 'Fuel Flow': (i) => 8 + 0.3 * Math.sin(i / 9),
            'altitude_ft': () => 5000, 'Carb Temp': (i) => 60 + Math.sin(i / 11),
            'speed_kts': (i) => (i >= 300 && i < 335 ? 120 : 90),
            'CHT 1': () => 350, 'CHT 2': () => 340, 'CHT 3': () => 330, 'CHT 4': () => 345,
            'EGT 1': () => 1400, 'EGT 2': () => 1390, 'EGT 3': () => 1380, 'EGT 4': () => 1410,
            'Oil Temp': () => 190, 'Oil Pressure': () => 70,
        };
        const columns = Object.create(null);
        for (const [k, f] of Object.entries(val)) columns[k] = Float64Array.from({ length: n }, (_, i) => f(i));
        const text = { Operating_Condition: Array.from({ length: n }, () => 'LEAN') };   // ruling R19
        const s = FN.summarize({ times, columns, text });
        expect(s.rowStepMs).toBe(2000);
        expect(s.cruise.n).toBe(35);
        const r = { ...rec('20261207_KLKR-KLKR.csv'), ...s, size: 1000, modified: 1, error: null };
        const { list } = makeList();
        list.render([entry(r.name)], [r], MI, []);
        expect(StubChart.instances.at(-1).data.datasets[0].data).toEqual([{ x: T0, y: 350 }]);
    });

    it('a scatter of meanDiff on cruise sums, one dataset per cylinder; short cruise left out', () => {
        const { host, list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv', { diffs: [5, -3, 2, 1, 40, 30, 20, 10] });
        const b = rec('20261203_KLKR-KLKR.csv', { first: T0 - 4 * DAY, cruiseN: 59, diffs: [9, 9, 9, 9, 9, 9, 9, 9] });
        list.render([entry(a.name), entry(b.name)], [a, b], MI, []);
        expect(StubChart.instances).toHaveLength(1);
        const c = StubChart.instances[0];
        expect(c.config.type).toBe('scatter');
        expect(c.options.events).toEqual([]);
        expect(c.data.datasets.map((d) => d.data)).toEqual([[{ x: T0, y: 5 }], [{ x: T0, y: -3 }], [{ x: T0, y: 2 }], [{ x: T0, y: 1 }]]);
        expect(c.data.datasets.map((d) => d.backgroundColor)).toEqual(['#1b64be', '#d4570f', '#008a6e', '#e05a9e']);
        for (const d of c.data.datasets) {
            expect(d.pointRadius).toBe(5);                // 10 px dots
            expect(d.borderColor).toBe('#ffffff');        // white ring
        }
        expect(c.options.scales.y.min).toBe(-30);
        expect(c.options.scales.y.max).toBe(30);
        expect(host.querySelector('.fp-trend-name').textContent).toBe('CHT in cruise, compared with normal');
        list.setMetric('egt');
        const e = StubChart.instances.at(-1);
        expect(e.data.datasets.map((d) => d.data[0].y)).toEqual([40, 30, 20, 10]);
        expect(e.options.scales.y.max).toBeGreaterThanOrEqual(40);   // widened to fit
        expect(e.options.scales.y.min).toBe(-e.options.scales.y.max);
        expect(host.querySelector('.fp-trend-name').textContent).toBe('EGT in cruise, compared with normal');
        expect(host.querySelector('.fp-seg .fp-on').textContent).toBe('EGT');
    });

    it('the CHT | EGT control switches the metric', () => {
        const { host, list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv', { diffs: [5, -3, 2, 1, 40, 30, 20, 10] });
        list.render([entry(a.name)], [a], MI, []);
        click([...host.querySelectorAll('.fp-seg button')].find((b) => b.textContent === 'EGT'));
        expect(StubChart.instances.at(-1).data.datasets[0].data[0].y).toBe(40);
        expect(StubChart.instances[0].destroyed).toBe(true);
    });

    function chartWithScales(list, host) {
        const c = StubChart.instances.at(-1);
        c.chartArea = { left: 58, right: 1300, top: 0, bottom: 300 };
        const x0 = c.options.scales.x.min, x1 = c.options.scales.x.max;
        c.scales = {
            x: { getPixelForValue: (v) => 58 + (v - x0) / (x1 - x0) * 1242 },
            y: { getPixelForValue: (v) => 150 - v * 5 },
        };
        return c;
    }
    const tapAt = (el, x, y) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
    const touch = (el, type, x, y) => {
        const e = new Event(type, { bubbles: true, cancelable: true });
        const t = [{ clientX: x, clientY: y }];
        Object.assign(e, { touches: type === 'touchstart' ? t : [], changedTouches: t });
        el.dispatchEvent(e);
    };

    it('a tap on a dot opens that flight; the cylinders sit -6/-2/+2/+6 px apart; a tap far from any dot does nothing', () => {
        const { host, list, onOpen } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv', { diffs: [5, -3, 2, 1, 0, 0, 0, 0] });
        const b = rec('20261020_KLKR-KORL.csv', { first: T0 - 48 * DAY, diffs: [-10, -12, -14, -16, 0, 0, 0, 0] });
        list.render([entry(a.name), entry(b.name)], [a, b], MI, []);
        const c = chartWithScales(list, host);
        const canvas = host.querySelector('canvas.fp-trend-canvas');
        const bx = c.scales.x.getPixelForValue(b.firstMs) + 2, by = c.scales.y.getPixelForValue(-14);   // cylinder 3 of b
        tapAt(canvas, bx, by);
        expect(onOpen).toHaveBeenCalledWith(b.name);
        onOpen.mockClear();
        tapAt(canvas, 700, 20);
        expect(onOpen).not.toHaveBeenCalled();
        const ax = c.scales.x.getPixelForValue(a.firstMs), ay = c.scales.y.getPixelForValue(5);
        touch(canvas, 'touchstart', ax, ay); touch(canvas, 'touchend', ax + 30, ay);   // a drag, not a tap
        expect(onOpen).not.toHaveBeenCalled();
        touch(canvas, 'touchstart', ax, ay); touch(canvas, 'touchend', ax, ay);        // a finger tap
        expect(onOpen).toHaveBeenCalledWith(a.name);
        onOpen.mockClear();
        tapAt(canvas, ax, ay);   // the browser's click after that touch is swallowed (wireTap's shared guard)
        expect(onOpen).not.toHaveBeenCalled();
        expect(list._dotAt(ax - 6, ay)).toBe(a.name);                                // cylinder 1 offset
        expect(list._dotAt(ax - 6 + 23, ay)).toBe(a.name);                           // within 24 px
    });

    it('the dot offsets plugin shifts each cylinder by -6/-2/+2/+6 px', () => {
        const { list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv');
        list.render([entry(a.name)], [a], MI, []);
        const c = StubChart.instances.at(-1);
        const plugin = c.config.plugins.find((p) => p.id === 'fpDotOffset');
        const metas = [0, 1, 2, 3].map(() => ({ data: [{ x: 100 }] }));
        plugin.afterDatasetsUpdate({ data: c.data, getDatasetMeta: (i) => metas[i] });
        expect(metas.map((m) => m.data[0].x)).toEqual([94, 98, 102, 106]);
    });

    it('maintenance labels are drawn as text only, right-aligned, stepped down when they would overlap', () => {
        const { host, list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv');
        const b = rec('20260920_KLKR-KLKR.csv', { first: Date.UTC(2026, 8, 20, 15) });
        const maint = [
            { date: '2026-11-14', text: '<b>Plugs</b> to NGK' },
            { date: '2026-11-16', text: 'SureFly <img src=x onerror=alert(1)>' },
            { date: '2026-10-01', text: 'Oil change' },
        ];
        list.render([entry(a.name), entry(b.name)], [a, b], MI, maint);
        expect(host.querySelector('img')).toBeNull();
        expect(host.querySelector('b:not(.fp-date-b)')).toBeNull();
        const c = chartWithScales(list, host);
        const calls = [];
        const ctx = new Proxy({}, {
            get: (t, k) => {
                if (k === 'measureText') return (s) => ({ width: s.length * 7 });
                if (k === 'fillText') return (s, x, y) => calls.push({ s, x, y, align: t.textAlign });
                if (k in t) return t[k];
                return () => {};
            },
            set: (t, k, v) => { t[k] = v; return true; },
        });
        const plugin = c.config.plugins.find((p) => p.id === 'fpMaint');
        plugin.beforeDatasetsDraw({ ctx, chartArea: c.chartArea, scales: c.scales });
        expect(calls.map((k) => k.s).sort()).toEqual(['<b>Plugs</b> to NGK', 'Oil change', 'SureFly <img src=x onerror=alert(1)>']);
        const by = Object.fromEntries(calls.map((k) => [k.s, k]));
        expect(by['<b>Plugs</b> to NGK'].y).not.toBe(by['SureFly <img src=x onerror=alert(1)>'].y);   // 2 days apart: stepped
        expect(by['SureFly <img src=x onerror=alert(1)>'].y).toBeLessThan(by['<b>Plugs</b> to NGK'].y); // the later one on top
        expect(by['Oil change'].y).toBe(Math.min(...calls.map((k) => k.y)));                          // alone: top row
        expect(by['Oil change'].align).toBe('right');
    });

    it('labelRows: a label closer than its width to the next one goes one row down (the later stays on top)', () => {
        expect(FlightPlotsList.labelRows([{ left: 100, right: 200 }, { left: 150, right: 260 }])).toEqual([1, 0]);
        expect(FlightPlotsList.labelRows([{ left: 100, right: 200 }, { left: 210, right: 300 }])).toEqual([0, 0]);
        expect(FlightPlotsList.labelRows([{ left: 100, right: 200 }, { left: 150, right: 260 }, { left: 220, right: 330 }])).toEqual([0, 1, 0]);
    });

    it('x axis is linear ms with date tick labels (no date adapter)', () => {
        const { list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv');
        const b = rec('20260322_KCQW-KLKR.csv', { first: Date.UTC(2026, 2, 22, 15) });
        list.render([entry(a.name), entry(b.name)], [a, b], MI, []);
        const x = StubChart.instances.at(-1).options.scales.x;
        expect(x.type).toBe('linear');
        const scale = { min: x.min, max: x.max, ticks: [] };
        x.afterBuildTicks(scale);
        const labels = scale.ticks.map((t) => x.ticks.callback(t.value));
        expect(labels).toContain('Apr');
        expect(labels).toContain('Dec');
        expect(FlightPlotsList.dateLabel(Date.UTC(2026, 11, 7), false, 2026)).toBe('7 Dec');
        expect(FlightPlotsList.dateLabel(Date.UTC(2025, 11, 7), false, 2026)).toBe('7 Dec 2025');
        expect(FlightPlotsList.dateLabel(Date.UTC(2025, 11, 1), true, 2026)).toBe('Dec 2025');
    });

    it('clear() drops the chart, the rows and the data it was given', () => {
        const { host, list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv');
        list.render([entry(a.name)], [a], MI, [{ date: '2026-12-01', text: 'Oil change' }]);
        list.clear();
        expect(StubChart.instances[0].destroyed).toBe(true);
        expect(host.querySelectorAll('.fp-row')).toHaveLength(0);
        expect(list._records).toEqual([]);
        expect(list._listing).toEqual([]);
        expect(list._maintenance).toEqual([]);
        expect(list._modelInfo).toBeNull();
        expect(list._pts).toEqual([]);
    });

    it('destroy removes the chart and the DOM', () => {
        const { host, list } = makeList();
        const a = rec('20261207_KLKR-KLKR.csv');
        list.render([entry(a.name)], [a], MI, []);
        list.destroy();
        expect(StubChart.instances[0].destroyed).toBe(true);
        expect(host.querySelector('.fp-listview')).toBeNull();
    });
});

// ---------------------------------------------------------------- page pipeline

const pad = (v) => String(v).padStart(2, '0');
/** A simple 1 Hz airborne CSV: n rows from t0, with the Pi's LEAN / PEAK / RICH state (ruling R19). */
function csv(t0, n = 400, speed = 120) {
    const lines = ['date,Zulu_Time,MP,RPM,Fuel Flow,altitude_ft,Carb Temp,speed_kts,CHT 1,CHT 2,CHT 3,CHT 4,EGT 1,EGT 2,EGT 3,EGT 4,Oil Temp,Oil Pressure,Operating_Condition'];
    for (let i = 0; i < n; i++) {
        const d = new Date(t0 + i * 1000);
        lines.push(`${d.toISOString().slice(0, 10)},${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())},`
            + `${22 + (i % 7) / 10},${2300 + (i % 11)},${8 + (i % 5) / 10},${5000 + i},${50 + (i % 3)},${speed + (i % 9)},`
            + `${360 + (i % 4)},${350 + (i % 6)},${355 + (i % 5)},${352 + (i % 3)},1400,1410,1420,1430,190,70,`
            + ['LEAN', 'PEAK', 'RICH'][Math.floor(i / 13) % 3]);
    }
    return lines.join('\n');
}

const delDb = () => new Promise((res) => { const q = indexedDB.deleteDatabase('flytab-flight-normal'); q.onsuccess = q.onerror = q.onblocked = () => res(); });

describe('FlightPlots list pipeline', () => {
    let files, list, gate, fetchMock, fp;
    const ok = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => body });
    const fileCalls = () => fetchMock.mock.calls.map((c) => c[0]).filter((u) => !u.endsWith('/list')).map((u) => decodeURIComponent(u.split('/flights/')[1]));
    const page = () => document.querySelector('.fp-page');
    const rowByName = (n) => [...page().querySelectorAll('.fp-row')].find((r) => r.dataset.name === n);

    beforeEach(async () => {
        await delDb();
        window.app = { flightRecorder: { recording: false, fileName: null } };
        files = {
            '20261205_KLKR-KLKR.csv': csv(Date.UTC(2026, 11, 5, 15)),
            '20261206_KLKR-KLKR.csv': csv(Date.UTC(2026, 11, 6, 15)),
            '20261207_KLKR-KLKR.csv': csv(Date.UTC(2026, 11, 7, 15)),
        };
        list = Object.keys(files).map((n) => ({ name: n, size_bytes: files[n].length, modified_ms: 1 }));
        gate = {};
        fetchMock = vi.fn(async (url) => {
            if (url.endsWith('/flights/list')) return ok(list);
            const name = decodeURIComponent(url.split('/flights/')[1]);
            if (gate[name]) await gate[name].promise;
            return name in files ? ok(files[name]) : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
        });
        globalThis.fetch = fetchMock;
    });
    afterEach(async () => {
        if (fp) { fp.hide(); if (fp._syncing) await fp._syncing.catch(() => {}); if (fp._store) fp._store.close(); }
        fp = null;
        vi.restoreAllMocks();
    });
    const hold = (name) => { let release; const promise = new Promise((r) => { release = r; }); gate[name] = { promise, release }; return release; };
    const waitFor = async (cond, n = 200) => { for (let i = 0; i < n && !cond(); i++) await flush(1); expect(cond()).toBe(true); };

    it('lists, syncs and fills in durations; then the model ("3 of 10") and recount', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect(fileCalls().sort()).toEqual(Object.keys(files).sort());
        expect(rowByName('20261207_KLKR-KLKR.csv').querySelector('.fp-dur').textContent).toBe('0:07');
        expect(page().querySelector('.fp-trend-msg').textContent).toBe('Not enough flights yet to learn normal (3 of 10)');
        expect(fp._records).toHaveLength(3);
        expect(fp._records.every((r) => r.marks && r.marks.modelId === 'none')).toBe(true);
        expect(page().querySelector('.fp-marks.fp-stale')).toBeNull();
        expect(page().textContent).not.toMatch(/Learning normal: \d/);
    });

    it('hide() drops the records, the model and the trend chart', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect(fp._records.length).toBe(3);
        fp.hide();
        expect(fp._records).toEqual([]);
        expect(fp._model).toBeNull();
        expect(fp._modelInfo).toBeNull();
        expect(page().querySelectorAll('.fp-row')).toHaveLength(0);
        expect(StubChart.instances.every((c) => c.destroyed)).toBe(true);
    });

    it('shows stored records at once, before the sync reads a new file, with progress', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        fp.hide();
        files['20261208_KLKR-KLKR.csv'] = csv(Date.UTC(2026, 11, 8, 15));
        files['20261209_KLKR-KLKR.csv'] = csv(Date.UTC(2026, 11, 9, 15));
        list = Object.keys(files).map((n) => ({ name: n, size_bytes: files[n].length, modified_ms: 1 }));
        const release = hold('20261209_KLKR-KLKR.csv');
        fetchMock.mockClear();
        fp.show();
        await waitFor(() => fileCalls().includes('20261209_KLKR-KLKR.csv'));
        expect(rowByName('20261207_KLKR-KLKR.csv').querySelector('.fp-dur').textContent).toBe('0:07');
        expect(rowByName('20261209_KLKR-KLKR.csv').querySelector('.fp-dur').textContent).toBe('—');
        expect(page().textContent).toContain('Learning normal: 1 of 2');
        release();
        await waitFor(() => !fp._syncing);
        expect(rowByName('20261209_KLKR-KLKR.csv').querySelector('.fp-dur').textContent).toBe('0:07');
        expect(fileCalls().filter((n) => n === '20261207_KLKR-KLKR.csv')).toHaveLength(0);   // cached
    });

    it('hide() mid-sync stops further fetchText calls', async () => {
        const release = hold('20261205_KLKR-KLKR.csv');
        fp = new FlightPlots();
        fp.show();
        await waitFor(() => fileCalls().length === 1);
        fp.hide();
        release();
        await waitFor(() => !fp._syncing);
        await flush(5);
        expect(fileCalls()).toEqual(['20261205_KLKR-KLKR.csv']);
    });

    it('open() mid-sync stops the sync too', async () => {
        const release = hold('20261205_KLKR-KLKR.csv');
        fp = new FlightPlots();
        fp.show();
        await waitFor(() => fileCalls().length === 1);
        const opening = fp.open('20261207_KLKR-KLKR.csv');
        release();
        await opening;
        await waitFor(() => !fp._syncing);
        expect(fileCalls()).toEqual(['20261205_KLKR-KLKR.csv', '20261207_KLKR-KLKR.csv']);
    });

    it('only one sync at a time: show() again while syncing reads each file once', async () => {
        const release = hold('20261205_KLKR-KLKR.csv');
        fp = new FlightPlots();
        fp.show();
        await waitFor(() => fileCalls().length === 1);
        fp.hide();
        fp.show();
        await flush(5);
        release();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        const calls = fileCalls();
        expect(calls.slice().sort()).toEqual(Object.keys(files).sort());
    });

    it('the file being recorded and traffic logs are not listed or read', async () => {
        files['20261208_1500Z.csv'] = csv(Date.UTC(2026, 11, 8, 15));
        files['20261208_1500Z_traffic.csv'] = 'x';
        list = Object.keys(files).map((n) => ({ name: n, size_bytes: files[n].length, modified_ms: 1 }));
        window.app.flightRecorder = { recording: true, fileName: '20261208_1500Z.csv' };
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect([...page().querySelectorAll('.fp-row')].map((r) => r.dataset.name).sort()).toEqual(Object.keys(files).filter((n) => /KLKR/.test(n)).sort());
        expect(fileCalls()).not.toContain('20261208_1500Z.csv');
        expect(fileCalls()).not.toContain('20261208_1500Z_traffic.csv');
    });

    it('a Savvy export (*_savvy.csv) is not listed, read or counted as no data', async () => {
        files['20260427_2116Z_savvy.csv'] = '#airframe_info, log_version="1.00"\n#yyy-mm-dd, hh:mm:ss\n';
        files['20260427_2116Z_SAVVY.csv'] = 'x';
        list = Object.keys(files).map((n) => ({ name: n, size_bytes: files[n].length, modified_ms: 1 }));
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        const rows = [...page().querySelectorAll('.fp-row')].map((r) => r.dataset.name);
        expect(rows.some((n) => /savvy/i.test(n))).toBe(false);
        expect(fileCalls().some((n) => /savvy/i.test(n))).toBe(false);
        expect(page().textContent).not.toMatch(/no engine data/);
    });

    it('a failed listing shows a message and never syncs', async () => {
        const spy = vi.spyOn(FlightNormalCache.prototype, 'sync');
        globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, headers: { get: () => null } }));
        fp = new FlightPlots();
        await fp.show(); await flush(5);
        expect(page().textContent).toContain('Couldn\'t load the flight list');
        expect(page().textContent).not.toContain('Learning normal');
        expect(spy).not.toHaveBeenCalled();
    });

    it('a maintenance save after a failed listing keeps "Couldn\'t load the flight list"', async () => {
        globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, headers: { get: () => null } }));
        fp = new FlightPlots();
        await fp.show(); await flush(5);
        expect(page().textContent).toContain('Couldn\'t load the flight list');
        click(page().querySelector('.fp-maint-btn'));
        const view = page().querySelector('.fp-maint-view');
        view.querySelector('.fp-maint-date').value = '2026-12-01';
        view.querySelector('.fp-maint-text').value = 'Oil change';
        click(view.querySelector('.fp-maint-save'));
        expect(fp._maintenance).toEqual([{ date: '2026-12-01', text: 'Oil change' }]);
        expect(page().querySelector('.fp-empty').textContent).toBe('Couldn\'t load the flight list');
        expect(page().textContent).not.toContain('No recorded flights');
    });

    it('a maintenance save after a failed listing on a later visit does not bring back the old list', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        fp.hide();
        globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, headers: { get: () => null } }));
        await fp.show(); await flush(5);
        expect(page().querySelectorAll('.fp-row')).toHaveLength(0);
        click(page().querySelector('.fp-maint-btn'));
        const view = page().querySelector('.fp-maint-view');
        view.querySelector('.fp-maint-date').value = '2026-12-01';
        view.querySelector('.fp-maint-text').value = 'Oil change';
        click(view.querySelector('.fp-maint-save'));
        expect(page().querySelectorAll('.fp-row')).toHaveLength(0);
        expect(page().querySelector('.fp-empty').textContent).toBe('Couldn\'t load the flight list');
        // the next good listing clears the message
        globalThis.fetch = fetchMock;
        fp.hide();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect(page().querySelectorAll('.fp-row')).toHaveLength(3);
    });

    it('hide() closes the IndexedDB connection; show() after it opens a new one and reads nothing again', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        const s1 = fp._store;
        expect(s1._db).not.toBeNull();
        fp.hide();
        expect(fp._store).toBeNull();
        expect(s1._db).toBeNull();
        const before = fileCalls().length;
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect(fp._store).not.toBeNull();
        expect(fp._store).not.toBe(s1);
        expect(fp._records).toHaveLength(3);
        expect(fileCalls().length).toBe(before);     // the cache survived: no file read again
    });

    it('a store still opening when the page is hidden is closed when it opens', async () => {
        const opened = [];
        const origOpen = FlightNormalStore.prototype.open;
        vi.spyOn(FlightNormalStore.prototype, 'open').mockImplementation(function () { opened.push(this); return origOpen.call(this); });
        fp = new FlightPlots();
        fp.show();
        await waitFor(() => opened.length === 1);
        fp.hide();
        await flush(20);
        expect(fp._store).toBeNull();
        expect(opened[0]._db).toBeNull();
    });

    it('a failed listing on a later visit leaves no "Learning normal" in the trend', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        fp.hide();
        globalThis.fetch = vi.fn(async () => ({ ok: false, status: 500, headers: { get: () => null } }));
        await fp.show(); await flush(5);
        expect(page().textContent).toContain('Couldn\'t load the flight list');
        expect(page().querySelector('.fp-trend-msg').textContent).toBe('');
    });

    it('no indexedDB: the list still renders (durations "—") and the trend says it couldn\'t learn', async () => {
        const saved = globalThis.indexedDB;
        delete globalThis.indexedDB;
        try {
            fp = new FlightPlots();
            await fp.show();
            await waitFor(() => fp._modelInfo && !fp._syncing);
            expect(page().querySelectorAll('.fp-row')).toHaveLength(3);
            expect([...page().querySelectorAll('.fp-dur')].every((d) => d.textContent === '—')).toBe(true);
            expect([...page().querySelectorAll('.fp-marks')].every((d) => d.textContent === '—')).toBe(true);
            expect(page().querySelector('.fp-trend-msg').textContent).toBe('Couldn\'t learn normal from these flights');
            expect(fileCalls()).toEqual([]);
        } finally { globalThis.indexedDB = saved; }
    });

    it('a VersionError (older APK over newer) deletes the database and retries once', async () => {
        await new Promise((res, rej) => {
            const q = indexedDB.open('flytab-flight-normal', 99);
            q.onsuccess = () => { q.result.close(); res(); };
            q.onerror = () => rej(q.error);
        });
        const del = vi.spyOn(indexedDB, 'deleteDatabase');
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect(del).toHaveBeenCalledWith('flytab-flight-normal');
        expect(fp._store).not.toBeNull();
        expect(fp._records).toHaveLength(3);
    });

    it('any other open failure runs without the cache', async () => {
        const del = vi.spyOn(indexedDB, 'deleteDatabase');
        vi.spyOn(indexedDB, 'open').mockImplementation(() => { throw new Error('boom'); });
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        expect(del).not.toHaveBeenCalled();
        expect(page().querySelectorAll('.fp-row')).toHaveLength(3);
        expect(page().querySelector('.fp-trend-msg').textContent).toBe('Couldn\'t learn normal from these flights');
    });

    it('Maintenance log opens the editor over the list; Done closes it and the trend gets the new entry', async () => {
        fp = new FlightPlots();
        await fp.show();
        await waitFor(() => fp._modelInfo && !fp._syncing);
        click(page().querySelector('.fp-maint-btn'));
        const view = page().querySelector('.fp-maint-view');
        expect(view).not.toBeNull();
        expect(view.querySelector('.fp-maint-title').textContent).toBe('Maintenance log');
        view.querySelector('.fp-maint-date').value = '2026-12-01';
        view.querySelector('.fp-maint-text').value = 'Oil change';
        click(view.querySelector('.fp-maint-save'));
        expect(fp._maintenance).toEqual([{ date: '2026-12-01', text: 'Oil change' }]);
        click(view.querySelector('.fp-maint-done'));
        expect(page().querySelector('.fp-maint-view')).toBeNull();
    });

    it('the title bar reads "Flight data" with Maintenance log and ✕ in the list view', async () => {
        fp = new FlightPlots();
        await fp.show();
        const head = page().querySelector('.logbook-header');
        expect(head.querySelector('.fp-title').textContent).toBe('Flight data');
        expect(head.querySelector('.fp-maint-btn').style.display).toBe('');
        expect(head.querySelector('.fp-close')).not.toBeNull();
        await fp.open('20261207_KLKR-KLKR.csv');
        expect(head.querySelector('.fp-maint-btn').style.display).toBe('none');
    });
});

describe('FlightNormalCache.sync guards and store versionchange (rulings 1, 2)', () => {
    it('sync throws a TypeError and deletes nothing when the listing is not an array', async () => {
        await delDb();
        const store = new FlightNormalStore();
        await store.open();
        await store.put(rec('20261207_KLKR-KLKR.csv'));
        const cache = new FlightNormalCache(store, async () => '');
        for (const bad of [null, undefined, {}, 'x']) {
            await expect(cache.sync(bad)).rejects.toThrow(TypeError);
            await expect(cache.sync(bad)).rejects.toThrow('listing must be an array');
        }
        expect((await store.getAll()).map((r) => r.name)).toEqual(['20261207_KLKR-KLKR.csv']);
        store.close();
    });

    it('open() closes its connection on versionchange, so a delete is not blocked', async () => {
        await delDb();
        const store = new FlightNormalStore();
        await store.open();
        expect(typeof store._db.onversionchange).toBe('function');
        const blocked = vi.fn();
        await new Promise((res) => {
            const q = indexedDB.deleteDatabase('flytab-flight-normal');
            q.onblocked = blocked;
            q.onsuccess = q.onerror = () => res();
        });
        expect(blocked).not.toHaveBeenCalled();
    });
});
