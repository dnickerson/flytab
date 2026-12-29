/** CB/TCU marker taps are ignored while a debrief hides today's weather. Synthetic data. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const VectorMapLayers = new Function(readFileSync('web/cockpit/vector-map-layers.js', 'utf8') + '\nreturn VectorMapLayers;')();

function layers(container) {
    const v = Object.create(VectorMapLayers.prototype);
    const mk = (x, y) => ({ getLatLng: () => ({ x, y }), _cbData: { id: 'KXXX' } });
    v._navaidMarkers = new Map(); v._airportMarkers = new Map(); v._fixMarkers = new Map();
    v._cbTcuMarkers = new Map([['KXXX', [mk(100, 100)]]]);
    v._map = { latLngToContainerPoint: (p) => ({ x: p.x, y: p.y, distanceTo() { return 0; } }) };
    if (container) v._map.getContainer = () => container;
    return v;
}
const pt = { distanceTo: (o) => Math.hypot(o.x - 100, o.y - 100), x: 100, y: 100 };

describe('_findNearestMarker CB/TCU block', () => {
    it('control: without the class a tap on a CB/TCU marker hits it', () => {
        const c = document.createElement('div');
        expect(layers(c)._findNearestMarker(pt, 40)?.type).toBe('cb');
    });
    it('a map without getContainer behaves as before', () => {
        expect(layers(null)._findNearestMarker(pt, 40)?.type).toBe('cb');
    });
    it('during a debrief the tap gives no cb hit', () => {
        const c = document.createElement('div');
        c.classList.add('debrief-live-hidden');
        expect(layers(c)._findNearestMarker(pt, 40)).toBe(null);
    });
});
