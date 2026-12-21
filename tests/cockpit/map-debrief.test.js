/**
 * Debrief hold + fail-safe in CockpitMap (flight debrief replay, Task 2).
 * While a debrief is active the map must not follow own-ship, and it aborts
 * the debrief by itself when the aircraft moves or a recording starts.
 * Synthetic data only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
global.DiagLog = global.DiagLog || { log: vi.fn() };
global.GpsFix = new Function(read('web/shared/gps-fix.js') + '\nreturn GpsFix;')();
const { CockpitMap, InetRadarSource } = new Function(read('web/cockpit/map.js') + '\nreturn { CockpitMap, InetRadarSource };')();
const FlightRecorder = new Function(read('web/cockpit/flight-recorder.js') + '\nreturn FlightRecorder;')();

function fakeLayer() {
    return {
        latlng: null, options: { opacity: 1 }, setOpacity() {}, setLatLng(p) { this.latlng = p; }, getLatLng() { return this.latlng; },
        setLatLngs() {}, setStyle() {}, getElement() { return null; },
    };
}

let autoPanSets;
function mapCtx({ autoPan = true, followHold = false } = {}) {
    const c = Object.create(CockpitMap.prototype);
    const center = { lat: 35, lng: -80 };
    const container = document.createElement('div');
    c.map = {
        getSize: () => ({ x: 1000, y: 600 }),
        latLngToContainerPoint: ([lat, lon]) => ({ x: 500 + (lon + 80) * 4000, y: 300 - (lat - 35) * 4000 }),
        panTo: vi.fn(),
        setView: vi.fn(),
        getCenter: () => center,
        getZoom: () => 11,
        getContainer: () => container,
        closePopup: vi.fn(),
    };
    c.ownshipMarker = fakeLayer();
    c._ownshipSvgG = null;
    c._trackVector = fakeLayer();
    c.rangeRings = [fakeLayer()];
    c._activeLegLine = fakeLayer();
    c._autoPan = autoPan;
    c._followHold = followHold;
    c._updateRangeRings = vi.fn();
    c._updateActiveLeg = vi.fn();
    c._autoPanBtn = document.createElement('button');
    c._autoPanBtn.style.display = '';
    c._refreshAutoPanBtn = vi.fn();
    return c;
}
const SIT = (gs = 0, lon = -79.9) => ({ lat: 35.0, lon, gps_fix_quality: 2, true_course: 90, ground_speed: gs, timestamp: Date.now() });

beforeEach(() => {
    autoPanSets = vi.fn();
    global.Settings = {};
    Object.defineProperty(global.Settings, 'autoPan', { get: () => true, set: autoPanSets, configurable: true });
    window.app = { flightRecorder: { recording: false, isOnHomeStratux: () => false } };
});
afterEach(() => { delete window.app; delete global.L; vi.useRealTimers(); });

describe('debrief hold', () => {
    it('control: without a debrief the same sequence pans', () => {
        const c = mapCtx({ autoPan: true, followHold: false });
        c._updateOwnship(SIT(0));
        c.map.panTo.mockClear();
        c._lastFollowAt = 0;
        c._updateOwnship(SIT(0, -79.5));
        expect(c.map.panTo).toHaveBeenCalled();
    });

    it('does not pan on a 0 kt situation, holds against two-finger hold', () => {
        const c = mapCtx({ autoPan: true, followHold: false });
        c._updateOwnship(SIT(0));
        c.map.panTo.mockClear();
        c._lastFollowAt = 0;   // the FOLLOW_MIN_MS throttle must not be what stops the pan
        expect(c.beginDebrief(() => {})).toBe(true);
        c._updateOwnship(SIT(0, -79.5));
        expect(c.map.panTo).not.toHaveBeenCalled();
        c._holdFollow();
        expect(c._followHold).toBe(false);
    });

    it('does not do the first-fix pan; endDebrief runs it', () => {
        const c = mapCtx({ autoPan: false });
        c.ownshipMarker = null;
        global.L = { divIcon: () => ({}), marker: () => ({ addTo() { return fakeLayer(); } }) };
        try {
            c.beginDebrief(() => {});
            c._updateOwnship(SIT(0));
            expect(c.map.panTo).not.toHaveBeenCalled();
            expect(c._firstPanPending).toBe(true);
            c.ownshipMarker.setLatLng([35, -79.9]);
            c.endDebrief();
            expect(c.map.panTo).toHaveBeenCalledTimes(1);
            expect(c._firstPanPending).toBe(false);
        } finally { delete global.L; }
    });

    it('endDebrief leaves a first-fix pan pending while off screen', () => {
        const c = mapCtx({ autoPan: false });
        c._firstPanPending = true;
        c.ownshipMarker.setLatLng([35, -79.9]); c._ownshipVisible = true;
        c.beginDebrief(() => {});
        window.app._onScreen = false;
        c.endDebrief();
        expect(c.map.panTo).not.toHaveBeenCalled();
        expect(c._firstPanPending).toBe(true);
    });

    it('_onScreenChange does not pan while debriefing', () => {
        const c = mapCtx();
        c._updateTraffic = vi.fn();
        c._firstPanPending = true;
        c.ownshipMarker.setLatLng([35, -79.9]);
        c.beginDebrief(() => {});
        c._onScreenChange({ onScreen: true });
        expect(c.map.panTo).not.toHaveBeenCalled();
    });

    for (const autoPan of [true, false]) for (const followHold of [true, false]) {
        it(`end restores autoPan=${autoPan} followHold=${followHold}`, () => {
            const c = mapCtx({ autoPan, followHold });
            c.beginDebrief(() => {});
            expect(c._autoPanBtn.style.display).toBe('none');
            c._autoPan = !autoPan; c._followHold = !followHold; // replay changed nothing legit, but prove restore
            c.endDebrief();
            expect(c._autoPan).toBe(autoPan);
            expect(c._followHold).toBe(followHold);
            expect(c._autoPanBtn.style.display).toBe('');
            expect(c.map.setView).toHaveBeenCalledWith({ lat: 35, lng: -80 }, 11, { animate: false });
            expect(autoPanSets).not.toHaveBeenCalled();
            expect(c.isDebriefing()).toBe(false);
        });
    }

    it('end pans to own-ship when following, not when held', () => {
        const c = mapCtx({ autoPan: true, followHold: false });
        c._updateOwnship(SIT(0)); c.map.panTo.mockClear();
        c.beginDebrief(() => {}); c.endDebrief();
        expect(c.map.panTo).toHaveBeenCalledTimes(1);
        const h = mapCtx({ autoPan: true, followHold: true });
        h._updateOwnship(SIT(0)); h.map.panTo.mockClear();
        h.beginDebrief(() => {}); h.endDebrief();
        expect(h.map.panTo).not.toHaveBeenCalled();
    });

    it('endDebrief is idempotent', () => {
        const c = mapCtx();
        c.beginDebrief(() => {}); c.endDebrief();
        c.map.setView.mockClear();
        c.endDebrief();
        expect(c.map.setView).not.toHaveBeenCalled();
    });

    it('endDebrief completes every step when setView throws', () => {
        const c = mapCtx({ autoPan: true, followHold: false });
        c._updateOwnship(SIT(0)); c.map.panTo.mockClear();
        c.beginDebrief(() => {});
        c._autoPan = false; c._followHold = true;
        c.map.setView.mockImplementation(() => { throw new Error('x'); });
        expect(() => c.endDebrief()).not.toThrow();
        expect(c.isDebriefing()).toBe(false);
        expect(c._autoPanBtn.style.display).toBe('');
        expect(c._autoPan).toBe(true);
        expect(c._followHold).toBe(false);
        expect(c.map.panTo).toHaveBeenCalledTimes(1);
    });

    it('beginDebrief twice returns true without re-saving', () => {
        const c = mapCtx({ autoPan: true });
        c.beginDebrief(() => {});
        c._autoPan = false;
        expect(c.beginDebrief(() => {})).toBe(true);
        c.endDebrief();
        expect(c._autoPan).toBe(true);
    });
});

describe('debrief fail-safe', () => {
    it('aborts at 12 kt, once', () => {
        const c = mapCtx(); const onAbort = vi.fn();
        c.beginDebrief(onAbort);
        c._updateOwnship(SIT(12));
        expect(c.isDebriefing()).toBe(false);
        expect(onAbort).toHaveBeenCalledTimes(1);
        c._updateOwnship(SIT(12));
        expect(onAbort).toHaveBeenCalledTimes(1);
    });
    it('aborts even with no fix', () => {
        const c = mapCtx(); const onAbort = vi.fn(); c._hideOwnship = vi.fn();
        c.beginDebrief(onAbort);
        c._updateOwnship({ ground_speed: 30, gps_fix_quality: 0 });
        expect(onAbort).toHaveBeenCalledTimes(1);
    });
    it('does not abort at 9 kt', () => {
        const c = mapCtx(); c.beginDebrief(() => {});
        c._updateOwnship(SIT(9));
        expect(c.isDebriefing()).toBe(true);
    });
    it('ignores speed on the home Stratux', () => {
        window.app.flightRecorder.isOnHomeStratux = () => true;
        const c = mapCtx(); c.beginDebrief(() => {});
        c._updateOwnship(SIT(12));
        expect(c.isDebriefing()).toBe(true);
    });
    it('a throwing isOnHomeStratux never stops own-ship updating', () => {
        window.app.flightRecorder.isOnHomeStratux = () => { throw new Error('storage'); };
        const c = mapCtx({ autoPan: true, followHold: false });
        c._updateOwnship(SIT(0)); c.map.panTo.mockClear(); c._lastFollowAt = 0;
        expect(() => c._updateOwnship(SIT(12, -79.5))).not.toThrow();
        expect(c.ownshipMarker.latlng).toEqual([35.0, -79.5]);
        expect(c.map.panTo).toHaveBeenCalled();
    });
    it('a throwing isOnHomeStratux fails safe: 12 kt still aborts and blocks', () => {
        window.app.flightRecorder.isOnHomeStratux = () => { throw new Error('storage'); };
        const c = mapCtx(); const onAbort = vi.fn();
        c.beginDebrief(onAbort);
        expect(() => c._updateOwnship(SIT(12))).not.toThrow();
        expect(c.isDebriefing()).toBe(false);
        expect(onAbort).toHaveBeenCalledTimes(1);
        expect(c.debriefBlocked()).toBe('flight');
    });
    it('a throwing isOnHomeStratux below 10 kt changes nothing', () => {
        const home = vi.fn(() => { throw new Error('storage'); });
        window.app.flightRecorder.isOnHomeStratux = home;
        const c = mapCtx(); c.beginDebrief(() => {});
        c._updateOwnship(SIT(9));
        expect(home).not.toHaveBeenCalled();
        expect(c.isDebriefing()).toBe(true);
        expect(c.debriefBlocked()).toBe(null);
    });
    it('endDebrief with a non-true argument (an Event, {}) restores the saved hold', () => {
        for (const arg of [{}, new Event('x'), 1, 'yes']) {
            const c = mapCtx({ autoPan: true, followHold: true });
            c.beginDebrief(() => {});
            c.endDebrief(arg);
            expect(c._followHold).toBe(true);
        }
    });
    it('aborts on flightsync:started', () => {
        const c = mapCtx(); const onAbort = vi.fn();
        c._installDebriefListener();
        c.beginDebrief(onAbort);
        window.dispatchEvent(new Event('flightsync:started'));
        expect(c.isDebriefing()).toBe(false);
        expect(onAbort).toHaveBeenCalledTimes(1);
        c._removeDebriefListener();
    });
    it('abort releases a saved follow hold and pans to own-ship; plain end restores it', () => {
        const c = mapCtx({ autoPan: true, followHold: true });
        c._updateOwnship(SIT(0)); c.map.panTo.mockClear();
        c.beginDebrief(() => {});
        c._updateOwnship(SIT(12));
        expect(c._followHold).toBe(false);
        expect(c._autoPan).toBe(true);
        expect(c.isDebriefing()).toBe(false);
        expect(c.map.panTo).toHaveBeenCalled();
        expect(autoPanSets).not.toHaveBeenCalled();
        const d = mapCtx({ autoPan: true, followHold: true });
        d._updateOwnship(SIT(0)); d.map.panTo.mockClear();
        d.beginDebrief(() => {}); d.endDebrief();
        expect(d._followHold).toBe(true);
        expect(d.map.panTo).not.toHaveBeenCalled();
    });
    it('flightsync:started after endDebrief does nothing', () => {
        const c = mapCtx(); const onAbort = vi.fn();
        c.beginDebrief(onAbort); c.endDebrief();
        window.dispatchEvent(new Event('flightsync:started'));
        expect(onAbort).not.toHaveBeenCalled();
    });
    it('destroy while debriefing ends it and fires onAbort once', () => {
        const c = mapCtx(); const onAbort = vi.fn();
        c.beginDebrief(onAbort);
        try { c.destroy(); } catch (_) { /* rest of destroy needs a real map */ }
        expect(c.isDebriefing()).toBe(false);
        expect(onAbort).toHaveBeenCalledTimes(1);
    });
    it('abort when not debriefing does not call onAbort', () => {
        const c = mapCtx(); const onAbort = vi.fn();
        c.beginDebrief(onAbort); c.endDebrief();
        c._abortDebrief();
        expect(onAbort).not.toHaveBeenCalled();
    });
    it('onAbort throwing does not escape', () => {
        const c = mapCtx(); c.beginDebrief(() => { throw new Error('x'); });
        expect(() => c._updateOwnship(SIT(20))).not.toThrow();
    });
});

describe('debriefBlocked', () => {
    it('blocked while recording', () => {
        window.app.flightRecorder.recording = true;
        const c = mapCtx();
        expect(c.debriefBlocked()).toBe('flight');
        expect(c.beginDebrief(() => {})).toBe(false);
        expect(c.isDebriefing()).toBe(false);
    });
    it('blocked within 5000 ms of fast GS, free after', () => {
        vi.useFakeTimers(); vi.setSystemTime(1e12);
        const c = mapCtx();
        c._updateOwnship(SIT(12));
        vi.setSystemTime(1e12 + 4999);
        expect(c.beginDebrief(() => {})).toBe(false);
        vi.setSystemTime(1e12 + 5001);
        expect(c.beginDebrief(() => {})).toBe(true);
    });
    it('home Stratux speed does not block', () => {
        window.app.flightRecorder.isOnHomeStratux = () => true;
        const c = mapCtx();
        c._updateOwnship(SIT(12));
        expect(c.debriefBlocked()).toBe(null);
    });
});

describe('flight-safety review 12-20: engine, recorder busy, home IP = flight Stratux', () => {
    /** A fake EngineClient: an EventTarget with lastData.data.RPM and readingAge (ms). */
    function engine(rpm, ageMs = 0) {
        const e = new EventTarget();
        e.lastData = { data: { RPM: rpm } };
        e.age = ageMs;
        Object.defineProperty(e, 'readingAge', { get() { return this.age; }, configurable: true });
        return e;
    }
    const reading = (e, rpm, ageMs = 0) => { e.lastData = { data: { RPM: rpm } }; e.age = ageMs; e.dispatchEvent(new Event('engine:data')); };

    it('fresh RPM >= 500 blocks a replay (engine), with no recorder running', () => {
        window.app.engineClient = engine(500);
        const c = mapCtx();
        expect(c.debriefBlocked()).toBe('engine');
        expect(c.beginDebrief(() => {})).toBe(false);
        expect(c.isDebriefing()).toBe(false);
    });
    it('RPM 499, a stale 900 RPM reading (6 s old) or no engine monitor does not block', () => {
        const c = mapCtx();
        window.app.engineClient = engine(499);
        expect(c.debriefBlocked()).toBe(null);
        window.app.engineClient = engine(900, 6000);
        expect(c.debriefBlocked()).toBe(null);
        window.app.engineClient = { lastData: null, readingAge: Infinity };
        expect(c.debriefBlocked()).toBe(null);
        delete window.app.engineClient;
        expect(c.debriefBlocked()).toBe(null);
    });
    it('an engine client that throws fails safe: blocked', () => {
        window.app.engineClient = { get lastData() { throw new Error('boom'); } };
        expect(mapCtx().debriefBlocked()).toBe('engine');
    });
    it('aborts when a fresh RPM >= 500 reading arrives during the replay (no Stratux, no recorder)', () => {
        const e = engine(0);
        window.app.engineClient = e;
        const c = mapCtx();
        const cb = vi.fn();
        expect(c.beginDebrief(cb)).toBe(true);
        reading(e, 450);
        expect(c.isDebriefing()).toBe(true);
        reading(e, 900, 6000);                 // stale: not evidence
        expect(c.isDebriefing()).toBe(true);
        reading(e, 900);
        expect(c.isDebriefing()).toBe(false);
        expect(cb).toHaveBeenCalledTimes(1);
        expect(c.map.getContainer().classList.contains('debrief-live-hidden')).toBe(false);
    });
    it('the engine listener is removed when the replay ends', () => {
        const e = engine(0);
        window.app.engineClient = e;
        const c = mapCtx();
        const cb = vi.fn();
        c.beginDebrief(cb);
        c.endDebrief();
        reading(e, 900);
        expect(cb).not.toHaveBeenCalled();
        expect(c._debriefEngineHandler).toBeFalsy();
    });
    it('home Stratux IP equal to the flight Stratux IP: speed is not exempt (aborts and blocks)', () => {
        global.Settings.homeStratuxIp = ' 192.168.10.1 ';
        global.Settings.stratuxIp = '192.168.10.1';
        window.app.flightRecorder.isOnHomeStratux = () => true;
        const c = mapCtx();
        const cb = vi.fn();
        c.beginDebrief(cb);
        c._updateOwnship(SIT(12));
        expect(cb).toHaveBeenCalledTimes(1);
        expect(c.isDebriefing()).toBe(false);
        expect(c.debriefBlocked()).toBe('flight');
    });
    it('a different home IP keeps the exemption', () => {
        global.Settings.homeStratuxIp = '192.168.1.212';
        global.Settings.stratuxIp = '192.168.10.1';
        window.app.flightRecorder.isOnHomeStratux = () => true;
        const c = mapCtx();
        const cb = vi.fn();
        c.beginDebrief(cb);
        c._updateOwnship(SIT(12));
        expect(cb).not.toHaveBeenCalled();
        expect(c.isDebriefing()).toBe(true);
    });
    it('recorder stopping or recovering blocks (saving)', () => {
        window.app.flightRecorder.busy = true;
        const c = mapCtx();
        expect(c.debriefBlocked()).toBe('saving');
        expect(c.beginDebrief(() => {})).toBe(false);
    });
    it('FlightRecorder.busy: true while stopping or recovering', () => {
        const r = Object.create(FlightRecorder.prototype);
        r._stopping = null; r._recovering = false;
        expect(r.busy).toBe(false);
        r._stopping = Promise.resolve();
        expect(r.busy).toBe(true);
        r._stopping = null; r._recovering = true;
        expect(r.busy).toBe(true);
    });
});

describe('FlightRecorder.isOnHomeStratux', () => {
    const mk = (on) => {
        global.Settings = { homeStratuxNoRecord: on, homeStratuxIp: '192.168.1.212' };
        const r = Object.create(FlightRecorder.prototype);
        r._stratux = { ip: '192.168.1.212', homeMode: 'home', situation: { timestamp: Date.now() } };
        r._homeLogged = true;
        return r;
    };
    it('matches _onHomeStratux and leaves _homeLogged alone', () => {
        const r = mk(true);
        expect(r.isOnHomeStratux()).toBe(true);
        expect(r._homeLogged).toBe(true);
        expect(r._onHomeStratux()).toBe(true);
        const off = mk(false);
        expect(off.isOnHomeStratux()).toBe(false);
        expect(off._homeLogged).toBe(true);
        expect(off._onHomeStratux()).toBe(false);
        expect(off._homeLogged).toBe(false);
    });
});

describe('live layers hidden during a debrief (class debrief-live-hidden)', () => {
    const CLS = 'debrief-live-hidden';
    const has = (c) => c.map.getContainer().classList.contains(CLS);

    it('beginDebrief adds the class; endDebrief removes it', () => {
        const c = mapCtx();
        expect(has(c)).toBe(false);
        c.beginDebrief(() => {});
        expect(has(c)).toBe(true);
        c.endDebrief();
        expect(has(c)).toBe(false);
    });
    it('_abortDebrief removes it', () => {
        const c = mapCtx();
        c.beginDebrief(() => {});
        c._abortDebrief();
        expect(has(c)).toBe(false);
    });
    it('the flightsync:started fail-safe removes it', () => {
        const c = mapCtx();
        c.beginDebrief(() => {});
        window.dispatchEvent(new Event('flightsync:started'));
        expect(has(c)).toBe(false);
    });
    it('still removed when _removeDebriefListener throws', () => {
        const c = mapCtx();
        c.beginDebrief(() => {});
        c._removeDebriefListener = () => { throw new Error('boom'); };
        c.endDebrief();
        expect(has(c)).toBe(false);
    });
    it('still removed when map.setView throws', () => {
        const c = mapCtx();
        c.beginDebrief(() => {});
        c.map.setView = () => { throw new Error('boom'); };
        c.endDebrief();
        expect(has(c)).toBe(false);
    });
    it('removal is the first step of endDebrief', () => {
        const src = read('web/cockpit/map.js');
        const body = src.slice(src.indexOf('    endDebrief('));
        expect(body.indexOf("step('live layers'")).toBeGreaterThan(-1);
        expect(body.indexOf("step('live layers'")).toBeLessThan(body.indexOf("step('listener'"));
    });
    it('a refused beginDebrief adds no class', () => {
        const c = mapCtx();
        window.app.flightRecorder.recording = true;
        expect(c.beginDebrief(() => {})).toBe(false);
        expect(has(c)).toBe(false);
    });
    it('a map without getContainer still begins and ends', () => {
        const c = mapCtx();
        delete c.map.getContainer;
        expect(c.beginDebrief(() => {})).toBe(true);
        c.endDebrief();
        expect(c.isDebriefing()).toBe(false);
    });
    it('_onTrafficTap returns false while debriefing even with a marker at the point', () => {
        const c = mapCtx();
        const marker = { getLatLng: () => [35, -80] };
        c.trafficMarkers = new Map([['abc123', marker]]);
        c.stratux = { traffic: new Map([['abc123', { hex: 'abc123' }]]) };
        c._showTrafficPopup = vi.fn();
        const pt = { x: 500, y: 300 };
        expect(c._onTrafficTap(pt)).toBe(true);   // control: not debriefing
        c._showTrafficPopup.mockClear();
        c.beginDebrief(() => {});
        expect(c._onTrafficTap(pt)).toBe(false);
        expect(c._showTrafficPopup).not.toHaveBeenCalled();
        c.endDebrief();
    });
    it('an open traffic popup is closed by beginDebrief', () => {
        const c = mapCtx();
        const popup = { id: 'p' };
        c._trafficPopup = popup;
        c.beginDebrief(() => {});
        expect(c.map.closePopup).toHaveBeenCalledWith(popup);
        expect(c._trafficPopup).toBe(null);
        c.endDebrief();
    });
});

describe('live radar tile layers carry className live-radar-tiles', () => {
    it('InetRadarSource layers', () => {
        const made = [];
        global.L = { tileLayer: (url, o) => { const l = { options: o, addTo() { return l; }, setOpacity() {} }; made.push(l); return l; } };
        global.Settings = { radarOpacity: 0.5 };
        new InetRadarSource({ hasLayer: () => false }, null, null);
        expect(made.length).toBeGreaterThan(0);
        for (const l of made) expect(l.options.className).toBe('live-radar-tiles');
    });
    it('CockpitMap.radarLayer options (source)', () => {
        const src = read('web/cockpit/map.js');
        const i = src.indexOf('this.radarLayer = L.tileLayer(');
        expect(src.slice(i, i + 700)).toContain("className: 'live-radar-tiles'");
    });
});

describe('other live layer hooks (source assertions)', () => {
    it('CB hull and storm-motion arrow carry cb-build', () => {
        const src = read('web/cockpit/fisb-nexrad.js');
        const hull = src.indexOf('const poly = L.polygon(');
        expect(src.slice(hull, hull + 300)).toContain("className: 'cb-build'");
        const arrow = src.indexOf('const arrow = L.polyline(');
        expect(src.slice(arrow, arrow + 300)).toContain("className: 'cb-build'");
    });
    it('METAR dot carries live-wx-dot', () => {
        const src = read('web/cockpit/vector-map-layers.js');
        const i = src.indexOf('const dot = L.circleMarker(');
        expect(src.slice(i, i + 400)).toContain("className: 'live-wx-dot'");
    });
    it('lightning marks its renderer container live-lightning on every add', () => {
        const added = [];
        const handlers = {};
        const canvas = { _container: null, on(ev, fn) { handlers[ev] = fn; return canvas; }, getPane: () => null };
        global.L = { layerGroup: () => ({}), canvas: () => canvas };
        const Lightning = new Function(read('web/cockpit/lightning.js') + '\nreturn LightningLayer;')();
        new Lightning();
        expect(typeof handlers.add).toBe('function');
        // Leaflet fires 'add' after onAdd, so the container exists; a new one is built after each remove.
        for (let n = 0; n < 2; n++) {
            canvas._container = document.createElement('canvas');
            handlers.add.call(canvas);
            added.push(canvas._container.classList.contains('live-lightning'));
        }
        expect(added).toEqual([true, true]);
    });
});
