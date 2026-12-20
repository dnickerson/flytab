/**
 * FlightReplay: recorded traffic, ADS-B radar and METAR dots on the replay, and the TRAFFIC /
 * WEATHER switches. Synthetic data only (no real recorded file); fake Leaflet, map and fetch.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
globalThis.DiagLog = { log: vi.fn() };
globalThis.wireTap = (el, fn) => el.addEventListener('click', fn);
globalThis.FlightPlotsData = new Function(read('web/cockpit/flight-plots-data.js') + '\nreturn FlightPlotsData;')();
globalThis.FlightReplayData = new Function(read('web/cockpit/flight-replay-data.js') + '\nreturn FlightReplayData;')();
globalThis.FisbNexrad = {
    REGIONAL_HOLD_MS: 900000, CONUS_HOLD_MS: 1800000,
    _productOf: (b) => (b.radarType === 64 || b.scale > 0) ? 'conus' : 'regional',
};
{
    const m = new Function(read('web/cockpit/flight-replay-layers.js') + '\nreturn { FlightReplayLayers, FlightReplayRadar };')();
    globalThis.FlightReplayLayers = m.FlightReplayLayers;
    globalThis.FlightReplayRadar = m.FlightReplayRadar;
}
globalThis.VectorMapLayers = new Function(read('web/cockpit/vector-map-layers.js') + '\nreturn VectorMapLayers;')();
// The live arrow is numbers and a colour constant only; the fake keeps that shape.
globalThis.CockpitMap = { _trafficSvg: (h, c, x) => `<svg data-h="${h}" data-c="${c}" data-x="${x}"></svg>` };
const FlightReplay = new Function(read('web/cockpit/flight-replay.js') + '\nreturn FlightReplay;')();

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const NAME = '20260101_KAAA-KBBB.csv';
const enc = new TextEncoder();

/** n rows at 1 s; heading east along lat 35 at 3000 ft. */
function makeData(n) {
    const times = new Float64Array(n), cols = {};
    for (const k of ['latitude', 'longitude', 'speed_kts', 'course', 'altitude_ft', 'RPM', 'MP', 'Fuel Flow',
        'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'Final_Percent_Power']) cols[k] = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        times[i] = T0 + i * 1000;
        cols.latitude[i] = 35; cols.longitude[i] = -80 + i * 0.0002;
        cols.speed_kts[i] = 100; cols.course[i] = 90; cols.altitude_ft[i] = 3000;
        cols.RPM[i] = 2400; cols.MP[i] = 24; cols['Fuel Flow'][i] = 9;
        for (let k = 1; k <= 4; k++) { cols['CHT ' + k][i] = 350; cols['EGT ' + k][i] = 1400; }
        cols.Final_Percent_Power[i] = 71;
    }
    return { times, columns: cols };
}

const inten = (v) => Array.from({ length: 128 }, () => v);
const blk = (lat, lon, v) => ({ lat, lon, h: 4, w: 48, intensity: inten(v), radarType: 0, scale: 0 });
const TRAFFIC = [
    JSON.stringify({ t: 2, ts: T0 + 2000, targets: [
        { icao: 'A1B2C3', cs: 'N12', lat: 35.001, lon: -79.999, altFt: 3300, hdg: 90 },
        { icao: 'BBBBBB', cs: '<b>x', lat: 35.2, lon: -79.5, altFt: 3200, hdg: 180 },
        { icao: 'CCCCCC', cs: 'HIGH1', lat: 35.1, lon: -79.9, altFt: 12000, hdg: 0 },
    ] }),
    JSON.stringify({ t: 8, ts: T0 + 8000, targets: [   // A1B2C3 moved; BBBBBB where it was
        { icao: 'A1B2C3', cs: 'N12', lat: 35.003, lon: -79.997, altFt: 3300, hdg: 90 },
        { icao: 'BBBBBB', cs: '<b>x', lat: 35.2, lon: -79.5, altFt: 3200, hdg: 180 },
    ] }),
].join('\n') + '\n';
const WEATHER = [
    JSON.stringify({ version: 1, t0: T0 / 1000 }),
    JSON.stringify({ t: 1, type: 'nexrad', dataTime: 'x', blocks: [blk(35.1, -80.1, 3)] }),
    JSON.stringify({ t: 50, type: 'nexrad', dataTime: 'x', blocks: [blk(35.1, -80.1, 5)] }),
    JSON.stringify({ t: 1, type: 'metar', icao: 'KLKR', raw: 'RAW1', observed_at: 'o1', cat: 'VFR' }),
    JSON.stringify({ t: 30, type: 'metar', icao: 'KLKR', raw: 'RAW2', observed_at: 'o2', cat: 'IFR' }),
    JSON.stringify({ t: 1, type: 'metar', icao: 'KNOP', raw: 'RAW3', observed_at: 'o3', cat: 'MVFR' }),
].join('\n') + '\n';

/** A fake fetch Response whose body yields one chunk. */
function resp(text, { ok = true, status = 200 } = {}) {
    const q = [enc.encode(text)];
    return {
        ok, status, headers: { get: () => null },
        body: { getReader: () => ({
            read: () => Promise.resolve(q.length ? { done: false, value: q.shift() } : { done: true, value: undefined }),
            cancel: vi.fn(),
        }) },
    };
}

let markers, groups, circles, mapObj, handlers, cm, onAbortFromMap, hold, fetchCalls, overlayPane;
let fetchImpl;
function setup() {
    markers = []; groups = []; circles = []; handlers = {}; fetchCalls = [];
    const mkGroup = (children) => {
        const g = { children: [...(children || [])],
            addLayer: vi.fn(function (l) { this.children.push(l); return this; }),
            removeLayer: vi.fn(function (l) { this.children = this.children.filter((c) => c !== l); return this; }),
            clearLayers: vi.fn(function () { this.children = []; return this; }) };
        groups.push(g); return g;
    };
    globalThis.L = {
        layerGroup: mkGroup,
        polyline: (latlngs, o) => ({ latlngs, o, setLatLngs: vi.fn(function (l) { this.latlngs = l; return this; }) }),
        divIcon: (o) => ({ ...o }),
        marker: (ll, o) => { const m = { ll, options: { ...o }, setLatLng: vi.fn(function (p) { this.ll = p; return this; }), setIcon: vi.fn(function (i) { this.options.icon = i; return this; }) }; markers.push(m); return m; },
        circleMarker: (ll, o) => { const c = { ll, options: { ...o } }; circles.push(c); return c; },
        DomEvent: { disableClickPropagation: vi.fn() },
    };
    overlayPane = document.createElement('div');
    overlayPane.appendChild(document.createElement('svg'));   // the track's renderer, already there
    mapObj = {
        container: document.createElement('div'),
        getContainer() { return this.container; },
        getPanes: () => ({ overlayPane }),
        size: { x: 800, y: 600 },
        getSize() { return { ...this.size }; },
        addLayer: vi.fn(), removeLayer: vi.fn(),
        fitBounds: vi.fn(), panTo: vi.fn(),
        getBounds: () => ({ getSouth: () => 34.9, getNorth: () => 35.1, getWest: () => -80.1, getEast: () => -79.9 }),
        on: vi.fn((n, f) => { handlers[n] = f; }), off: vi.fn((n, f) => { if (handlers[n] === f) delete handlers[n]; }),
    };
    document.body.appendChild(mapObj.container);
    onAbortFromMap = null; hold = false;
    cm = {
        map: mapObj,
        _showTrafficAlt: true,
        beginDebrief: vi.fn((cb) => { onAbortFromMap = cb; hold = true; return true; }),
        endDebrief: vi.fn(() => { hold = false; }),
        isDebriefing: () => hold,
        // As map.js: endDebrief (its setView fires moveend first), then the owner's callback.
        _abortDebrief() { if (!hold) return; const cb = onAbortFromMap; hold = false; if (handlers.moveend) handlers.moveend(); cb(); },
        debriefBlocked: () => null,
    };
    window.app = {
        fisbNexrad: { _drawToTarget: vi.fn() },
        vectorLayers: { _aptPositions: new Map([['KLKR', { lat: 35, lon: -80, tower: true }]]) },
        airportPopup: { setReplayWx: vi.fn(), replayMomentChanged: vi.fn(), replayEnded: vi.fn() },
    };
    globalThis.CockpitConfig = { raw: { traffic: { maxAboveAlt: 5000, maxBelowAlt: 5000, showCallsign: true } } };
    fetchImpl = (url) => {
        if (url.endsWith('_traffic.ndjson')) return resp(TRAFFIC);
        if (url.endsWith('_weather.ndjson')) return resp(WEATHER);
        return resp('', { ok: false, status: 404 });
    };
    // The file listing (GET /flights/logs, used for the start-time name fallback) is answered 404 here and is not
    // counted in fetchCalls; the fallback has its own tests in flight-replay-layers-fallback.test.js.
    globalThis.fetch = vi.fn(async (url, o) => {
        if (url.endsWith('/flights/logs')) return resp('', { ok: false, status: 404 });
        fetchCalls.push({ url, signal: o && o.signal });
        return fetchImpl(url);
    });
    HTMLCanvasElement.prototype.getContext = function () { return { fake: true }; };
}

const bar = () => document.querySelector('.fr-bar');
const sw = (kind) => bar().querySelector(`.fr-layer[data-layer="${kind}"]`);
const trafficMarkers = () => markers.filter((m) => m.options.icon && m.options.icon.className === 'fr-traffic');
const canvas = () => overlayPane.querySelector('canvas.fr-radar');
const loaded = () => vi.waitFor(() => {
    expect(sw('traffic').textContent).not.toContain('…');
    expect(sw('weather').textContent).not.toContain('…');
});
const open = (extra = {}) => {
    const r = new FlightReplay(cm);
    expect(r.start({ data: makeData(100), momentMs: T0 + 5000, onEngine() {}, onAbort() {}, name: NAME, ...extra })).toBe(true);
    return r;
};
/** The traffic and weather groups are the ones the replay added after its track group. */
const added = () => mapObj.addLayer.mock.calls.map((c) => c[0]);
const trafficGroup = () => added().find((g) => g.children.some((c) => c.options?.icon?.className === 'fr-traffic'));
const dotGroup = () => added().find((g) => g.children.some((c) => c.options?.className === 'fr-wx-dot'));

beforeEach(() => { localStorage.clear(); setup(); });
afterEach(() => { document.body.innerHTML = ''; delete window.app; delete globalThis.fetch; });

describe('start and loading', () => {
    it('start returns true before the load resolves; both switches show … and are disabled', () => {
        fetchImpl = () => new Promise(() => {});   // never answers
        const r = open();
        expect(sw('traffic').textContent).toBe('TRAFFIC …');
        expect(sw('weather').textContent).toBe('WEATHER …');
        expect(sw('traffic').disabled).toBe(true);
        expect(sw('weather').disabled).toBe(true);
        // At the end of the control row, before Engine.
        const row = sw('traffic').parentNode;
        const btns = [...row.querySelectorAll('button')].map((b) => b.className);
        expect(btns.slice(-3)).toEqual(['fr-btn fr-layer', 'fr-btn fr-layer', 'fr-btn fr-engine']);
        expect(window.app.airportPopup.setReplayWx).toHaveBeenCalledWith(expect.any(Function));
        r.stop();
    });

    it('fetches the two companion files of the named CSV', async () => {
        const r = open();
        await loaded();
        expect(fetchCalls.map((c) => c.url).sort()).toEqual([
            'http://localhost:9090/flights/20260101_KAAA-KBBB_traffic.ndjson',
            'http://localhost:9090/flights/20260101_KAAA-KBBB_weather.ndjson',
        ]);
        r.stop();
    });

    it("passes the flight's first time to load", () => {
        const orig = FlightReplayLayers.load;
        let seen = null;
        FlightReplayLayers.load = (n, o) => { seen = o; return new Promise(() => {}); };
        try {
            const data = makeData(100);
            const r = new FlightReplay(cm);
            expect(r.start({ data, momentMs: T0 + 5000, onEngine() {}, onAbort() {}, name: NAME })).toBe(true);
            expect(seen.startMs).toBe(data.times[0]);
            expect(seen.startMs).toBe(T0);
            r.stop();
        } finally { FlightReplayLayers.load = orig; }
    });

    it('no name (or an unaccepted one): both switches NONE, nothing fetched, start still true', () => {
        const r = open({ name: '../x.csv' });
        expect(sw('traffic').textContent).toBe('TRAFFIC NONE');
        expect(sw('weather').textContent).toBe('WEATHER NONE');
        expect(sw('traffic').disabled).toBe(true);
        expect(fetchCalls).toHaveLength(0);
        r.stop();
    });

    it('a load that throws leaves both switches NONE and start still true', async () => {
        const orig = FlightReplayLayers.load;
        FlightReplayLayers.load = () => { throw new Error('boom'); };
        try {
            const r = open();
            await Promise.resolve();
            expect(sw('traffic').textContent).toBe('TRAFFIC NONE');
            expect(sw('weather').textContent).toBe('WEATHER NONE');
            r.stop();
        } finally { FlightReplayLayers.load = orig; }
    });

    it('a load that rejects leaves both switches NONE', async () => {
        const orig = FlightReplayLayers.load;
        FlightReplayLayers.load = () => Promise.reject(new Error('boom'));
        try {
            const r = open();
            await vi.waitFor(() => expect(sw('traffic').textContent).toBe('TRAFFIC NONE'));
            expect(sw('weather').textContent).toBe('WEATHER NONE');
            r.stop();
        } finally { FlightReplayLayers.load = orig; }
    });
});

describe('traffic', () => {
    it('draws one marker per styled target; the bad callsign is dropped, N12 is text, no markup anywhere', async () => {
        const r = open();
        await loaded();
        expect(sw('traffic').textContent).toBe('TRAFFIC');
        expect(sw('traffic').classList.contains('fr-on')).toBe(true);
        const tm = trafficMarkers();
        // CCCCCC is 9000 ft above: outside the 5000 ft band.
        expect(tm.map((m) => m.options.icon.html.dataset.icao).sort()).toEqual(['A1B2C3', 'BBBBBB']);
        for (const m of tm) {
            expect(m.options.interactive).toBe(false);
            expect(m.options.icon.html.outerHTML).not.toContain('<b>');
        }
        const n12 = tm.find((m) => m.options.icon.html.dataset.icao === 'A1B2C3').options.icon.html;
        expect(n12.querySelector('.fr-traffic-cs').textContent).toBe('N12');
        expect(n12.querySelector('.fr-traffic-alt').textContent).toBe('+300');
        // 0.06 nm and 300 ft: red, as the live map.
        expect(n12.querySelector('svg').getAttribute('data-c')).toBe('#ff4444');
        const bad = tm.find((m) => m.options.icon.html.dataset.icao === 'BBBBBB').options.icon.html;
        expect(bad.querySelector('.fr-traffic-cs')).toBeNull();
        r.stop();
    });

    it('labels follow the live map: no altitude without _showTrafficAlt, no callsign with showCallsign false', async () => {
        cm._showTrafficAlt = false;
        CockpitConfig.raw.traffic.showCallsign = false;
        const r = open();
        await loaded();
        const n12 = trafficMarkers().find((m) => m.options.icon.html.dataset.icao === 'A1B2C3').options.icon.html;
        expect(n12.querySelector('.fr-traffic-alt')).toBeNull();
        expect(n12.querySelector('.fr-traffic-cs')).toBeNull();
        r.stop();
    });

    it('markers are kept by icao and moved; the icon is rebuilt only when it changes; stale snapshots clear', async () => {
        const r = open();
        await loaded();
        const tm = trafficMarkers();
        r.seek(T0 + 6000);
        expect(trafficMarkers()).toHaveLength(tm.length);   // no new markers
        for (const m of tm) expect(m.setIcon).not.toHaveBeenCalled();
        r.seek(T0 + 8000);   // the next snapshot: the target that moved is moved, the other is not
        const byIcao = (i) => tm.find((m) => m.options.icon.html.dataset.icao === i);
        expect(byIcao('A1B2C3').setLatLng).toHaveBeenCalledWith([35.003, -79.997]);
        expect(byIcao('BBBBBB').setLatLng).not.toHaveBeenCalled();
        expect(trafficMarkers()).toHaveLength(tm.length);
        r.seek(T0 + 30000);   // 22 s after the last snapshot: none shown
        expect(trafficGroup()).toBeUndefined();
        r.stop();
    });

    it('two ticks at the same snapshot, own position and settings do no marker work; a new own position does', async () => {
        const r = open();
        await loaded();
        const tm = trafficMarkers();
        const calls = () => tm.reduce((a, m) => a + m.setLatLng.mock.calls.length + m.setIcon.mock.calls.length, 0);
        const n = calls();
        r.seek(T0 + 5000); r.seek(T0 + 5000);   // same moment as the draw at load
        expect(calls()).toBe(n);
        r.seek(T0 + 6000);   // own position moved: restyled, but the targets did not move
        expect(tm.reduce((a, m) => a + m.setLatLng.mock.calls.length, 0)).toBe(0);
        cm._showTrafficAlt = false;   // a label setting change is redrawn
        r.seek(T0 + 6000);
        expect(tm.some((m) => m.setIcon.mock.calls.length > 0)).toBe(true);
        r.stop();
    });

    it('a saved 0 keeps TRAFFIC off at start; the switch is tappable and turns it on', async () => {
        localStorage.setItem('flytab_replay_traffic', '0');
        const r = open();
        await loaded();
        expect(trafficMarkers()).toHaveLength(0);
        expect(sw('traffic').classList.contains('fr-on')).toBe(false);
        expect(sw('traffic').disabled).toBe(false);
        sw('traffic').click();
        expect(trafficMarkers().length).toBe(2);
        expect(localStorage.getItem('flytab_replay_traffic')).toBe('1');
        r.stop();
    });

    it('a 404 for traffic: TRAFFIC NONE and disabled, weather still draws', async () => {
        const inner = fetchImpl;
        fetchImpl = (url) => (url.endsWith('_traffic.ndjson') ? resp('', { ok: false, status: 404 }) : inner(url));
        const r = open();
        await loaded();
        expect(sw('traffic').textContent).toBe('TRAFFIC NONE');
        expect(sw('traffic').disabled).toBe(true);
        r._toggleLayer('traffic');   // the guard itself (jsdom's click() on a disabled button dispatches nothing)
        expect(localStorage.getItem('flytab_replay_traffic')).toBeNull();
        expect(trafficMarkers()).toHaveLength(0);
        expect(sw('traffic').textContent).toBe('TRAFFIC NONE');
        expect(sw('weather').textContent).toBe('WEATHER');
        expect(canvas()).not.toBeNull();
        expect(circles).toHaveLength(1);
        r.stop();
    });
});

describe('weather', () => {
    it('draws the radar canvas under the track and a dot per positioned station, coloured like the live dots', async () => {
        const r = open();
        await loaded();
        const c = canvas();
        expect(c).not.toBeNull();
        expect(c.className).toBe('fr-radar');
        expect(overlayPane.firstChild).toBe(c);   // below the track's renderer
        expect(c.getAttribute('width')).toBe('800');
        expect(c.getAttribute('height')).toBe('600');
        expect(c.style.position).toBe('absolute');
        expect(c.style.pointerEvents).toBe('none');
        const d = window.app.fisbNexrad._drawToTarget;
        expect(d).toHaveBeenCalled();
        const [target, products, blocks] = d.mock.calls[d.mock.calls.length - 1];
        expect(target.canvas).toBe(c); expect(target.map).toBe(mapObj);
        expect(products).toEqual(['conus', 'regional']);
        expect(blocks.size).toBe(1);
        // KLKR has a position, KNOP does not (skipped).
        expect(circles).toHaveLength(1);
        expect(circles[0].ll).toEqual([35, -80]);
        expect(circles[0].options).toMatchObject({ className: 'fr-wx-dot', interactive: false, radius: 6, fillColor: '#1e8f3c' });
        r.stop();
    });

    it('a WEATHER tap removes the canvas and the dots and saves 0; a second tap brings them back', async () => {
        const r = open();
        await loaded();
        const dots = dotGroup();
        sw('weather').click();
        expect(canvas()).toBeNull();
        expect(mapObj.removeLayer).toHaveBeenCalledWith(dots);
        expect(localStorage.getItem('flytab_replay_weather')).toBe('0');
        expect(sw('weather').classList.contains('fr-on')).toBe(false);
        const n = window.app.fisbNexrad._drawToTarget.mock.calls.length;
        sw('weather').click();
        expect(canvas()).not.toBeNull();
        expect(window.app.fisbNexrad._drawToTarget.mock.calls.length).toBe(n + 1);
        expect(dotGroup()).toBeDefined();
        expect(localStorage.getItem('flytab_replay_weather')).toBe('1');
        expect(sw('weather').classList.contains('fr-on')).toBe(true);
        r.stop();
    });

    it('switch taps while the load is pending are refused (the switch is … and disabled); the saved state applies at the load', async () => {
        let release;
        const gate = new Promise((res) => { release = res; });
        const inner = fetchImpl;
        fetchImpl = (url) => gate.then(() => inner(url));
        localStorage.setItem('flytab_replay_weather', '0');
        const r = open();
        expect(sw('weather').disabled).toBe(true);
        r._toggleLayer('weather');
        expect(localStorage.getItem('flytab_replay_weather')).toBe('0');
        release();
        await loaded();
        expect(canvas()).toBeNull();
        expect(circles).toHaveLength(0);
        expect(sw('weather').classList.contains('fr-on')).toBe(false);
        r.stop();
    });

    it('a saved 0 keeps WEATHER off at start', async () => {
        localStorage.setItem('flytab_replay_weather', '0');
        const r = open();
        await loaded();
        expect(canvas()).toBeNull();
        expect(circles).toHaveLength(0);
        expect(window.app.fisbNexrad._drawToTarget).not.toHaveBeenCalled();
        r.stop();
    });

    it('the radar is redrawn only when the block set changes, and on moveend / zoomend / resize', async () => {
        const r = open();
        await loaded();
        const d = window.app.fisbNexrad._drawToTarget;
        const n = d.mock.calls.length;
        r.seek(T0 + 6000);   // no new record
        expect(d.mock.calls.length).toBe(n);
        r.seek(T0 + 60000);   // the t=50 record
        expect(d.mock.calls.length).toBe(n + 1);
        handlers.moveend(); handlers.zoomend();
        mapObj.size = { x: 1280, y: 720 };
        handlers.resize();
        expect(d.mock.calls.length).toBe(n + 4);
        expect(canvas().getAttribute('width')).toBe('1280');
        expect(canvas().getAttribute('height')).toBe('720');
        r.seek(T0 + 500);   // back before the first record: the canvas is cleared (an empty block map)
        expect(d.mock.calls.length).toBe(n + 5);
        expect(d.mock.calls[n + 4][2].size).toBe(0);
        r.stop();
    });

    it('dots are rebuilt only when a station changes category, and a new position adds one', async () => {
        const r = open();
        await loaded();
        expect(circles).toHaveLength(1);
        r.seek(T0 + 6000);
        expect(circles).toHaveLength(1);
        r.seek(T0 + 40000);   // KLKR now IFR
        expect(circles).toHaveLength(2);
        expect(circles[1].options.fillColor).toBe('#d92b22');
        window.app.vectorLayers._aptPositions.set('KNOP', { lat: 35.5, lon: -80.5 });
        handlers.moveend();
        expect(circles.slice(2).map((c) => c.options.fillColor).sort()).toEqual(['#0066cc', '#d92b22']);
        r.stop();
    });

    it('positions that arrive after a pan (live airport update) get their dot a moment later; stop clears that timer', async () => {
        const r = open();
        await loaded();
        vi.useFakeTimers();
        try {
            const base = vi.getTimerCount();
            handlers.moveend();
            expect(vi.getTimerCount()).toBe(base + 1);
            window.app.vectorLayers._aptPositions.set('KNOP', { lat: 35.5, lon: -80.5 });
            const before = circles.length;
            vi.advanceTimersByTime(FlightReplay.DOT_RECHECK_MS);
            expect(circles.length).toBe(before + 2);   // rebuilt: KLKR and KNOP
            handlers.moveend();
            r.stop();
            expect(vi.getTimerCount()).toBe(base);
        } finally { vi.useRealTimers(); }
    });

    it('a resize made while suspended (Engine view) resizes the canvas at resume', async () => {
        const r = open();
        await loaded();
        r.suspend();
        mapObj.size = { x: 1280, y: 720 };
        handlers.resize();
        expect(canvas().getAttribute('width')).toBe('800');   // not drawn while suspended
        r.resume(null);
        expect(canvas().getAttribute('width')).toBe('1280');
        expect(canvas().getAttribute('height')).toBe('720');
        r.stop();
    });

    it('without the live FisbNexrad the radar is skipped but the dots still draw; WEATHER is not NONE', async () => {
        delete window.app.fisbNexrad;
        const r = open();
        await loaded();
        expect(sw('weather').textContent).toBe('WEATHER');
        expect(canvas()).toBeNull();
        expect(circles).toHaveLength(1);
        r.stop();
    });
});

describe('metarFor and the airport panel hooks', () => {
    it('reports loading until the load resolves, then refreshes the airport panel once loaded', async () => {
        let release;
        const gate = new Promise((res) => { release = res; });
        const inner = fetchImpl;
        fetchImpl = (url) => gate.then(() => inner(url));
        const r = open();
        expect(r.metarFor('KLKR')).toEqual({ atMs: T0 + 5000, metar: null, loading: true, none: false });
        const moments = window.app.airportPopup.replayMomentChanged.mock.calls.length;
        release();
        await loaded();
        expect(window.app.airportPopup.replayMomentChanged.mock.calls.length).toBe(moments + 1);
        expect(r.metarFor('KLKR')).toMatchObject({ metar: { raw: 'RAW1' }, loading: false, none: false });
        r.stop();
    });

    it('a failed or absent load is not loading, and says there is no recorded weather', async () => {
        const r = open({ name: '../x.csv' });
        expect(r.metarFor('KLKR')).toEqual({ atMs: T0 + 5000, metar: null, loading: false, none: true });
        r.stop();
        const orig = FlightReplayLayers.load;
        FlightReplayLayers.load = () => Promise.reject(new Error('boom'));
        try {
            const r2 = open();
            await vi.waitFor(() => expect(sw('weather').textContent).toBe('WEATHER NONE'));
            expect(r2.metarFor('KLKR')).toEqual({ atMs: T0 + 5000, metar: null, loading: false, none: true });
            r2.stop();
        } finally { FlightReplayLayers.load = orig; }
    });

    it('none is true when the weather file is missing (WEATHER NONE), false while it loads', async () => {
        let release;
        const gate = new Promise((res) => { release = res; });
        fetchImpl = (url) => gate.then(() => (url.endsWith('_traffic.ndjson') ? resp(TRAFFIC) : resp('', { ok: false, status: 404 })));
        const r = open();
        expect(r.metarFor('KLKR')).toMatchObject({ loading: true, none: false });
        release();
        await loaded();
        expect(sw('weather').textContent).toBe('WEATHER NONE');
        expect(r.metarFor('KLKR')).toEqual({ atMs: T0 + 5000, metar: null, loading: false, none: true });
        r.stop();
    });

    it('returns the record in effect at the moment, and null after stop', async () => {
        const r = open();
        await loaded();
        expect(r.metarFor('KLKR')).toMatchObject({ atMs: T0 + 5000, metar: { raw: 'RAW1', cat: 'VFR' }, loading: false });
        r.seek(T0 + 40000);
        expect(r.metarFor('KLKR').metar.raw).toBe('RAW2');
        expect(r.metarFor('KZZZ')).toEqual({ atMs: T0 + 40000, metar: null, loading: false, none: false });
        const hook = window.app.airportPopup.setReplayWx.mock.calls[0][0];
        expect(hook('KLKR').metar.raw).toBe('RAW2');
        expect(window.app.airportPopup.replayMomentChanged).toHaveBeenCalled();
        hold = false;   // the map no longer debriefing: null even before teardown
        expect(r.metarFor('KLKR')).toBeNull();
        hold = true;
        r.stop();
        expect(r.metarFor('KLKR')).toBeNull();
        expect(hook('KLKR')).toBeNull();
        expect(window.app.airportPopup.replayEnded).toHaveBeenCalledTimes(1);
    });
});

describe('teardown', () => {
    function expectClean(r) {
        expect(canvas()).toBeNull();
        expect(overlayPane.querySelectorAll('canvas')).toHaveLength(0);
        for (const n of ['moveend', 'zoomend', 'resize', 'dragstart']) expect(handlers[n]).toBeUndefined();
        const ap = window.app.airportPopup;
        expect(ap.setReplayWx.mock.calls[ap.setReplayWx.mock.calls.length - 1]).toEqual([null]);
        expect(ap.replayEnded).toHaveBeenCalledTimes(1);
        expect(r._rec == null).toBe(true);
    }

    it('abort mid-load: the controller is aborted, nothing remains, a late fetch draws nothing', async () => {
        const pending = [];
        fetchImpl = (url) => new Promise((res) => pending.push(() => res(url.endsWith('_traffic.ndjson') ? resp(TRAFFIC) : resp(WEATHER))));
        const onAbort = vi.fn();
        const r = open({ onAbort });
        await vi.waitFor(() => expect(fetchCalls).toHaveLength(2));
        cm._abortDebrief();
        expect(onAbort).toHaveBeenCalledTimes(1);
        for (const c of fetchCalls) expect(c.signal.aborted).toBe(true);
        expectClean(r);
        const addsBefore = mapObj.addLayer.mock.calls.length;
        const drawsBefore = window.app.fisbNexrad._drawToTarget.mock.calls.length;
        for (const p of pending) p();
        await new Promise((res) => setTimeout(res, 30));
        expect(mapObj.addLayer.mock.calls.length).toBe(addsBefore);
        expect(window.app.fisbNexrad._drawToTarget.mock.calls.length).toBe(drawsBefore);
        expect(trafficMarkers()).toHaveLength(0);
        expect(circles).toHaveLength(0);
        expect(canvas()).toBeNull();
        expect(r._rec).toBeNull();   // the late result is not kept either
    });

    it('a fail-safe abort after the load: the moveend from endDebrief draws nothing, then all is removed', async () => {
        const r = open();
        await loaded();
        const d = window.app.fisbNexrad._drawToTarget, n = d.mock.calls.length;
        const dots = circles.length;
        cm._abortDebrief();
        expect(d.mock.calls.length).toBe(n);
        expect(circles.length).toBe(dots);
        expectClean(r);
    });

    it('stop mid-load gives the same result', async () => {
        const pending = [];
        fetchImpl = (url) => new Promise((res) => pending.push(() => res(url.endsWith('_traffic.ndjson') ? resp(TRAFFIC) : resp(WEATHER))));
        const r = open();
        await vi.waitFor(() => expect(fetchCalls).toHaveLength(2));
        r.stop();
        for (const c of fetchCalls) expect(c.signal.aborted).toBe(true);
        expectClean(r);
        const addsBefore = mapObj.addLayer.mock.calls.length;
        for (const p of pending) p();
        await new Promise((res) => setTimeout(res, 30));
        expect(mapObj.addLayer.mock.calls.length).toBe(addsBefore);
        expect(circles).toHaveLength(0);
    });

    it('a load that resolves for an earlier start is ignored by the next start', async () => {
        const pending = [];
        fetchImpl = (url) => new Promise((res) => pending.push(() => res(url.endsWith('_traffic.ndjson') ? resp(TRAFFIC) : resp(WEATHER))));
        const r = open();
        await vi.waitFor(() => expect(fetchCalls).toHaveLength(2));
        const first = pending.splice(0);
        r.start({ data: makeData(100), momentMs: T0 + 5000, onEngine() {}, onAbort() {}, name: NAME });
        for (const p of first) p();
        await new Promise((res) => setTimeout(res, 30));
        expect(sw('traffic').textContent).toBe('TRAFFIC …');
        expect(circles).toHaveLength(0);
        r.stop();
    });

    it('after a load, stop removes both groups and the canvas and detaches the map listeners', async () => {
        const r = open();
        await loaded();
        const tg = trafficGroup(), dg = dotGroup();
        expect(canvas()).not.toBeNull();
        r.stop();
        expect(mapObj.removeLayer).toHaveBeenCalledWith(tg);
        expect(mapObj.removeLayer).toHaveBeenCalledWith(dg);
        expectClean(r);
        for (const n of ['moveend', 'zoomend', 'resize']) {
            expect(mapObj.off).toHaveBeenCalledWith(n, mapObj.on.mock.calls.find((c) => c[0] === n)[1]);
        }
    });

    it('a map handler run after teardown does nothing', async () => {
        const r = open();
        await loaded();
        const h = { ...handlers };
        r.stop();
        const n = window.app.fisbNexrad._drawToTarget.mock.calls.length;
        expect(() => { h.moveend(); h.zoomend(); h.resize(); }).not.toThrow();
        expect(window.app.fisbNexrad._drawToTarget.mock.calls.length).toBe(n);
    });

    it('teardown still completes when removeLayer throws', async () => {
        const r = open();
        await loaded();
        mapObj.removeLayer = vi.fn(() => { throw new Error('boom'); });
        expect(() => r.stop()).not.toThrow();
        expectClean(r);
        expect(bar()).toBeNull();
    });
});

describe('suspend / resume', () => {
    it('suspend leaves the recorded layers in place; resume draws them for the new moment', async () => {
        const r = open();
        await loaded();
        const removes = mapObj.removeLayer.mock.calls.length;
        r.suspend();
        expect(mapObj.removeLayer.mock.calls.length).toBe(removes);
        expect(canvas()).not.toBeNull();
        expect(trafficMarkers().length).toBe(2);
        const d = window.app.fisbNexrad._drawToTarget, n = d.mock.calls.length;
        handlers.moveend();   // the map moved under the Engine view: redrawn at resume, not now
        expect(d.mock.calls.length).toBe(n);
        r.resume(T0 + 40000);
        expect(d.mock.calls.length).toBeGreaterThan(n);
        expect(r.metarFor('KLKR').metar.raw).toBe('RAW2');
        r.stop();
    });
});
