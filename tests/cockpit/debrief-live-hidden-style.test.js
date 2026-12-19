/** CSS that hides today's live layers while a debrief holds the map. */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const css = readFileSync('web/style.css', 'utf8');
const SELECTORS = ['.traffic-icon', '.fisb-nexrad-canvas', '.live-radar-tiles', '.cb-build', '.cb-build-label', '.live-lightning', '.live-wx-dot', '.radar-loop-controls', '.wx-label-stack', '.cb-tcu-label'];

describe('debrief-live-hidden style', () => {
    for (const sel of SELECTORS) {
        it(`hides ${sel}`, () => {
            const esc = sel.replace(/[.]/g, '\\.');
            const re = new RegExp(`\\.debrief-live-hidden\\s+${esc}(?![\\w-])[^{]*\\{[^}]*display:\\s*none\\s*!important`);
            expect(css).toMatch(re);
        });
    }
});
