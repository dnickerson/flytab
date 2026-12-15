/**
 * Flight Data, one flight: the overview strip (web/cockpit/flight-plots-overview.js) and the
 * plot view's title bar (web/cockpit/flight-plots.js). Built to the approved mockup
 * docs/superpowers/specs/assets/2026-12-13-flight-data/flight.png (Task 9; local only, git-ignored,
 * ruling R17: nothing here reads it, so the tests run without it).
 * jsdom has no canvas: drawing goes to a recording stub context, and the strip's width is
 * given by stubbing clientWidth.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
const FlightPlotsData = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
const FlightAttention = globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')());
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')());
globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
const FlightPlotsOverview = globalThis.FlightPlotsOverview = load('web/cockpit/flight-plots-overview.js', 'FlightPlotsOverview');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');

const MIN = 60000;
const T0 = Date.UTC(2026, 9, 22, 14, 0, 0);

/** A 2d context that records every call; measureText is 7 px per character. */
function stubContext() {
    const calls = [];
    const state = {};
    const ctx = new Proxy(state, {
        get(t, k) {
            if (k === 'calls') return calls;
            if (k === 'measureText') return (s) => ({ width: String(s).length * 7 });
            if (k in t) return t[k];
            return (...a) => { calls.push([k, ...a]); };
        },
        set(t, k, v) { t[k] = v; return true; },
    });
    return ctx;
}

let ctx;
beforeEach(() => {
    ctx = stubContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx);
});
afterEach(() => { vi.restoreAllMocks(); });

// ---- phaseRuns ----

describe('FlightPlotsOverview.phaseRuns', () => {
    /** Rows every 10 s from T0; spec = [[phase, seconds], …]. */
    const rows = (spec) => {
        const times = [], phases = [];
        for (const [p, sec] of spec) for (let s = 0; s < sec; s += 10) { times.push(T0 + times.length * 10000); phases.push(p); }
        return { times, phases };
    };

    it('flicker under 3 min merges: cruise 10 min, descent 40 s, cruise 10 min is one cruise run', () => {
        const { times, phases } = rows([['cruise', 600], ['descent', 40], ['cruise', 600]]);
        expect(FlightPlotsOverview.phaseRuns(times, phases)).toEqual([
            { startMs: times[0], endMs: times[times.length - 1], phase: 'cruise', label: 'Cruise' }]);
    });

    it('blank ml_phase everywhere gives no runs', () => {
        const { times } = rows([['cruise', 600]]);
        expect(FlightPlotsOverview.phaseRuns(times, times.map(() => ''))).toEqual([]);
        expect(FlightPlotsOverview.phaseRuns([], [])).toEqual([]);
    });

    it('hostile phase text is kept as data in label', () => {
        const evil = '<img src=x onerror=alert(1)>';
        const { times, phases } = rows([[evil, 600]]);
        const runs = FlightPlotsOverview.phaseRuns(times, phases);
        expect(runs).toHaveLength(1);
        expect(runs[0].phase).toBe(evil);
        expect(runs[0].label).toBe(evil);
    });

    it('blank rows join the run around them; leading blanks join the first run', () => {
        const { times, phases } = rows([['', 60], ['climb', 300], ['', 120], ['climb', 300]]);
        expect(FlightPlotsOverview.phaseRuns(times, phases)).toEqual([
            { startMs: times[0], endMs: times[times.length - 1], phase: 'climb', label: 'Climb' }]);
    });

    it('a short run merges into the longer neighbour; runs are contiguous', () => {
        const { times, phases } = rows([['climb', 300], ['takeoff', 60], ['cruise', 1200]]);
        const runs = FlightPlotsOverview.phaseRuns(times, phases);
        expect(runs.map((r) => r.phase)).toEqual(['climb', 'cruise']);
        expect(runs[0].endMs).toBe(runs[1].startMs);
        expect(runs[1].startMs).toBe(T0 + 300000);   // takeoff went to cruise, the longer neighbour
        expect(runs[1].endMs).toBe(times[times.length - 1]);
    });

    it('minMs is a parameter', () => {
        const { times, phases } = rows([['climb', 300], ['takeoff', 60], ['cruise', 1200]]);
        expect(FlightPlotsOverview.phaseRuns(times, phases, 30000).map((r) => r.phase)).toEqual(['climb', 'takeoff', 'cruise']);
    });

    it('labels the 12 phases in sentence case (Run-up, Warm-up)', () => {
        const want = { startup: 'Startup', warmup: 'Warm-up', taxi_out: 'Taxi out', runup: 'Run-up', takeoff: 'Takeoff',
            climb: 'Climb', cruise: 'Cruise', descent: 'Descent', approach: 'Approach', landing: 'Landing',
            taxi_in: 'Taxi in', shutdown: 'Shutdown' };
        for (const [p, label] of Object.entries(want)) {
            const { times, phases } = rows([[p, 600]]);
            expect(FlightPlotsOverview.phaseRuns(times, phases)[0].label, p).toBe(label);
        }
        const { times, phases } = rows([['toString', 600]]);
        expect(FlightPlotsOverview.phaseRuns(times, phases)[0].label).toBe('toString');   // not Object.prototype
    });
});

// ---- strip ----

describe('FlightPlotsOverview strip', () => {
    const W = 1140;          // L = 70, R = 1070: the time axis is 1000 px for the 60 min flight
    const times = Array.from({ length: 361 }, (_, i) => T0 + i * 10000);   // 60 min
    const span = 60 * MIN;
    let parent, onRange, ov;
    const made = [];
    afterEach(() => { while (made.length) made.pop().destroy(); });   // no strip left listening to window resize
    const canvas = () => ov.el.querySelector('canvas');
    const ptr = (type, x, y = 50, id = 1) => {
        const e = new Event(type, { bubbles: true });
        Object.assign(e, { pointerId: id, clientX: x, clientY: y });
        canvas().dispatchEvent(e);
    };
    const tap = (x, y = 50) => { ptr('pointerdown', x, y); ptr('pointerup', x, y); };
    const make = () => {
        ov = new FlightPlotsOverview(parent, { onRange });
        made.push(ov);
        Object.defineProperty(canvas(), 'clientWidth', { configurable: true, value: W });
        Object.defineProperty(canvas(), 'clientHeight', { configurable: true, value: 78 });
        ov.setData({ times, alt: Float64Array.from(times, (_, i) => 500 + i * 10), phases: times.map(() => 'cruise'),
            marks: [{ kind: 'pull', startMs: T0 + 30 * MIN, endMs: T0 + 32 * MIN, text: 'CHT 3 22° above the others' },
                { kind: 'limit', startMs: T0 + MIN, endMs: T0 + 2 * MIN, text: 'CHT 1 caution' }],
            events: [{ t: T0 + 5 * MIN, text: 'runup_start' }] });
        ov.setRange({ min: T0, max: T0 + span });
    };
    beforeEach(() => {
        document.body.textContent = '';
        parent = document.createElement('div');
        document.body.appendChild(parent);
        onRange = vi.fn();
        make();
    });

    it('draws on its own canvas, about 78 px tall, devicePixelRatio aware', () => {
        expect(parent.querySelector('.fp-over canvas.fp-over-canvas')).not.toBeNull();
        const was = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
        try {
            ov.setRange({ min: T0, max: T0 + 10 * MIN });
            expect(canvas().width).toBe(W * 2);
            expect(canvas().height).toBe(78 * 2);
            expect(ctx.calls.some((c) => c[0] === 'setTransform' && c[1] === 2 && c[4] === 2)).toBe(true);
        } finally {
            if (was) Object.defineProperty(window, 'devicePixelRatio', was);
            else delete window.devicePixelRatio;
        }
    });

    it('a tap on a marker (within 24 px) zooms to the whole mark plus 5 min either side (R13)', () => {
        tap(70 + 500 + 20, 33);                   // the 30-32 min marker sits at x = 570
        expect(onRange).toHaveBeenCalledTimes(1);
        expect(onRange.mock.calls[0][0]).toEqual({ min: T0 + 25 * MIN, max: T0 + 37 * MIN });
    });

    it('a marker zoom is clamped at the flight ends', () => {
        ov.setRange({ min: T0 + 40 * MIN, max: T0 + 50 * MIN });
        // the 1-2 min marker at x = 86.7 asks for -4 … 7 min; the clamp shifts that window to
        // start at T0, keeping its 11 min span: T0 … T0 + 11 min
        tap(70 + 25, 33);
        expect(onRange.mock.calls[0][0]).toEqual({ min: T0, max: T0 + 11 * MIN });
    });

    // ---- R13: clustered marks ----
    const fills = () => ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
    const setMarks = (marks) => {
        ctx.calls.length = 0;
        ov.setData({ times, alt: null, phases: [], marks, events: [] });
    };
    const mk = (kind, level, startMin, endMin, text, peak = 0) =>
        ({ kind, level, reading: 'CHT 1', startMs: T0 + startMin * MIN, endMs: T0 + endMin * MIN, peak, text });

    it('three marks within 20 px draw one ⚠ with the most severe text (danger) and " +2"', () => {
        setMarks([mk('pull', null, 30, 32, 'CHT 3 22° above the others', 22),     // x 570
            mk('limit', 'caution', 30.5, 33, 'CHT 1 caution', 440),                 // x 578
            mk('limit', 'danger', 31, 34, 'CHT 2 danger', 470)]);                   // x 587
        const t = fills();
        expect(t.filter((x) => x === '!')).toHaveLength(1);
        expect(t).toContain('CHT 2 danger +2');
        expect(t).not.toContain('CHT 3 22° above the others');
        expect(t).not.toContain('CHT 1 caution');
        tap(570, 33);
        expect(onRange.mock.calls[0][0]).toEqual({ min: T0 + 25 * MIN, max: T0 + 39 * MIN });
    });

    it('severity: caution over vs normal over pulling away; ties go to the larger |peak|', () => {
        setMarks([mk('pull', null, 30, 32, 'pull', 40), mk('off', null, 30.2, 32, 'off small', 5),
            mk('off', null, 30.4, 32, 'off big', -30)]);
        expect(fills()).toContain('off big +2');
        setMarks([mk('off', null, 30, 32, 'off', 30), mk('limit', 'caution', 30.4, 32, 'caution', 400)]);
        expect(fills()).toContain('caution +1');
    });

    it('two marks with the same start are one ⚠ whose tap covers both', () => {
        setMarks([mk('pull', null, 30, 31, 'A'), mk('off', null, 30, 33, 'B')]);
        expect(fills().filter((x) => x === '!')).toHaveLength(1);
        expect(fills()).toContain('B +1');
        tap(570, 33);
        expect(onRange.mock.calls[0][0]).toEqual({ min: T0 + 25 * MIN, max: T0 + 38 * MIN });
    });

    it('a long (20 min) mark: the tap shows all of it plus 5 min either side', () => {
        setMarks([mk('limit', 'caution', 20, 40, 'CHT 1 caution')]);
        tap(70 + 1000 / 3, 33);
        expect(onRange.mock.calls[0][0]).toEqual({ min: T0 + 15 * MIN, max: T0 + 45 * MIN });
    });

    it('marks 100 px apart stay separate, each tap zooms to its own mark', () => {
        setMarks([mk('limit', 'caution', 30, 31, 'CHT 1 caution'), mk('pull', null, 36, 37, 'CHT 4 20° below the others')]);
        const t = fills();
        expect(t.filter((x) => x === '!')).toHaveLength(2);
        expect(t).toContain('CHT 4 20° below the others');
        expect(t.some((x) => x.startsWith('CHT 1 ca') || x.startsWith('CHT 1 c'))).toBe(true);   // cut to fit, not overdrawn
        tap(570, 33);
        tap(670, 33);
        expect(onRange.mock.calls.map((c) => c[0])).toEqual([
            { min: T0 + 25 * MIN, max: T0 + 36 * MIN }, { min: T0 + 31 * MIN, max: T0 + 42 * MIN }]);
    });

    it('a resize that brings marks within 32 px merges them', () => {
        setMarks([mk('limit', 'caution', 30, 31, 'A'), mk('limit', 'danger', 33, 34, 'B')]);   // 50 px apart
        expect(fills().filter((x) => x === '!')).toHaveLength(2);
        Object.defineProperty(canvas(), 'clientWidth', { configurable: true, value: 640 });     // 500 px axis: 25 px apart
        ctx.calls.length = 0;
        window.dispatchEvent(new Event('resize'));
        expect(fills().filter((x) => x === '!')).toHaveLength(1);
        expect(fills()).toContain('B +1');
    });

    it('a drag of +100 px that starts inside the frame pans by 100 / width × the whole span', () => {
        ov.setRange({ min: T0 + 10 * MIN, max: T0 + 20 * MIN });   // frame x 236.7 – 403.3
        ptr('pointerdown', 300); ptr('pointermove', 350); ptr('pointermove', 400); ptr('pointerup', 400);
        const last = onRange.mock.calls.at(-1)[0];
        const d = 100 / 1000 * span;
        expect(last.min).toBeCloseTo(T0 + 10 * MIN + d, 6);
        expect(last.max).toBeCloseTo(T0 + 20 * MIN + d, 6);
    });

    it('a pan is clamped at the flight ends', () => {
        ov.setRange({ min: T0 + 45 * MIN, max: T0 + 55 * MIN });   // frame x 820 – 986.7
        ptr('pointerdown', 900); ptr('pointermove', 1100); ptr('pointerup', 1100);
        expect(onRange.mock.calls.at(-1)[0]).toEqual({ min: T0 + 50 * MIN, max: T0 + 60 * MIN });
    });

    it('a drag that starts outside the frame does nothing', () => {
        ov.setRange({ min: T0 + 10 * MIN, max: T0 + 20 * MIN });
        ptr('pointerdown', 800); ptr('pointermove', 900); ptr('pointerup', 900);
        expect(onRange).not.toHaveBeenCalled();
    });

    it('a tap elsewhere centres the frame there', () => {
        ov.setRange({ min: T0 + 10 * MIN, max: T0 + 20 * MIN });
        tap(70 + 750, 65);                        // 45 min, away from both markers
        expect(onRange.mock.calls[0][0]).toEqual({ min: T0 + 40 * MIN, max: T0 + 50 * MIN });
    });

    it('all text is drawn with fillText: phase labels (even hostile ones), marker text and the end times', () => {
        const evil = '<img src=x onerror=alert(1)>';
        ov.setData({ times, alt: null, phases: times.map(() => evil), marks: [], events: [] });
        const texts = ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
        expect(texts).toContain(evil);
        expect(texts).toContain('14:00');
        expect(texts).toContain('15:00');
        expect(parent.querySelector('img')).toBeNull();
        ctx.calls.length = 0;
        make();
        const t2 = ctx.calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
        expect(t2).toContain('CHT 3 22° above the others');
        expect(t2).toContain('Cruise');
    });

    it('no altitude, no phases: still draws the frame and the times, nothing throws', () => {
        expect(() => ov.setData({ times, alt: Float64Array.from(times, () => NaN), phases: times.map(() => ''), marks: [], events: [] })).not.toThrow();
        expect(() => ov.setData({ times, alt: undefined, phases: undefined, marks: undefined, events: undefined })).not.toThrow();
        expect(ctx.calls.some((c) => c[0] === 'strokeRect')).toBe(true);
    });

    it('redraws on resize and destroy() removes its listeners and element', () => {
        ctx.calls.length = 0;
        window.dispatchEvent(new Event('resize'));
        expect(ctx.calls.length).toBeGreaterThan(0);
        const c = canvas();
        ov.destroy();
        expect(parent.querySelector('.fp-over')).toBeNull();
        ctx.calls.length = 0;
        window.dispatchEvent(new Event('resize'));
        expect(ctx.calls).toHaveLength(0);
        const e1 = new Event('pointerdown'); Object.assign(e1, { pointerId: 1, clientX: 600, clientY: 33 });
        const e2 = new Event('pointerup'); Object.assign(e2, { pointerId: 1, clientX: 600, clientY: 33 });
        c.dispatchEvent(e1); c.dispatchEvent(e2);
        expect(onRange).not.toHaveBeenCalled();
    });
});

// ---- title bar (the page) ----

class StubChart {
    constructor(canvas, cfg) { this.canvas = canvas; this.config = cfg; this.options = cfg.options; this.data = cfg.data; StubChart.instances.push(this); }
    update() { this.updated = (this.updated || 0) + 1; }
    destroy() { this.destroyed = true; }
}
StubChart.instances = [];

/** CSV of one row a minute from 14:02:00Z to 16:31:00Z on 2026-10-22. */
function flightCsv(extraHeader = '', extra = () => '') {
    const lines = ['Zulu_Time,date,RPM,CHT 1,EGT 1,altitude_ft,ml_phase,event' + extraHeader];
    for (let m = 0; m <= 149; m++) {
        const t = new Date(Date.UTC(2026, 9, 22, 14, 2 + m, 0)).toISOString().slice(11, 19);
        lines.push(`${t},2026-10-22,2400,350,1400,${1000 + m},${m < 10 ? 'taxi_out' : 'cruise'},${m === 5 ? 'runup_start' : ''}${extra(m)}`);
    }
    return lines.join('\n') + '\n';
}

describe('altitude silhouette across empty pixel columns (R20)', () => {
    /** A strip 1140 px wide (1000 px of track) over rows at the given second offsets: 200 s → 5 px per second. */
    const draw = (secs, alt = (i) => 3000 + i) => {
        document.body.textContent = '';
        const parent = document.createElement('div');
        document.body.appendChild(parent);
        const ov = new FlightPlotsOverview(parent, {});
        const c = parent.querySelector('canvas');
        Object.defineProperty(c, 'clientWidth', { configurable: true, value: 1140 });
        Object.defineProperty(c, 'clientHeight', { configurable: true, value: 78 });
        const times = secs.map((s) => T0 + s * 1000);
        ctx.calls.length = 0;
        ov.setData({ times, alt: Float64Array.from(secs, (_, i) => alt(i)), phases: [], marks: [], events: [] });
        const segs = ctx.calls.filter((k) => k[0] === 'closePath').length;   // one closed fill per segment
        ov.destroy();
        return segs;
    };
    const steps = (from, to, step) => { const out = []; for (let s = from; s <= to; s += step) out.push(s); return out; };

    it('rows 1 s apart over 5 px per second leave empty columns: still one unbroken silhouette', () => {
        expect(draw(steps(0, 200, 1))).toBe(1);
    });
    it('a step of 5 s is bridged; a step over 5 s breaks it', () => {
        expect(draw([...steps(0, 100, 1), ...steps(105, 200, 1)])).toBe(1);
        expect(draw([...steps(0, 100, 1), ...steps(106, 200, 1)])).toBe(2);
        expect(draw([...steps(0, 50, 1), ...steps(60, 120, 2), ...steps(130, 200, 1)])).toBe(3);
    });
    it('blank altitude rows count as missing: the neighbouring rows with altitude decide', () => {
        const secs = steps(0, 200, 1);
        expect(draw(secs, (i) => (i > 100 && i < 104 ? NaN : 3000))).toBe(1);   // 4 s between rows with altitude
        expect(draw(secs, (i) => (i > 100 && i < 110 ? NaN : 3000))).toBe(2);   // 10 s
    });
    it('FlightPlotsOverview.silhouetteRuns: column runs joined across empty columns when the time between is <= gapMs', () => {
        const N = NaN;
        const cols = [1, N, N, 2, N, 3];
        const tFirst = [0, N, N, 4000, N, 15000], tLast = [500, N, N, 5000, N, 15000];
        expect(FlightPlotsOverview.silhouetteRuns(cols, tFirst, tLast, 5000)).toEqual([[0, 3], [5]]);
        expect(FlightPlotsOverview.silhouetteRuns(cols, tFirst, tLast, 10000)).toEqual([[0, 3, 5]]);
        expect(FlightPlotsOverview.silhouetteRuns([N, N], [N, N], [N, N], 5000)).toEqual([]);
    });
});

describe('title bar', () => {
    let files, list, fp;
    const flush = () => new Promise((r) => setTimeout(r, 0));
    const page = () => document.querySelector('.fp-page');
    const q = (sel) => [...page().querySelectorAll(sel)];
    const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const ok = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body, text: async () => body });

    beforeEach(() => {
        document.body.textContent = '';
        localStorage.clear();
        StubChart.instances = [];
        globalThis.Chart = StubChart;
        window.app = { flightRecorder: { recording: false, fileName: null } };
        const body = flightCsv();
        files = { '20261022_KLKR-KORL.csv': body, '20261022_1402Z.csv': body };
        list = [{ name: '20261022_KLKR-KORL.csv', size_bytes: body.length, modified_ms: 1 }];
        globalThis.fetch = vi.fn(async (url) => {
            if (url.endsWith('/flights/list')) return ok(list);
            const name = decodeURIComponent(url.split('/flights/')[1]);
            return name in files ? ok(files[name]) : { ok: false, status: 404, headers: { get: () => null }, text: async () => '' };
        });
        fp = new FlightPlots();
    });
    afterEach(async () => {
        fp.hide();                 // stops this page's pending mark work, so it can't reach a later test's spies
        await fp._marksDone;
    });

    it('route, date, times and duration for 20261022_KLKR-KORL, as separate groups', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        expect(q('.fp-title')[0].textContent).toBe('KLKR → KORL');
        expect(q('.fp-meta > *').map((e) => e.textContent)).toEqual(['22 Oct 2026', '14:02–16:31Z', '2:29']);
        expect(q('.fp-meta')[0].textContent).not.toMatch(/·/);
    });

    it('a name without a route shows the date only as the title', async () => {
        await fp.open('20261022_1402Z.csv');
        expect(q('.fp-title')[0].textContent).toBe('22 Oct 2026');
        expect(q('.fp-meta > *').map((e) => e.textContent)).toEqual(['14:02–16:31Z', '2:29']);
    });

    it('the list view title is "Flight data" with no meta', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        await fp.show(); await flush();
        expect(q('.fp-title')[0].textContent).toBe('Flight data');
        expect(q('.fp-meta')[0].textContent).toBe('');
    });

    it('‹ Flights returns to the list', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        const back = q('.logbook-header .fp-flights')[0];
        expect(back.textContent).toBe('‹ Flights');
        click(back); await flush();
        expect(fp._data).toBeNull();
        expect(q('.fp-row')).toHaveLength(1);
        expect(page().querySelector('.fp-plot').style.display).toBe('none');
        expect(back.style.display).toBe('none');
    });

    it('− | + | Whole flight: zoom out, zoom in, and Whole flight resets the range', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        const seg = q('.logbook-header .fp-zoom-seg')[0];
        expect([...seg.children].map((b) => b.textContent)).toEqual(['−', '+', 'Whole flight']);
        const whole = fp._bounds.max - fp._bounds.min;
        click(seg.querySelector('.fp-zoom-in'));
        expect(fp._range.max - fp._range.min).toBe(whole / 2);
        click(seg.querySelector('.fp-zoom-in'));
        click(seg.querySelector('.fp-zoom-out'));
        expect(fp._range.max - fp._range.min).toBe(whole / 2);
        click(seg.querySelector('.fp-whole'));
        expect(fp._range).toEqual(fp._bounds);
        expect(fp._overview._range).toEqual(fp._bounds);   // the strip's frame follows
    });

    it('Edit charts is present and visible in the plot view; ✕ closes', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        const edit = q('.logbook-header .fp-edit-charts')[0];
        expect(edit.textContent).toBe('Edit charts');
        expect(edit.hidden).toBe(false);
        expect(edit.style.display).not.toBe('none');
        expect(() => click(edit)).not.toThrow();
        expect(q('.logbook-header .fp-close')).toHaveLength(1);
    });

    it('the dropped-rows note is a line under the title, not in the lane keys', async () => {
        files['20261022_KLKR-KORL.csv'] = flightCsv().replace('\n14:03:00,', '\n14:01:30,2026-10-22,1,1,1,1,,\n14:03:00,');
        await fp.open('20261022_KLKR-KORL.csv');
        expect(fp._noteEl.textContent).toBe('1 row out of time order not shown');
        expect(fp._noteEl.style.display).not.toBe('none');
        expect(q('.fp-charts')[0].textContent).not.toMatch(/out of time order/);
        expect(q('.fp-readout')).toHaveLength(0);   // the separate readout line is gone (Task 10)
        await fp.open('20261022_1402Z.csv');
        expect(fp._noteEl.textContent).toBe('');
        expect(fp._noteEl.style.display).toBe('none');
    });

    it('the strip sits above the charts and gets altitude, phases and events from the file', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        const plot = page().querySelector('.fp-plot');
        const over = plot.querySelector('.fp-over');
        expect(over).not.toBeNull();
        expect(over.compareDocumentPosition(plot.querySelector('.fp-charts')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        const ov = fp._overview;
        expect(ov._alt).toBe(fp._data.columns.altitude_ft);
        expect(ov._runs.map((r) => r.phase)).toEqual(['taxi_out', 'cruise']);
        expect(ov._events).toEqual([{ t: Date.UTC(2026, 9, 22, 14, 7, 0), text: 'runup_start' }]);
    });

    it('the strip moves every chart through _setRange, and chart zooms move the frame', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        const spy = vi.spyOn(fp, '_setRange');
        const r = { min: fp._bounds.min + 10 * MIN, max: fp._bounds.min + 20 * MIN };
        fp._overview._onRange(r);
        expect(spy).toHaveBeenCalledWith(r);
        for (const c of fp._charts) expect([c.options.scales.x.min, c.options.scales.x.max]).toEqual([r.min, r.max]);
        expect(fp._overview._range).toEqual(r);
    });

    it('first draw has no marks; limit marks follow without a model or store (no delay to the draw)', async () => {
        const spy = vi.spyOn(FlightAttention, 'marks').mockReturnValue([{ kind: 'limit', startMs: 1, endMs: 2, text: 'CHT 1 caution' }]);
        await fp.open('20261022_KLKR-KORL.csv');
        expect(fp._overview._marks).toEqual([]);
        await fp._marksDone;
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toBeNull();                       // no model: limit marks only
        expect(spy.mock.calls[0][1]).toHaveProperty('t');              // FlightNormal.summarize(data).series
        expect(spy.mock.calls[0][2]).toEqual(EngineLimits.limits());
        expect(fp._overview._marks.map((m) => m.text)).toEqual(['CHT 1 caution']);
    });

    it('uses the cached series and the page model when a valid record of the same size is cached', async () => {
        const spy = vi.spyOn(FlightAttention, 'marks').mockReturnValue([]);
        const sumSpy = vi.spyOn(FlightNormal, 'summarize');
        const z = (n) => new Float64Array(n);
        const NT = FlightNormal.N_TERMS;
        const sums = () => ({ n: 1, xtx: z(NT * NT), xty: z(NT * 8), sx: z(NT), sy: z(8), syy: z(8) });
        const series = { t: new Float64Array([1]), xbar: new Float32Array(NT), ybar: new Float32Array(8), oilT: new Float32Array(1), oilP: new Float32Array(1),
            limits: { t: new Float64Array([1]), cht: new Float32Array(4), egt: new Float32Array(4), oilT: new Float32Array(1), oilP: new Float32Array(1) } };
        const model = { id: 'm1', B: [] };
        await fp.show(); await flush();
        fp._records = [{ name: '20261022_KLKR-KORL.csv', size: list[0].size_bytes, version: FlightNormal.FEATURE_VERSION,
            error: null, rowStepMs: 1000, sums: sums(), cruise: sums(), series }];
        fp._model = model;
        fp._modelInfo = { model, airborne: 12, reason: null };
        await fp.open('20261022_KLKR-KORL.csv');
        await fp._marksDone;
        expect(spy.mock.calls[0][0]).toBe(model);
        expect(spy.mock.calls[0][1]).toBe(series);
        expect(sumSpy).not.toHaveBeenCalled();
        // a different size: the record is not this file's; summarize the parsed file instead
        fp._records[0].size = 1;
        fp._model = model; fp._modelInfo = { model, airborne: 12, reason: null };
        await fp.open('20261022_KLKR-KORL.csv');
        await fp._marksDone;
        expect(sumSpy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[1][1]).not.toBe(series);
    });

    it('straight from the logbook (no model loaded) the model is read from the store without syncing', async () => {
        const marks = vi.spyOn(FlightAttention, 'marks').mockReturnValue([]);
        const fitted = { model: { id: 'm2', B: [] }, airborne: 12, reason: null };
        const modelSpy = vi.spyOn(FlightNormalCache, 'model').mockReturnValue(fitted);
        const store = { getAll: vi.fn(async () => [{ name: 'x' }]), close() {} };
        fp._cache = { sync: vi.fn(), recount: vi.fn() };
        fp._openStore = vi.fn(async () => store);
        await fp.open('20261022_KLKR-KORL.csv');
        await fp._marksDone;
        expect(store.getAll).toHaveBeenCalledTimes(1);
        expect(modelSpy).toHaveBeenCalledWith([{ name: 'x' }]);
        expect(fp._cache.sync).not.toHaveBeenCalled();
        expect(fp._cache.recount).not.toHaveBeenCalled();
        expect(marks.mock.calls[0][0]).toBe(fitted.model);
    });

    it('marks that finish after the flight was closed are dropped', async () => {
        let release;
        fp._openStore = vi.fn(() => new Promise((r) => { release = r; }));
        const marks = vi.spyOn(FlightAttention, 'marks');
        await fp.open('20261022_KLKR-KORL.csv');
        await vi.waitFor(() => expect(fp._openStore).toHaveBeenCalled());
        fp.hide();
        release(null);
        await fp._marksDone;
        expect(marks).not.toHaveBeenCalled();
        expect(fp._overview).toBeNull();
    });

    it('hide, show and a new open destroy the strip', async () => {
        await fp.open('20261022_KLKR-KORL.csv');
        const first = fp._overview;
        const d1 = vi.spyOn(first, 'destroy');
        await fp.open('20261022_1402Z.csv');
        expect(d1).toHaveBeenCalled();
        expect(q('.fp-over')).toHaveLength(1);
        const d2 = vi.spyOn(fp._overview, 'destroy');
        fp.hide();
        expect(d2).toHaveBeenCalled();
        expect(q('.fp-over')).toHaveLength(0);
    });
});
