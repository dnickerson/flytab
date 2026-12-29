/**
 * FlightReplay: replay layer, REPLAY marker, playback bar and timer on the live map.
 * Synthetic data only; fake Leaflet and a fake CockpitMap with the Task 2 debrief API.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
global.DiagLog = { log: vi.fn() };
global.wireTap = (el, fn) => el.addEventListener('click', fn);
global.FlightPlotsData = new Function(read('web/cockpit/flight-plots-data.js') + '\nreturn FlightPlotsData;')();
global.FlightReplayData = new Function(read('web/cockpit/flight-replay-data.js') + '\nreturn FlightReplayData;')();
const FlightReplay = new Function(read('web/cockpit/flight-replay.js') + '\nreturn FlightReplay;')();

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

/** n rows at 1 s; heading east along lat 35; optional per-row override. */
function makeData(n, over = {}) {
    const times = new Float64Array(n), cols = {};
    for (const k of ['latitude', 'longitude', 'speed_kts', 'course', 'altitude_ft', 'RPM', 'MP', 'Fuel Flow',
        'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'Final_Percent_Power']) cols[k] = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        times[i] = T0 + i * 1000;
        cols.latitude[i] = 35 + (i % 7) * 1e-5;
        cols.longitude[i] = -80 + i * 0.0002;
        cols.speed_kts[i] = 100; cols.course[i] = 90; cols.altitude_ft[i] = 3000 + i % 50;
        cols.RPM[i] = 2400; cols.MP[i] = 24; cols['Fuel Flow'][i] = 9;
        cols['CHT 1'][i] = 350; cols['CHT 2'][i] = 380; cols['CHT 3'][i] = 360; cols['CHT 4'][i] = 340;
        cols['EGT 1'][i] = 1400; cols['EGT 2'][i] = 1410; cols['EGT 3'][i] = 1460; cols['EGT 4'][i] = 1430;
        cols.Final_Percent_Power[i] = 71;
    }
    if (over.times) over.times(times);
    if (over.cols) over.cols(cols);
    return { times, columns: cols };
}

let polylines, markers, layers, mapObj, handlers, cm, beginResult, onAbortFromMap;
function setup() {
    polylines = []; markers = []; layers = []; handlers = {};
    global.L = {
        layerGroup: (children) => { const g = { children: [...(children || [])], id: layers.length }; layers.push(g); return g; },
        polyline: (latlngs, o) => { const p = { latlngs, o, setLatLngs: vi.fn(function (l) { this.latlngs = l; return this; }) }; polylines.push(p); return p; },
        divIcon: (o) => ({ ...o }),
        marker: (ll, o) => { const m = { ll, options: { ...o }, setLatLng: vi.fn(function (p) { this.ll = p; return this; }), setIcon: vi.fn(function (i) { this.options.icon = i; return this; }) }; markers.push(m); return m; },
        DomEvent: { disableClickPropagation: vi.fn() },
    };
    mapObj = {
        container: document.createElement('div'),
        getContainer() { return this.container; },
        addLayer: vi.fn(), removeLayer: vi.fn(),
        fitBounds: vi.fn(), panTo: vi.fn(),
        getBounds: () => ({ getSouth: () => 34.9, getNorth: () => 35.1, getWest: () => -80.1, getEast: () => -79.9 }),
        on: vi.fn((n, f) => { handlers[n] = f; }), off: vi.fn((n, f) => { if (handlers[n] === f) delete handlers[n]; }),
    };
    document.body.appendChild(mapObj.container);
    beginResult = true; onAbortFromMap = null;
    cm = {
        map: mapObj,
        beginDebrief: vi.fn((cb) => { if (beginResult) onAbortFromMap = cb; return beginResult; }),
        endDebrief: vi.fn(),
        debriefBlocked: () => null,
    };
}

/** jsdom's localStorage storage-event timers show up in getTimerCount, so tests compare against a baseline. */
const baseTimers = () => vi.getTimerCount();
const bar = () => document.querySelector('.fr-bar');
const btn = (text) => [...document.querySelectorAll('.fr-bar button')].find((b) => b.textContent.trim() === text);

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(T0)); localStorage.clear(); setup(); });
afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

describe('start', () => {
    it('returns false and adds nothing when beginDebrief refuses', () => {
        beginResult = false;
        const r = new FlightReplay(cm);
        expect(r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} })).toBe(false);
        expect(layers).toHaveLength(0);
        expect(mapObj.addLayer).not.toHaveBeenCalled();
        expect(bar()).toBeNull();
        expect(mapObj.fitBounds).not.toHaveBeenCalled();
    });

    it('builds one layer group, decimated polylines, a REPLAY marker, fits once and shows the bar', () => {
        const r = new FlightReplay(cm);
        expect(r.start({ data: makeData(11000), momentMs: null, onEngine() {}, onAbort() {} })).toBe(true);
        expect(layers).toHaveLength(1);
        expect(mapObj.addLayer).toHaveBeenCalledTimes(1);
        expect(polylines.length).toBeGreaterThan(0);
        for (const p of polylines) {
            const rings = Array.isArray(p.latlngs[0]) && Array.isArray(p.latlngs[0][0]) ? p.latlngs : [p.latlngs];
            for (const ring of rings) expect(ring.length).toBeLessThanOrEqual(FlightReplayData.MAX_DRAW_POINTS);
        }
        expect(markers).toHaveLength(1);
        expect(markers[0].options.icon.html).toContain('REPLAY');
        expect(mapObj.fitBounds).toHaveBeenCalledTimes(1);
        expect(bar()).not.toBeNull();
        expect(r.momentMs).toBe(T0);
        r.stop();
    });

    it('a second start with the same data after stop does not fit again; new data does', () => {
        const r = new FlightReplay(cm), d = makeData(100);
        r.start({ data: d, momentMs: null, onEngine() {}, onAbort() {} }); r.stop();
        r.start({ data: d, momentMs: T0 + 5000, onEngine() {}, onAbort() {} });
        expect(mapObj.fitBounds).toHaveBeenCalledTimes(1);
        expect(r.momentMs).toBe(T0 + 5000);
        r.stop();
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        expect(mapObj.fitBounds).toHaveBeenCalledTimes(2);
        r.stop();
    });

    it('start while running stops the first replay cleanly, then starts again', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        expect(document.querySelectorAll('.fr-bar')).toHaveLength(1);
        expect(cm.endDebrief).toHaveBeenCalledTimes(1);
        expect(mapObj.removeLayer).toHaveBeenCalledTimes(1);
        r.stop();
    });
});

describe('playback', () => {
    it('16x for 1000 ms advances 16000 ms; at the end it pauses on the last row', () => {
        const r = new FlightReplay(cm);
        const base = baseTimers();
        r.start({ data: makeData(200), momentMs: null, onEngine() {}, onAbort() {} });
        r.setSpeed(16); r.play();
        vi.advanceTimersByTime(1000);
        expect(r.momentMs).toBe(T0 + 16000);
        vi.advanceTimersByTime(20000);
        expect(r.momentMs).toBe(T0 + 199000);
        expect(vi.getTimerCount()).toBe(base);
        r.stop();
    });

    it('setSpeed ignores values outside SPEEDS and saves valid ones', () => {
        const r = new FlightReplay(cm);
        r.setSpeed(4);
        expect(localStorage.getItem('flytab_replay_speed')).toBe('4');
        r.setSpeed(5);
        expect(localStorage.getItem('flytab_replay_speed')).toBe('4');
        expect(new FlightReplay(cm)._speed).toBe(4);
    });

    it('seek into a frozen break greys the marker and the bar reads No GPS position', () => {
        const d = makeData(200, { cols: (c) => { for (let i = 50; i < 80; i++) { c.latitude[i] = c.latitude[49]; c.longitude[i] = c.longitude[49]; } } });
        const r = new FlightReplay(cm);
        r.start({ data: d, momentMs: null, onEngine() {}, onAbort() {} });
        expect(bar().textContent).not.toContain('No GPS position');
        r.seek(T0 + 70000);
        expect(bar().textContent).toContain('No GPS position');
        expect(markers[0].options.icon.className).toContain('fr-marker-grey');
        r.seek(T0 + 20000);
        expect(bar().textContent).not.toContain('No GPS position');
        expect(markers[0].options.icon.className).not.toContain('fr-marker-grey');
        r.stop();
    });

    it('the bar shows altitude, ground speed, RPM, MP, FF, % power, all four CHTs and EGTs; hottest bold', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: T0 + 3000, onEngine() {}, onAbort() {} });
        const t = bar().textContent;
        for (const s of ['12:00:03', '2400', '24', '100', '71']) expect(t).toContain(s);
        expect(t).not.toMatch(/cyl 2/);
        const cells = (lbl) => [...bar().querySelectorAll(`.fr-cyl[data-group="${lbl}"]`)];
        const chts = cells('CHT'), egts = cells('EGT');
        expect(chts.map((c) => c.querySelector('.fr-val').textContent)).toEqual(['350', '380', '360', '340']);
        expect(egts.map((c) => c.querySelector('.fr-val').textContent)).toEqual(['1400', '1410', '1460', '1430']);
        expect(chts.map((c) => c.querySelector('.fr-val').classList.contains('fr-hot'))).toEqual([false, true, false, false]);
        expect(egts.map((c) => c.querySelector('.fr-val').classList.contains('fr-hot'))).toEqual([false, false, true, false]);
        r.stop();
    });

    it('two rows: controls (with Follow replay) and one engine line with %PWR, the mixture, the four CHTs and the four EGTs', () => {
        const r = new FlightReplay(cm);
        const d = makeData(100);
        d.text = { Operating_Condition: Array.from({ length: 100 }, (_, i) => (i < 50 ? 'RICH' : 'LEAN')) };
        r.start({ data: d, momentMs: T0 + 3000, onEngine() {}, onAbort() {} });
        const rows = [...bar().querySelectorAll('.fr-row')];
        expect(rows).toHaveLength(2);
        expect(rows[0].contains(btn('Follow replay'))).toBe(true);
        expect(rows[0].querySelector('.fr-scrub')).not.toBeNull();
        const line = rows[1];
        expect(line.querySelector('.fr-pwr')).not.toBeNull();
        expect(line.querySelectorAll('.fr-cyl[data-group="CHT"]')).toHaveLength(4);
        expect(line.querySelectorAll('.fr-cyl[data-group="EGT"]')).toHaveLength(4);
        const mix = line.querySelector('.fr-mix');
        expect(mix.textContent).toBe('ROP');
        // order on the line: %PWR, then the mixture, then CHT, then EGT
        const order = [line.querySelector('.fr-pwr'), mix, line.querySelector('.fr-cyl[data-group="CHT"]'), line.querySelector('.fr-cyl[data-group="EGT"]')];
        for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        r.seek(T0 + 60000);
        expect(mix.textContent).toBe('LOP');
        r.stop();
    });

    it('no recorded mixture: the mixture shows nothing', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: T0 + 3000, onEngine() {}, onAbort() {} });
        expect(bar().querySelector('.fr-mix').textContent).toBe('');
        r.stop();
    });

    it('a 0 CHT and a 0 EGT show 0, not a dash', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100, { cols: (c) => { c['CHT 3'].fill(0); c['EGT 2'].fill(0); } }), momentMs: T0 + 3000, onEngine() {}, onAbort() {} });
        const v = (g, i) => bar().querySelectorAll(`.fr-cyl[data-group="${g}"]`)[i].querySelector('.fr-val').textContent;
        expect(v('CHT', 2)).toBe('0');
        expect(v('EGT', 1)).toBe('0');
        r.stop();
    });

    it('missing temperatures and % power show a dash', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100, { cols: (c) => { for (const k of ['EGT 1', 'CHT 2', 'Final_Percent_Power']) c[k].fill(NaN); } }), momentMs: T0 + 3000, onEngine() {}, onAbort() {} });
        const v = (g, i) => bar().querySelectorAll(`.fr-cyl[data-group="${g}"]`)[i].querySelector('.fr-val').textContent;
        expect(v('EGT', 0)).toBe('—');
        expect(v('CHT', 1)).toBe('—');
        expect(bar().querySelector('.fr-pwr').textContent).toBe('—');
        r.stop();
    });

    it('while following, the marker leaving the middle of the map pans without animation; not after a drag', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        r.seek(T0 + 5000);   // lon -80 + 0.001: inside the middle 50%
        expect(mapObj.panTo).not.toHaveBeenCalled();
        mapObj.getBounds = () => ({ getSouth: () => 36, getNorth: () => 37, getWest: () => -80.1, getEast: () => -79.9 });
        r.setSpeed(1); r.play(); vi.advanceTimersByTime(200);
        expect(mapObj.panTo).toHaveBeenCalledTimes(1);
        expect(mapObj.panTo.mock.calls[0][1]).toEqual({ animate: false });
        expect(btn('Follow replay')?.hidden ?? true).toBe(true);
        handlers.dragstart();
        expect(btn('Follow replay').hidden).toBe(false);
        vi.advanceTimersByTime(400);
        expect(mapObj.panTo).toHaveBeenCalledTimes(1);
        btn('Follow replay').click();
        expect(btn('Follow replay').hidden).toBe(true);
        r.stop();
    });
});

describe('stop', () => {
    it('clears timers, layer and bar, calls endDebrief once; stop again is a no-op', () => {
        const before = vi.getTimerCount();
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        r.play();
        expect(vi.getTimerCount()).toBe(before + 1);
        r.stop();
        expect(vi.getTimerCount()).toBe(before);
        expect(mapObj.removeLayer).toHaveBeenCalledWith(layers[0]);
        expect(bar()).toBeNull();
        expect(cm.endDebrief).toHaveBeenCalledTimes(1);
        expect(cm.endDebrief.mock.calls[0]).toEqual([]);
        expect(handlers.dragstart).toBeUndefined();   // the exact function `on` added was removed
        expect(mapObj.off).toHaveBeenCalledWith('dragstart', mapObj.on.mock.calls.find((c) => c[0] === 'dragstart')[1]);
        expect(() => r.stop()).not.toThrow();
        expect(cm.endDebrief).toHaveBeenCalledTimes(1);
    });

    it('still removes the bar and ends the debrief when removeLayer throws', () => {
        const base = baseTimers();
        mapObj.removeLayer = vi.fn(() => { throw new Error('boom'); });
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        r.play();
        expect(() => r.stop()).not.toThrow();
        expect(bar()).toBeNull();
        expect(cm.endDebrief).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(base);
    });
});

describe('Engine button and abort', () => {
    it('Engine pauses, then calls onEngine with the current moment', () => {
        const base = baseTimers();
        const onEngine = vi.fn();
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: T0 + 7000, onEngine, onAbort() {} });
        r.play();
        btn('Engine').click();
        expect(vi.getTimerCount()).toBe(base);
        expect(onEngine).toHaveBeenCalledWith(T0 + 7000);
        r.stop();
    });

    it('a map-fired abort tears everything down and calls the caller onAbort once; stop afterwards is a no-op', () => {
        const base = baseTimers();
        const onAbort = vi.fn();
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort });
        r.play();
        onAbortFromMap();
        expect(vi.getTimerCount()).toBe(base);
        expect(mapObj.removeLayer).toHaveBeenCalledWith(layers[0]);
        expect(bar()).toBeNull();
        expect(handlers.dragstart).toBeUndefined();
        expect(mapObj.off).toHaveBeenCalledWith('dragstart', mapObj.on.mock.calls.find((c) => c[0] === 'dragstart')[1]);
        expect(onAbort).toHaveBeenCalledTimes(1);
        expect(() => r.stop()).not.toThrow();
        expect(cm.endDebrief).not.toHaveBeenCalled();
        onAbortFromMap();
        expect(onAbort).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(5000);
        expect(mapObj.panTo).not.toHaveBeenCalled();
    });

    it('an abort survives a throwing removeLayer and a throwing caller onAbort', () => {
        mapObj.removeLayer = vi.fn(() => { throw new Error('boom'); });
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() { throw new Error('x'); } });
        expect(() => onAbortFromMap()).not.toThrow();
        expect(bar()).toBeNull();
    });
});

describe('suspend / resume (Engine round trip)', () => {
    const open = (extra = {}) => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: T0 + 4000, onEngine() {}, onAbort() {}, ...extra });
        return r;
    };

    it('suspend: no timer, bar hidden not removed, layer stays, hold kept', () => {
        const base = baseTimers();
        const r = open();
        r.play();
        r.suspend();
        expect(vi.getTimerCount()).toBe(base);
        expect(r.suspended).toBe(true);
        expect(bar()).not.toBeNull();
        expect(bar().hidden).toBe(true);
        expect(mapObj.removeLayer).not.toHaveBeenCalled();
        expect(cm.endDebrief).not.toHaveBeenCalled();
        expect(handlers.dragstart).toBeDefined();
        r.stop();
    });

    it('resume(t): bar shown, moment is t, still paused; suspend when not active is a no-op', () => {
        const base = baseTimers();
        const r = open();
        r.suspend();
        expect(r.resume(T0 + 9000)).toBe(true);
        expect(bar().hidden).toBe(false);
        expect(r.momentMs).toBe(T0 + 9000);
        expect(r.suspended).toBe(false);
        expect(vi.getTimerCount()).toBe(base);
        expect(r.resume(null)).toBe(false);   // not suspended: refused
        r.stop();
        expect(() => r.suspend()).not.toThrow();
        expect(r.resume(T0)).toBe(false);
    });

    it('resume(null) keeps the current moment', () => {
        const r = open();
        r.suspend();
        expect(r.resume(null)).toBe(true);
        expect(r.momentMs).toBe(T0 + 4000);
        r.stop();
    });

    it('a map abort while suspended tears down, calls onAbort once, and resume is false', () => {
        const onAbort = vi.fn();
        const r = open({ onAbort });
        r.suspend();
        onAbortFromMap();
        expect(bar()).toBeNull();
        expect(mapObj.removeLayer).toHaveBeenCalledWith(layers[0]);
        expect(onAbort).toHaveBeenCalledTimes(1);
        expect(r.resume(T0)).toBe(false);
        expect(cm.endDebrief).not.toHaveBeenCalled();
    });

    it('stop while suspended tears down normally', () => {
        const r = open();
        r.suspend(); r.stop();
        expect(bar()).toBeNull();
        expect(cm.endDebrief).toHaveBeenCalledTimes(1);
    });

    it('the Engine button suspends and passes the moment on', () => {
        const onEngine = vi.fn();
        const r = open({ onEngine });
        btn('Engine').click();
        expect(r.suspended).toBe(true);
        expect(onEngine).toHaveBeenCalledWith(T0 + 4000);
        r.stop();
    });
});

describe('minor fixes', () => {
    it('setIcon is not called again while the icon is unchanged', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        r.seek(T0 + 5000); r.seek(T0 + 6000);
        expect(markers[0].setIcon).not.toHaveBeenCalled();
        r.stop();
    });

    it('a throwing fitBounds does not block a later fit', () => {
        const r = new FlightReplay(cm), d = makeData(100);
        mapObj.fitBounds.mockImplementationOnce(() => { throw new Error('x'); });
        expect(r.start({ data: d, momentMs: null, onEngine() {}, onAbort() {} })).toBe(false);
        expect(cm.endDebrief).toHaveBeenCalledTimes(1);
        expect(r.start({ data: d, momentMs: null, onEngine() {}, onAbort() {} })).toBe(true);
        expect(mapObj.fitBounds).toHaveBeenCalledTimes(2);
        r.stop();
    });

    it('single-row segments are not a position: start refuses, nothing added', () => {
        const d = makeData(3, { times: (t) => { t[1] = t[0] + 60000; t[2] = t[1] + 60000; } });
        const r = new FlightReplay(cm);
        expect(r.start({ data: d, momentMs: null, onEngine() {}, onAbort() {} })).toBe(false);
        expect(cm.beginDebrief).not.toHaveBeenCalled();
        expect(layers).toHaveLength(0);
    });

    it('teardown drops the data and the caller closures', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        r.stop();
        expect(r._data).toBeNull(); expect(r._opts).toBeNull(); expect(r._track).toBeNull(); expect(r._drawn).toBeNull();
    });

    it('the bar disables Leaflet click propagation', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        expect(L.DomEvent.disableClickPropagation).toHaveBeenCalledWith(bar());
        r.stop();
    });
});

describe('map tap handlers ignore taps that start on the bar', () => {
    const isTapOnMapOverlay = new Function(read('web/shared/tap-utils.js') + '\nreturn isTapOnMapOverlay;')();

    function touch(type, target, x = 10, y = 10) {
        const e = new Event(type, { bubbles: true });
        const t = { clientX: x, clientY: y };
        e.touches = type === 'touchend' ? [] : [t]; e.changedTouches = [t];
        target.dispatchEvent(e);
    }

    // Built like vector-map-layers.js:127-163: capture touchstart (skips overlays), bubble touchend.
    function wireMapTap(container) {
        const hits = vi.fn(); let tapStart = null;
        container.addEventListener('touchstart', (e) => {
            if (isTapOnMapOverlay(e.target)) { tapStart = null; return; }
            tapStart = e.touches.length === 1 ? { t: Date.now() } : null;
        }, { capture: true, passive: true });
        container.addEventListener('touchend', () => { if (!tapStart) return; tapStart = null; hits(); }, { passive: true });
        return hits;
    }

    it('bar button and scrubber taps do not reach the map handler; the bare container does', () => {
        const r = new FlightReplay(cm);
        r.start({ data: makeData(100), momentMs: null, onEngine() {}, onAbort() {} });
        const hits = wireMapTap(mapObj.container);
        for (const el of [btn('Play'), document.querySelector('.fr-scrub'), bar()]) {
            touch('touchstart', el); touch('touchend', el);
        }
        expect(hits).not.toHaveBeenCalled();
        touch('touchstart', mapObj.container); touch('touchend', mapObj.container);
        expect(hits).toHaveBeenCalledTimes(1);
        r.stop();
    });
});

describe('final review fixes', () => {
    const open = (extra = {}, n = 100, data) => {
        const r = new FlightReplay(cm);
        expect(r.start({ data: data || makeData(n), momentMs: null, onEngine() {}, onAbort() {}, ...extra })).toBe(true);
        return r;
    };

    it('the draw budget is shared by the whole flight, not per segment', () => {
        const d = makeData(11000, { times: (t) => { for (let i = 0; i < t.length; i++) t[i] += Math.floor(i / 2750) * 60000; } });
        expect(FlightReplayData.track(d).segments.filter((s) => s.length >= 2).length).toBe(4);
        const r = open({}, 0, d);
        const full = polylines.filter((p) => p.o.opacity === 0.45);
        expect(full).toHaveLength(4);
        const total = full.reduce((a, p) => a + p.latlngs.length, 0);
        expect(total).toBeLessThanOrEqual(FlightReplayData.MAX_DRAW_POINTS);
        for (const p of full) expect(p.latlngs.length).toBeGreaterThanOrEqual(2);
        r.stop();
    });

    it('two renders at the same row rebuild the flown line once', () => {
        const r = open();
        const flown = polylines.find((p) => p.o.weight === 5);
        const base = flown.setLatLngs.mock.calls.length;
        r.seek(T0 + 5000); r.seek(T0 + 5000);
        expect(flown.setLatLngs.mock.calls.length - base).toBe(1);
        r.seek(T0 + 6000);
        expect(flown.setLatLngs.mock.calls.length - base).toBe(2);
        r.stop();
    });

    it('seek and resume pan (no animation) when following and the marker is outside the middle', () => {
        const r = open();
        mapObj.getBounds = () => ({ getSouth: () => 36, getNorth: () => 37, getWest: () => -80.1, getEast: () => -79.9 });
        r.seek(T0 + 5000);
        expect(mapObj.panTo).toHaveBeenCalledTimes(1);
        expect(mapObj.panTo.mock.calls[0][1]).toEqual({ animate: false });
        r.suspend(); mapObj.panTo.mockClear();
        r.resume(T0 + 9000);
        expect(mapObj.panTo).toHaveBeenCalledTimes(1);
        handlers.dragstart(); mapObj.panTo.mockClear();
        r.seek(T0 + 12000);
        expect(mapObj.panTo).not.toHaveBeenCalled();
        r.stop();
    });

    it('fitBounds is capped at zoom 14', () => {
        const r = open();
        expect(mapObj.fitBounds.mock.calls[0][1].maxZoom).toBe(14);
        r.stop();
    });

    it('a tick does not rewrite the scrubber while the pilot drags it', () => {
        const r = open({}, 200);
        const scrub = document.querySelector('.fr-scrub');
        r.setSpeed(16); r.play();
        scrub.dispatchEvent(new Event('pointerdown'));
        scrub.value = String(T0 + 3000);
        vi.advanceTimersByTime(1000);
        expect(scrub.value).toBe(String(T0 + 3000));
        scrub.dispatchEvent(new Event('pointerup'));
        vi.advanceTimersByTime(200);
        expect(scrub.value).toBe(String(r.momentMs));
        scrub.dispatchEvent(new Event('touchstart'));
        scrub.dispatchEvent(new Event('touchend'));
        vi.advanceTimersByTime(200);
        expect(scrub.value).toBe(String(r.momentMs));
        r.stop();
    });

    it('if onEngine throws, the bar comes back (resume)', () => {
        const r = open({ onEngine() { throw new Error('boom'); } });
        btn('Engine').click();
        expect(r.suspended).toBe(false);
        expect(bar().hidden).toBe(false);
        r.stop();
    });
});
