/**
 * Flight Data Map / Engine switch (web/cockpit/flight-plots.js) with the real FlightReplay and a
 * fake CockpitMap + Leaflet. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const load = (file, name) => new Function(readFileSync(file, 'utf8') + `\nreturn ${name};`)();
globalThis.wireTap = load('web/shared/tap-utils.js', 'wireTap');
globalThis.wireIsolatedTap = load('web/shared/tap-utils.js', 'wireIsolatedTap');
globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
globalThis.FlightReplayData = load('web/cockpit/flight-replay-data.js', 'FlightReplayData');
globalThis.FlightReplay = load('web/cockpit/flight-replay.js', 'FlightReplay');
globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-normal-store.js', 'utf8') + '\nreturn { FlightNormalStore, FlightNormalCache };')());
Object.assign(globalThis, new Function(readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')());
globalThis.FlightPlotsList = load('web/cockpit/flight-plots-list.js', 'FlightPlotsList');
globalThis.FlightPlotsOverview = load('web/cockpit/flight-plots-overview.js', 'FlightPlotsOverview');
const FlightPlots = load('web/cockpit/flight-plots.js', 'FlightPlots');
const TabBar = load('web/cockpit/tab-bar.js', 'TabBar');

class StubChart {
    constructor(canvas, cfg) { this.canvas = canvas; this.config = cfg; this.options = cfg.options; this.data = cfg.data; }
    update() {}
    destroy() {}
}

const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => body });
const NAME = '20261207_KLKR-KLKR.csv';

/** n rows at 1 s from 15:00:00Z heading east at 100 kt; withPos false leaves out latitude/longitude. */
function csv(n, withPos = true) {
    const cols = ['Zulu_Time', 'date', 'RPM', 'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'];
    if (withPos) cols.push('latitude', 'longitude', 'speed_kts', 'course', 'altitude_ft');
    const lines = [cols.join(',')];
    for (let i = 0; i < n; i++) {
        const t = `${String(15 + Math.floor(i / 3600)).padStart(2, '0')}:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
        const r = [t, '2026-12-07', 2400, 350, 360, 355, 345, 1400, 1410, 1420, 1430];
        if (withPos) r.push((35 + (i % 5) * 1e-5).toFixed(5), (-80 + i * 0.0002).toFixed(5), 100, 90, 3000);
        lines.push(r.join(','));
    }
    return lines.join('\n') + '\n';
}

let fp, cm, layers, aborter, fetchMock, blocked;
function setupMap() {
    layers = { added: 0, removed: 0, live: 0, maxLive: 0 };
    globalThis.L = {
        layerGroup: (c) => ({ children: [...(c || [])] }),
        polyline: (ll, o) => ({ latlngs: ll, o, setLatLngs() { return this; } }),
        divIcon: (o) => ({ ...o }),
        marker: (ll, o) => ({ ll, options: { ...o }, setLatLng() { return this; }, setIcon() { return this; } }),
        DomEvent: { disableClickPropagation() {} },
    };
    const mapObj = {
        container: document.createElement('div'),
        getContainer() { return this.container; },
        addLayer: vi.fn(() => { layers.added++; layers.live++; layers.maxLive = Math.max(layers.maxLive, layers.live); }),
        removeLayer: vi.fn(() => { layers.removed++; layers.live--; }),
        fitBounds: vi.fn(), panTo: vi.fn(),
        getBounds: () => ({ getSouth: () => 34.9, getNorth: () => 35.1, getWest: () => -80.1, getEast: () => -79.9 }),
        on: vi.fn(), off: vi.fn(),
    };
    document.body.appendChild(mapObj.container);
    blocked = null; aborter = null;
    cm = {
        map: mapObj,
        beginDebrief: vi.fn((cb) => { if (blocked) return false; aborter = cb; return true; }),
        endDebrief: vi.fn(),
        debriefBlocked: () => blocked,
    };
    window.app = { flightRecorder: { recording: false, fileName: null }, cockpitMap: cm };
    const ctl = document.createElement('div');
    ctl.className = 'leaflet-control-container';
    document.body.appendChild(ctl);
}
function setupFetch(text) {
    fetchMock = vi.fn(async (url) => {
        if (url === 'http://localhost:9090/flights/list') return ok([{ name: NAME, size_bytes: text.length, modified_ms: 1 }]);
        return ok(text);
    });
    globalThis.fetch = fetchMock;
}
const page = () => document.querySelector('.fp-page');
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
const mapBtn = () => page().querySelector('.fp-view-map');
const engineBtn = () => page().querySelector('.fp-view-engine');
const barEngine = () => document.querySelector('.fr-bar .fr-engine');
const reason = () => page().querySelector('.fp-view-reason').textContent;
const controlsHidden = () => document.querySelector('.leaflet-control-container').style.display === 'none';
// jsdom's localStorage storage-event timers show up in getTimerCount, so compare against a baseline.
let baseTimers;

async function openFlight(text = csv(120)) {
    setupFetch(text);
    await fp.open(NAME);
}

beforeEach(() => {
    document.body.innerHTML = '';
    localStorage.clear();
    globalThis.Chart = StubChart;
    setupMap();
    fp = new FlightPlots();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Map / Engine switch', () => {
    it('Map hides the page, begins the debrief and shows the map controls; the bar Engine brings the page back at the moment', async () => {
        await openFlight();
        fp._setRange({ min: fp._bounds.min, max: fp._bounds.min + 30000 });
        const width = fp._range.max - fp._range.min;
        click(mapBtn());
        expect(page().classList.contains('debrief-away')).toBe(true);
        expect(cm.beginDebrief).toHaveBeenCalledTimes(1);
        expect(typeof cm.beginDebrief.mock.calls[0][0]).toBe('function');
        expect(controlsHidden()).toBe(false);
        fp._replay.seek(fp._bounds.min + 100000);
        click(barEngine());
        expect(page().classList.contains('debrief-away')).toBe(false);
        expect(controlsHidden()).toBe(true);
        expect(fp._readoutT).toBe(fp._data.times[100]);
        expect(fp._range.min).toBeLessThanOrEqual(fp._readoutT);
        expect(fp._range.max).toBeGreaterThanOrEqual(fp._readoutT);
        expect(fp._range.max - fp._range.min).toBeCloseTo(width, 0);
        expect(fp._range.min).toBeGreaterThanOrEqual(fp._bounds.min);
        expect(fp._range.max).toBeLessThanOrEqual(fp._bounds.max);
    });

    it('a chart cursor at t starts the replay at t', async () => {
        await openFlight();
        fp._setReadout(fp._data.times[42]);
        click(mapBtn());
        expect(fp._replay.momentMs).toBe(fp._data.times[42]);
    });

    it('a real tab tap (TabBar._selectTab) stops the replay and leaves no .debrief-away', async () => {
        const lb = document.createElement('div');
        lb.className = 'logbook-page visible lb-test';
        document.body.appendChild(lb);
        await openFlight();
        click(mapBtn());
        expect(page().classList.contains('debrief-away')).toBe(true);
        const tb = Object.create(TabBar.prototype);
        tb._tabBar = document.createElement('div');
        tb._comps = { flightPlots: fp };
        tb._closeMoreDrawer = vi.fn();
        tb._selectTab('map', null);
        expect(cm.endDebrief).toHaveBeenCalled();
        expect(document.querySelector('.fr-bar')).toBeNull();
        expect(document.querySelector('.debrief-away')).toBeNull();
    });

    it('no latitude/longitude: Map disabled with its reason, beginDebrief never called', async () => {
        await openFlight(csv(120, false));
        expect(mapBtn().getAttribute('aria-disabled')).toBe('true');
        expect(mapBtn().title).toBe('No GPS position in this recording');
        expect(reason()).toBe('No GPS position in this recording');
        click(mapBtn());
        expect(cm.beginDebrief).not.toHaveBeenCalled();
        expect(page().classList.contains('debrief-away')).toBe(false);
    });

    it('debriefBlocked flight: reason shown on tap, nothing hidden; re-checked on the next tap', async () => {
        await openFlight();
        expect(reason()).toBe('');
        blocked = 'flight';
        click(mapBtn());
        expect(reason()).toBe('Not available during a flight');
        expect(mapBtn().title).toBe('Not available during a flight');
        expect(cm.beginDebrief).not.toHaveBeenCalled();
        expect(page().classList.contains('debrief-away')).toBe(false);
        expect(controlsHidden()).toBe(true);
        blocked = null;
        click(mapBtn());
        expect(cm.beginDebrief).toHaveBeenCalledTimes(1);
        expect(reason()).toBe('');
    });

    it('engine running / recorder saving: each shows its own reason, nothing hidden', async () => {
        await openFlight();
        blocked = 'engine';
        click(mapBtn());
        expect(reason()).toBe('Not available with the engine running');
        expect(cm.beginDebrief).not.toHaveBeenCalled();
        blocked = 'saving';
        click(mapBtn());
        expect(reason()).toBe('Saving the last flight \u2014 try again in a moment');
        expect(page().classList.contains('debrief-away')).toBe(false);
        blocked = null;
        click(mapBtn());
        expect(cm.beginDebrief).toHaveBeenCalledTimes(1);
    });

    it('beginDebrief refusing at tap time undoes the away classes and shows the reason', async () => {
        await openFlight();
        cm.beginDebrief.mockImplementationOnce(() => false);
        click(mapBtn());
        expect(page().classList.contains('debrief-away')).toBe(false);
        expect(controlsHidden()).toBe(true);
        expect(reason()).toBe('Not available during a flight');
    });

    it('a logbook page behind is hidden on Map, back on Engine and after hide()', async () => {
        const lb = document.createElement('div');
        lb.className = 'logbook-page visible lb-test';
        document.body.appendChild(lb);
        await openFlight();
        click(mapBtn());
        expect(lb.classList.contains('debrief-away')).toBe(true);
        click(barEngine());
        expect(lb.classList.contains('debrief-away')).toBe(false);
        click(mapBtn());
        expect(lb.classList.contains('debrief-away')).toBe(true);
        fp.hide();
        expect(lb.classList.contains('debrief-away')).toBe(false);
        expect(document.querySelector('.debrief-away')).toBeNull();
    });
});

describe('leaving while the replay plays', () => {
    const playing = async () => {
        vi.useFakeTimers();
        await openFlight();
        baseTimers = vi.getTimerCount();
        click(mapBtn());
        fp._replay.play();
        expect(vi.getTimerCount()).toBeGreaterThan(baseTimers);
    };
    const clean = () => {
        expect(fp._replay._timer).toBeNull();          // the replay's tick; list loading may add its own timers
        expect(vi.getTimerCount()).toBeLessThanOrEqual(baseTimers + 1);
        expect(cm.endDebrief).toHaveBeenCalled();
        expect(document.querySelector('.debrief-away')).toBeNull();
        expect(document.querySelector('.fr-bar')).toBeNull();
    };
    it('hide()', async () => { await playing(); fp.hide(); clean(); });
    it('_backToList()', async () => { await playing(); fp._backToList(); clean(); });
    it('open(other)', async () => { await playing(); fp.open('bad name'); clean(); });
    it('show()', async () => { await playing(); fp.show(); clean(); });
    it('the map calling onAbort', async () => {
        await playing();
        cm.endDebrief.mockClear();
        aborter();                                    // the map gave the view back: no endDebrief from us
        expect(cm.endDebrief).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(baseTimers);
        expect(document.querySelector('.debrief-away')).toBeNull();
        expect(page().classList.contains('visible')).toBe(false);
    });
});

describe('the map ending the replay by itself returns to a clean map (review findings)', () => {
    /** A real TabBar whose other pages are spies: the abort must not close them. */
    function tabBar(extra = {}) {
        const tb = Object.create(TabBar.prototype);
        tb._tabBar = document.createElement('div');
        for (const id of ['map', 'more', 'eng']) {
            const b = document.createElement('button');
            b.className = 'tab-btn' + (id === 'more' ? ' active' : '');
            b.dataset.tab = id;
            tb._tabBar.appendChild(b);
        }
        tb._comps = { flightPlots: fp, ...extra };
        tb._closeMoreDrawer = vi.fn();
        tb._moreBackdrop = document.createElement('div');
        window.app.tabBar = tb;
        return tb;
    }
    const activeTab = () => window.app.tabBar._tabBar.querySelector('.tab-btn.active')?.dataset.tab;

    it('opened from the logbook: the logbook does not come back over the map; MAP is selected', async () => {
        const lb = document.createElement('div');
        lb.className = 'logbook-page visible lb-test';
        document.body.appendChild(lb);
        const logbook = { _el: lb, hide: vi.fn(() => { lb.classList.remove('visible'); }) };
        window.app.logbook = logbook;
        tabBar({ logbook });
        await openFlight();
        click(mapBtn());
        expect(lb.classList.contains('debrief-away')).toBe(true);
        aborter();
        expect(logbook.hide).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.logbook-page.visible')).toBeNull();
        expect(document.querySelector('.debrief-away')).toBeNull();
        expect(page().classList.contains('visible')).toBe(false);
        expect(controlsHidden()).toBe(false);
        expect(activeTab()).toBe('map');
    });

    it('pages opened during the replay without the tab bar stay open (plates, fuel, IFR clearance)', async () => {
        const plates = { closeViewer: vi.fn() }, fuel = { hide: vi.fn() }, clr = { hide: vi.fn() };
        const logbook = { _el: document.createElement('div'), hide: vi.fn() };   // not set aside: not closed either
        window.app.logbook = logbook;
        tabBar({ approachCharts: plates, fuelOverlay: fuel, ifrClearance: clr, logbook });
        await openFlight();
        click(mapBtn());
        aborter();
        expect(plates.closeViewer).not.toHaveBeenCalled();
        expect(fuel.hide).not.toHaveBeenCalled();
        expect(clr.hide).not.toHaveBeenCalled();
        expect(logbook.hide).not.toHaveBeenCalled();
        expect(page().classList.contains('visible')).toBe(false);
        expect(activeTab()).toBe('map');
    });

    it('closes the airport panel (it may show the recorded METAR)', async () => {
        const airportPopup = { close: vi.fn() };
        window.app.airportPopup = airportPopup;
        await openFlight();
        click(mapBtn());
        aborter();
        expect(airportPopup.close).toHaveBeenCalledTimes(1);
    });

    it('no tab bar (or it throws): the page still closes', async () => {
        window.app.tabBar = { _setActiveTab: () => { throw new Error('boom'); }, selectTab: () => { throw new Error('boom'); } };
        window.app.airportPopup = { close: () => { throw new Error('boom'); } };
        await openFlight();
        click(mapBtn());
        aborter();
        expect(page().classList.contains('visible')).toBe(false);
        expect(document.querySelector('.debrief-away')).toBeNull();
    });

    it('hide() throwing: the page is still closed, set-aside pages restored, map controls shown', async () => {
        const lb = document.createElement('div');
        lb.className = 'logbook-page visible lb-test';
        document.body.appendChild(lb);
        await openFlight();
        click(mapBtn());
        fp._destroyCharts = () => { throw new Error('boom'); };
        aborter();
        expect(page().classList.contains('visible')).toBe(false);
        expect(document.querySelector('.debrief-away')).toBeNull();
        expect(controlsHidden()).toBe(false);
    });
});

describe('round trips and abort on the Engine view', () => {
    it('Map -> Engine -> Map five times on 11,000 rows: one parse, one debrief, one layer group', async () => {
        const parse = vi.spyOn(FlightPlotsData, 'parseCsv');
        await openFlight(csv(11000));
        expect(parse).toHaveBeenCalledTimes(1);
        const fetches = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes(NAME)).length;
        const f0 = fetches();
        for (let i = 0; i < 5; i++) {
            click(mapBtn());
            expect(layers.live).toBe(1);
            click(barEngine());
        }
        click(mapBtn());
        expect(parse).toHaveBeenCalledTimes(1);
        expect(fetches()).toBe(f0);
        expect(layers.maxLive).toBe(1);
        expect(layers.added).toBe(1);
        expect(cm.beginDebrief).toHaveBeenCalledTimes(1);
    });

    it('the Engine switch button in the title bar changes nothing on the Engine view', async () => {
        await openFlight();
        click(engineBtn());
        expect(cm.beginDebrief).not.toHaveBeenCalled();
        expect(page().classList.contains('debrief-away')).toBe(false);
    });

    it('the map aborting while on the Engine view closes Flight Data; the next open starts a fresh replay', async () => {
        vi.useFakeTimers();
        await openFlight();
        baseTimers = vi.getTimerCount();
        click(mapBtn());
        click(barEngine());
        expect(fp._replay.suspended).toBe(true);
        aborter();
        expect(page().classList.contains('visible')).toBe(false);
        expect(document.querySelector('.debrief-away')).toBeNull();
        expect(vi.getTimerCount()).toBe(baseTimers);
        vi.useRealTimers();
        await openFlight();
        click(mapBtn());
        expect(cm.beginDebrief).toHaveBeenCalledTimes(2);
        expect(page().classList.contains('debrief-away')).toBe(true);
        expect(fp._replay.suspended).toBe(false);
    });
});
