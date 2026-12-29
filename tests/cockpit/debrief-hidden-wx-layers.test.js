/**
 * Today's Category Areas (Voronoi) and Convective Intelligence layers carry the classes that the
 * .debrief-live-hidden CSS rule hides during a flight replay. Neither layer has a tap path
 * (interactive: false, pointer-events none), so nothing else changes. Synthetic data only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
const VectorMapLayers = new Function(read('web/cockpit/vector-map-layers.js') + '\nreturn VectorMapLayers;')();
const ConvectiveDisplay = new Function(read('web/cockpit/convective-display.js') + '\nreturn ConvectiveDisplay;')();

let made;
beforeEach(() => {
    made = { polygons: [], circles: [], markers: [] };
    globalThis.L = {
        polygon: (pts, o) => { const p = { pts, options: o, addTo() { return this; } }; made.polygons.push(p); return p; },
        circle: (ll, o) => { const c = { ll, options: o, addTo() { return this; } }; made.circles.push(c); return c; },
        divIcon: (o) => ({ ...o }),
        marker: (ll, o) => { const m = { ll, options: o, addTo() { return this; } }; made.markers.push(m); return m; },
    };
});
afterEach(() => {
    delete globalThis.L;
    for (const k of ['getConvectiveCategory', 'computeHazardBoundary', 'findNearestNexradSite', 'getBeamHeightWarning']) delete globalThis[k];
    document.body.innerHTML = '';
});

describe('Category Areas (Voronoi)', () => {
    it('every IFR/MVFR/LIFR cell polygon carries className live-wx-voronoi and stays non-interactive', () => {
        const v = Object.create(VectorMapLayers.prototype);
        v._showVoronoi = true;
        v._wxVoronoiLayer = { clearLayers: vi.fn() };
        v._map = { getBounds: () => ({ getNorth: () => 36, getSouth: () => 34, getWest: () => -81, getEast: () => -79 }) };
        v._voronoiPositions = new Map([
            ['KAAA', { lat: 35, lon: -80.5 }], ['KBBB', { lat: 35, lon: -79.5 }], ['KCCC', { lat: 35.5, lon: -80 }],
        ]);
        const cats = { KAAA: 'IFR', KBBB: 'MVFR', KCCC: 'LIFR' };
        v._getMetarEntry = (icao) => ({ decoded: { flight_category: cats[icao] } });
        v._rebuildVoronoi();
        expect(made.polygons.length).toBeGreaterThan(0);
        for (const p of made.polygons) {
            expect(p.options.className).toBe('live-wx-voronoi');
            expect(p.options.interactive).toBe(false);
        }
    });
});

describe('Convective Intelligence', () => {
    it('rings, badges, beam annotations and the status line carry their hide classes', () => {
        globalThis.getConvectiveCategory = () => 'CONFIRMED';
        globalThis.computeHazardBoundary = () => ({ rings: [{ radiusNm: 5, probability: 0.9 }, { radiusNm: 10, probability: 0.5 }] });
        globalThis.findNearestNexradSite = () => ({ id: 'KXXX' });
        globalThis.getBeamHeightWarning = () => ({ warning: 'BEAM ABOVE 10000' });
        const container = document.createElement('div');
        document.body.appendChild(container);
        const d = new ConvectiveDisplay({ getContainer: () => container, removeLayer() {} });
        d.setActive(true);
        d.setFrameCount(3);
        d.update([{ cluster: { centroid: [35, -80] }, analysis: { score: 0.9, signals: {} } }], { lat: 35.2, lon: -80.2 });
        expect(made.circles.length).toBe(2);
        for (const c of made.circles) {
            expect(c.options.className).toBe('live-conv-ring');
            expect(c.options.interactive).toBe(false);
        }
        const icons = made.markers.map((m) => m.options.icon.className).sort();
        expect(icons).toEqual(['beam-ht-annotation', 'conv-badge']);
        for (const m of made.markers) expect(m.options.interactive).toBe(false);
        const status = container.querySelector('.conv-intel-status');
        expect(status).not.toBeNull();
        expect(status.style.pointerEvents).toBe('none');
    });
});
