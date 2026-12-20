/**
 * During a flight replay nothing on the map is today's data: today's FIS-B / internet advisories
 * (SIGMET, AIRMET, CWA, PIREP, NOTAM, winds aloft), TFRs and the SUA NOTAM activation are hidden or
 * neutral. Shapes carry className live-adv (hidden by the .debrief-live-hidden CSS rule); the tap
 * paths and the airspace popup check the same class. Synthetic data only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
global.DiagLog = global.DiagLog || { log: vi.fn() };
global.GpsFix = new Function(read('web/shared/gps-fix.js') + '\nreturn GpsFix;')();
const alt = new Function(read('web/shared/altitude-utils.js') + '\nreturn { parseAltFt, formatAlt, formatAdvisoryAltBand };')();
Object.assign(globalThis, alt);
const FisbWeatherDisplay = new Function(read('web/cockpit/fisb-weather.js') + '\nreturn FisbWeatherDisplay;')();
const VectorMapLayers = new Function(read('web/cockpit/vector-map-layers.js') + '\nreturn VectorMapLayers;')();
const { CockpitMap } = new Function(read('web/cockpit/map.js') + '\nreturn { CockpitMap };')();

let made;
function shape(kind, a, o) {
    const s = { kind, a, options: o || {}, addTo() { return this; }, bindPopup() { return this; }, on() { return this; } };
    made.push(s);
    return s;
}
const layerGroup = () => ({ addTo() { return this; }, clearLayers() {}, addLayer() {}, removeLayer() {} });

beforeEach(() => {
    made = [];
    globalThis.L = {
        polygon: (pts, o) => shape('polygon', pts, o),
        polyline: (pts, o) => shape('polyline', pts, o),
        circle: (ll, o) => shape('circle', ll, o),
        marker: (ll, o) => shape('marker', ll, o),
        divIcon: (o) => ({ ...o }),
        layerGroup,
    };
});
afterEach(() => { delete globalThis.L; delete window.app; delete window.SuaNotams; document.body.innerHTML = ''; document.body.className = ''; });

const classesOf = (s) => String(s.kind === 'marker' ? s.options.icon?.className : s.options.className).split(/\s+/);
const SQUARE = [[35, -80], [35, -79], [34, -79], [34, -80]];

describe('FIS-B / internet advisories carry live-adv', () => {
    const display = () => {
        const container = document.createElement('div');
        const map = { hasLayer: () => true, getContainer: () => container, closePopup() {} };
        const d = new FisbWeatherDisplay({ winds: new Map(), addEventListener() {}, removeEventListener() {} }, map);
        d._showAlert = vi.fn(); d._toastAlert = vi.fn();
        return { d, container };
    };

    it('SIGMET polygon', () => {
        const { d } = display();
        d._addSigmet({ raw: 'SIGMET A1', points: SQUARE, type: 'sigmet', received_at: Date.now() });
        expect(made).toHaveLength(1);
        expect(classesOf(made[0])).toContain('live-adv');
    });
    it('AIRMET area and FZLVL line', () => {
        const { d } = display();
        d._addAirmet({ raw: 'AIRMET SIERRA IFR', hazard: 'IFR', points: SQUARE });
        d._addAirmet({ raw: 'AIRMET ZULU FRZLVL', hazard: 'FRZLVL', geometryType: 'LINE', points: SQUARE.slice(0, 2) });
        expect(made.map((s) => s.kind)).toEqual(['polygon', 'polyline']);
        for (const s of made) expect(classesOf(s)).toContain('live-adv');
    });
    it('CWA polygon', () => {
        const { d } = display();
        d._showCwaAlert({ raw: 'CWA 101', points: SQUARE, received_at: Date.now() });
        expect(made).toHaveLength(1);
        expect(classesOf(made[0])).toContain('live-adv');
    });
    it('PIREP and NOTAM markers keep their own class and add live-adv', () => {
        const { d } = display();
        d._addPirep({ lat: 35, lon: -80, type: 'turbulence', severity: 2, raw: 'UA /OV X', received_at: Date.now() });
        d._addNotam({ lat: 35, lon: -80, raw: 'NOTAM X', icao: 'KAAA', received_at: Date.now() });
        const markers = made.filter((s) => s.kind === 'marker');
        expect(markers).toHaveLength(2);
        expect(classesOf(markers[0])).toEqual(['pirep-marker', 'live-adv']);
        expect(classesOf(markers[1])).toEqual(['notam-marker', 'live-adv']);
    });
    it('winds-aloft marker', () => {
        const { d } = display();
        const m = d._buildWindMarker('AAA', { lat: 35, lon: -80, winds: [{ dir: 270, spd: 20, temp: -5, color: '#000', label: '3k' }] });
        expect(classesOf(m)).toContain('live-adv');
    });
    it('an advisory tap opens nothing during a replay; it still opens without one', () => {
        globalThis.GeoUtils = { pointInPolygon: () => true };
        globalThis.L.point = (x, y) => ({ x, y });
        try {
            const { d, container } = display();
            d._map.containerPointToLatLng = () => ({ lat: 34.5, lng: -79.5 });
            d._addSigmet({ raw: 'SIGMET A1', points: SQUARE, type: 'sigmet', received_at: Date.now() });
            d._openAdvisoryPopup = vi.fn();
            container.classList.add('debrief-live-hidden');
            d._handleAdvisoryTap(10, 10);
            expect(d._openAdvisoryPopup).not.toHaveBeenCalled();
            container.classList.remove('debrief-live-hidden');
            d._handleAdvisoryTap(10, 10);
            expect(d._openAdvisoryPopup).toHaveBeenCalledTimes(1);
        } finally { delete globalThis.GeoUtils; }
    });
});

describe('TFRs and PIREPs drawn by CockpitMap carry live-adv', () => {
    const ctx = () => {
        const c = Object.create(CockpitMap.prototype);
        c._notamTfrShapes = new Map(); c._notamTfrGroup = layerGroup();
        c._tfrShapes = new Map(); c._tfrLayer = layerGroup();
        c._pirepMarkers = new Map(); c._pirepLayer = layerGroup();
        return c;
    };
    it('NOTAM-text TFR polygon and circle', () => {
        const c = ctx();
        c._addNotamTfrShape({ key: 'a', points: SQUARE, summary: 'x' }, 'enr');
        c._addNotamTfrShape({ key: 'b', lat: 35, lon: -80, radiusNm: 3, summary: 'x' }, 'enr');
        expect(made.map((s) => s.kind)).toEqual(['polygon', 'circle']);
        for (const s of made) expect(classesOf(s)).toContain('live-adv');
    });
    it('FIS-B TFR polygon, circle and flag', () => {
        const c = ctx();
        c._addTfrShape({ raw: 'a', points: SQUARE, received_at: Date.now() });
        c._addTfrShape({ raw: 'b', lat: 35, lon: -80, radius_nm: 3, received_at: Date.now() });
        c._addTfrShape({ raw: 'c', lat: 35, lon: -80, received_at: Date.now() });
        expect(made.map((s) => s.kind)).toEqual(['polygon', 'circle', 'marker']);
        for (const s of made) expect(classesOf(s)).toContain('live-adv');
        expect(classesOf(made[2])).toContain('tfr-icon');
    });
    it('tfr.faa.gov TFR polygon', () => {
        const c = ctx();
        c.map = { hasLayer: () => true, removeLayer() {} };
        c._showTfrs = true;
        c._faaTfrGroup = layerGroup();
        c._faaTfr = { areas: () => [{ status: 'active', area: { polygon: SQUARE }, tfr: { id: '6/1234' } }], isCurrent: () => true };
        c._drawFaaTfrs();
        expect(made).toHaveLength(1);
        expect(classesOf(made[0])).toContain('live-adv');
    });
    it('PIREP marker', () => {
        const c = ctx();
        c._addPirepMarker({ lat: 35, lon: -80, type: 'icing', severity: 1, raw: 'UA /OV Y' });
        expect(made).toHaveLength(1);
        expect(classesOf(made[0])).toEqual(['pirep-icon', 'live-adv']);
    });
    it('tfrAreasAt lists no TFR during a replay, and does without one', () => {
        globalThis.GeoUtils = { pointInPolygon: () => true };
        try {
            const c = ctx();
            c._showTfrs = true;
            c._faaTfrEntries = [{ entry: { area: { polygon: SQUARE }, tfr: { id: '6/1234' }, status: 'active' } }];
            expect(c.tfrAreasAt(34.5, -79.5)).toHaveLength(1);
            c._debriefHold = true;
            expect(c.tfrAreasAt(34.5, -79.5)).toEqual([]);
        } finally { delete globalThis.GeoUtils; }
    });
});

describe('CockpitMap begin/endDebrief', () => {
    it('beginDebrief closes any open map popup and restyles SUA; endDebrief restyles SUA again', () => {
        const c = Object.create(CockpitMap.prototype);
        const container = document.createElement('div');
        c.map = { getCenter: () => ({ lat: 35, lng: -80 }), getZoom: () => 9, getContainer: () => container, closePopup: vi.fn(), setView: vi.fn() };
        c._vectorLayers = { _scheduleUpdate: vi.fn() };
        c._installDebriefListener = vi.fn(); c._removeDebriefListener = vi.fn(); c._refreshAutoPanBtn = vi.fn();
        window.app = { flightRecorder: { recording: false } };
        expect(c.beginDebrief(() => {})).toBe(true);
        expect(container.classList.contains('debrief-live-hidden')).toBe(true);
        expect(c.map.closePopup).toHaveBeenCalledWith();
        expect(c._vectorLayers._scheduleUpdate).toHaveBeenCalledTimes(1);
        c.map.closePopup.mockClear();
        c.endDebrief();
        expect(container.classList.contains('debrief-live-hidden')).toBe(false);
        expect(c.map.closePopup).toHaveBeenCalledWith();   // a replay-time popup does not stay into live mode
        expect(c._vectorLayers._scheduleUpdate).toHaveBeenCalledTimes(2);
    });
    it('a failing SUA restyle does not stop beginDebrief', () => {
        const c = Object.create(CockpitMap.prototype);
        const container = document.createElement('div');
        c.map = { getCenter: () => ({ lat: 35, lng: -80 }), getZoom: () => 9, getContainer: () => container, closePopup: vi.fn() };
        c._vectorLayers = { _scheduleUpdate: () => { throw new Error('boom'); } };
        c._installDebriefListener = vi.fn();
        window.app = { flightRecorder: { recording: false } };
        expect(c.beginDebrief(() => {})).toBe(true);
        expect(c._installDebriefListener).toHaveBeenCalled();
    });
});

describe('SUA: no NOTAM activation during a replay', () => {
    const vml = (hidden) => {
        const v = Object.create(VectorMapLayers.prototype);
        const container = document.createElement('div');
        if (hidden) container.classList.add('debrief-live-hidden');
        v._map = { getContainer: () => container, hasLayer: () => true };
        return v;
    };
    const MOA = { id: 'm1', name: 'TEST MOA', type: 'MOA', lower_ft: 500, upper_ft: 17999, boundary: SQUARE, active_times: '0700-2200 MON-FRI' };

    it('_updateSua draws the area inactive during a replay even with an active NOTAM today', async () => {
        for (const hidden of [false, true]) {
            made = [];
            window.SuaNotams = { hasActiveNotam: () => true, refresh: () => Promise.resolve(), getNotam: () => null };
            const v = vml(hidden);
            v._suaLayer = layerGroup(); v._suaPolygons = new Map();
            v._nasr = { getSuaInBounds: async () => [MOA] };
            v._addSuaLabel = vi.fn();
            await v._updateSua(34, -80, 35, -79, 10);
            const poly = made.find((s) => s.kind === 'polygon');
            expect(poly, `polygon drawn (hidden=${hidden})`).toBeTruthy();
            expect(v._suaPolygons.get('m1')).toBe(poly);
            expect(poly._suaActive).toBe(!hidden);
            expect(poly.options.fillOpacity).toBe(hidden ? VectorMapLayers.SUA_STYLES.MOA.fillOpacity : VectorMapLayers.SUA_ACTIVE_OVERRIDES.fillOpacity);
            expect(v._addSuaLabel).toHaveBeenCalledWith(MOA, !hidden, expect.any(Array));
        }
    });

    it('an area already drawn active is restyled inactive (and its label) when a replay starts, and back after', async () => {
        window.SuaNotams = { hasActiveNotam: () => true, refresh: () => Promise.resolve(), getNotam: () => null };
        const v = vml(false);
        v._suaLayer = layerGroup(); v._suaPolygons = new Map();
        v._nasr = { getSuaInBounds: async () => [MOA] };
        v._addSuaLabel = vi.fn();
        await v._updateSua(34, -80, 35, -79, 10);
        const poly = v._suaPolygons.get('m1');
        expect(poly._suaActive).toBe(true);
        poly.setStyle = vi.fn();
        const lbl = { setIcon: vi.fn(), _suaStack: 0 };
        v._suaPolygons.set('m1_lbl', lbl);
        const container = v._map.getContainer();
        container.classList.add('debrief-live-hidden');
        await v._updateSua(34, -80, 35, -79, 10);
        expect(poly._suaActive).toBe(false);
        expect(poly.setStyle).toHaveBeenLastCalledWith(VectorMapLayers.SUA_STYLES.MOA);
        expect(lbl.setIcon.mock.lastCall[0].className).not.toContain('sua-lbl-active');
        container.classList.remove('debrief-live-hidden');
        await v._updateSua(34, -80, 35, -79, 10);
        expect(poly._suaActive).toBe(true);
        expect(lbl.setIcon.mock.lastCall[0].className).toContain('sua-lbl-active');
    });

    it('the airspace popup shows no NOTAM status from today during a replay', () => {
        window.SuaNotams = { getNotam: () => ({ end: Infinity, text: 'R-TEST ACTIVE TODAY' }), getUpcoming: () => null };
        const live = vml(false)._airspacePopupHtml([{ kind: 'sua', rec: MOA }]);
        expect(live).toContain('ACTIVE per NOTAM');
        const replay = vml(true)._airspacePopupHtml([{ kind: 'sua', rec: MOA }]);
        expect(replay).not.toContain('ACTIVE per NOTAM');
        expect(replay).not.toContain('R-TEST ACTIVE TODAY');
        expect(replay).toContain('Replay: today&#39;s NOTAM status is not shown');
        expect(replay).toContain('Published times: 0700-2200 MON-FRI');
    });

    it('an area active continuously by its published times still says so during a replay', () => {
        expect(VectorMapLayers._suaReplayStatus({ active_times: 'CONTINUOUS' })).toEqual({ active: true, line: '⚠ Active continuously (published times)' });
        expect(VectorMapLayers._suaReplayStatus({ active_times: '' }).active).toBe(false);
    });
});

describe('off-map advisory display during a replay (body class debrief-replay)', () => {
    const mk = () => {
        const c = Object.create(CockpitMap.prototype);
        const container = document.createElement('div');
        c.map = { getCenter: () => ({ lat: 35, lng: -80 }), getZoom: () => 9, getContainer: () => container, closePopup: vi.fn(), setView: vi.fn() };
        c._installDebriefListener = vi.fn(); c._removeDebriefListener = vi.fn(); c._refreshAutoPanBtn = vi.fn();
        window.app = { flightRecorder: { recording: false } };
        return c;
    };
    it('beginDebrief sets it, endDebrief and the fail-safe abort clear it', () => {
        const c = mk();
        expect(document.body.classList.contains('debrief-replay')).toBe(false);
        c.beginDebrief(() => {});
        expect(document.body.classList.contains('debrief-replay')).toBe(true);
        c.endDebrief();
        expect(document.body.classList.contains('debrief-replay')).toBe(false);
        c.beginDebrief(() => {});
        c._abortDebrief();
        expect(document.body.classList.contains('debrief-replay')).toBe(false);
    });
    it('the CSS hides the FIS-B alert banners, the advisory toast, the advisory list and the WX badge', () => {
        const css = read('web/style.css');
        for (const sel of ['.fisb-alert-container', '.wx-adv-toast', '.wx-adv-panel', '#statusAdvisory']) {
            const esc = sel.replace(/[.#]/g, (m) => '\\' + m);
            expect(css, sel).toMatch(new RegExp(`body\\.debrief-replay\\s+${esc}(?![\\w-])[^{]*\\{[^}]*display:\\s*none\\s*!important`));
        }
    });
    it('the selectors match the elements FisbWeatherDisplay and index.html create', () => {
        const html = read('web/index.html');
        expect(html).toMatch(/id="statusAdvisory"/);
        const src = read('web/cockpit/fisb-weather.js');
        expect(src).toContain("className = 'fisb-alert-container'");
        expect(src).toContain("className = 'wx-adv-toast'");
        expect(src).toContain("className = 'wx-adv-panel'");
    });
});

describe('style', () => {
    it('the replay rule hides .live-adv', () => {
        const css = read('web/style.css');
        expect(css).toMatch(/\.debrief-live-hidden\s+\.live-adv(?![\w-])[^{]*\{[^}]*display:\s*none\s*!important/);
    });
});
