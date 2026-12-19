/** CSS that hides today's live layers while a debrief holds the map. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const css = readFileSync('web/style.css', 'utf8');
const SELECTORS = ['.traffic-icon', '.fisb-nexrad-canvas', '.live-radar-tiles', '.cb-build', '.cb-build-label', '.live-lightning', '.live-wx-dot', '.radar-loop-controls', '.wx-label-stack', '.cb-tcu-label',
    '.live-wx-voronoi', '.live-conv-ring', '.conv-badge', '.beam-ht-annotation', '.conv-intel-status'];

describe('debrief-live-hidden style', () => {
    for (const sel of SELECTORS) {
        it(`hides ${sel}`, () => {
            const esc = sel.replace(/[.]/g, '\\.');
            const re = new RegExp(`\\.debrief-live-hidden\\s+${esc}(?![\\w-])[^{]*\\{[^}]*display:\\s*none\\s*!important`);
            expect(css).toMatch(re);
        });
    }
});

/** During a replay an open airport panel is drawn above the replay bar; otherwise its z-index is unchanged. */
describe('airport panel above the replay bar during a replay', () => {
    const zOf = (block) => Number((/z-index:\s*(\d+)/.exec(block) || [])[1]);
    const barZ = zOf((/\n\.fr-bar\s*\{[^}]*\}/.exec(css) || [''])[0]);
    const baseZ = zOf((/\n\.airport-panel\s*\{[^}]*\}/.exec(css) || [''])[0]);

    it('the bar and the panel keep their own z-index (1000 and 600)', () => {
        expect(barZ).toBe(1000);
        expect(baseZ).toBe(600);
    });
    it('a rule scoped to the replay class lifts the open panel above the bar', () => {
        // Scoped to the replay class and to a shown bar (a suspended replay hides it: Engine view).
        const m = /\n\.map-area:has\(\.leaflet-container\.debrief-live-hidden\s*>\s*\.fr-bar:not\(\[hidden\]\)\)\s*>\s*\.airport-panel\.open\s*\{([^}]*)\}/.exec(css);
        expect(m).not.toBeNull();
        expect(zOf(m[1])).toBeGreaterThan(barZ);
    });
    it('the selector matches the app\'s DOM only while a replay shows its bar and the panel is open', () => {
        const sel = /\n(\.map-area:has\([^{]*\.airport-panel\.open)\s*\{\s*z-index/.exec(css)[1];
        // index.html: .map-area > #primaryView > (map.js) .leaflet-container; app.js puts the panel in .map-area;
        // flight-replay.js appends .fr-bar to the map container.
        document.body.innerHTML = '<div class="map-area" id="mapContainer"><div id="primaryView" class="primary-view">'
            + '<div id="cockpit-map" class="leaflet-container"></div></div><div class="airport-panel open"></div></div>';
        const map = document.getElementById('cockpit-map');
        const panel = document.querySelector('.airport-panel');
        expect(panel.matches(sel)).toBe(false);                      // live: no replay
        map.classList.add('debrief-live-hidden');
        expect(panel.matches(sel)).toBe(false);                      // hold taken, bar not built yet
        const bar = document.createElement('div');
        bar.className = 'fr-bar';
        map.appendChild(bar);
        expect(panel.matches(sel)).toBe(true);                       // replay on the map
        bar.hidden = true;
        expect(panel.matches(sel)).toBe(false);                      // suspended (Engine view)
        bar.hidden = false;
        panel.classList.remove('open');
        expect(panel.matches(sel)).toBe(false);                      // panel closed
        panel.classList.add('open');
        map.classList.remove('debrief-live-hidden');
        expect(panel.matches(sel)).toBe(false);                      // replay ended
        document.body.innerHTML = '';
    });
    it('no other rule sets the open panel\'s z-index', () => {
        // Rules whose subject is the panel itself (its last compound selector), comments stripped.
        const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
        const rules = [...bare.matchAll(/([^{}]*)\{([^}]*)\}/g)]
            .filter(([, sel, body]) => /z-index/.test(body)
                && sel.split(',').some((one) => /\.airport-panel(\.[\w-]+)*\s*$/.test(one.trim())))
            .map(([, sel]) => sel.trim());
        expect(rules.sort()).toEqual(['.airport-panel', '.map-area:has(.leaflet-container.debrief-live-hidden > .fr-bar:not([hidden])) > .airport-panel.open'].sort());
    });
});
