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
const CockpitMap = new Function(read('web/cockpit/map.js') + '\nreturn CockpitMap;')();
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
    c.map = {
        getSize: () => ({ x: 1000, y: 600 }),
        latLngToContainerPoint: ([lat, lon]) => ({ x: 500 + (lon + 80) * 4000, y: 300 - (lat - 35) * 4000 }),
        panTo: vi.fn(),
        setView: vi.fn(),
        getCenter: () => center,
        getZoom: () => 11,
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
