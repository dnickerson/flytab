/** CALL tab of the RADIO panel: suggestion, override, blanks, saved names, stale GPS. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
global.DiagLog = { log: vi.fn() };
new Function(read('web/shared/mag-var.js'))();
const load = (p, names) => Object.assign(global, new Function(read(p) + `\nreturn { ${names} };`)());
load('web/shared/tap-utils.js', 'wireTap');
load('web/shared/gps-fix.js', 'GpsFix');
load('web/shared/freq-entry.js', 'FreqEntry, FreqHistory');
load('web/shared/radio-calls.js', 'RadioSpeech, RadioNames, RadioCalls');
load('web/cockpit/radio-call-view.js', 'RadioCallView');
load('web/cockpit/freq-panel.js', 'FreqPanel');
const APTS = JSON.parse(read('tests/fixtures/radio-calls/airports.json')).airports;
const A = Object.fromEntries(APTS.map((a) => [a.icao, a]));

let sit, dest, phase, panel, view, db;
const fix = (o) => ({ gps_fix_quality: 2, timestamp: Date.now(), ground_speed: 0, true_course: 0, ...o });
const atApt = (k, o) => fix({ lat: A[k].lat, lon: A[k].lon, alt_msl: A[k].elev_ft, ...o });
const q = (s) => panel._el.querySelector(s);
const text = () => q('.rc-text').textContent;
async function open() { panel.show(); q('.freq-tab[data-tab="call"]').click(); await vi.waitFor(() => expect(view._state).toBeTruthy()); }
function choose(slot, value) { const s = q(`select[data-slot="${slot}"]`); s.value = value; s.dispatchEvent(new Event('change')); }

beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '<div class="map-area"></div>';
    dest = null; phase = null;
    db = {
        getAirport: vi.fn(async (k) => A[k]),
        getAirportsNear: vi.fn(async (lat, lon, r) => APTS.filter((a) => RadioCalls.distNm(lat, lon, a.lat, a.lon) <= r)),
    };
    panel = new FreqPanel(document.querySelector('.map-area'), {
        getSituation: () => sit,
        callView: (el) => (view = new RadioCallView(el, {
            getSituation: () => sit, getDestIdent: () => dest, getPhase: () => phase, nasrDb: db,
            getConfig: () => ({ tail: 'N194JT', type: 'RV9', sayExperimental: true, sayNovember: false }),
            onFrequency: (m, l) => panel.keepFrequency(m, l),
        })),
    });
});
afterEach(() => panel.hide());

describe('RadioCallView', () => {
    it('opens on the suggested call; choosing the runway and ATIS fills the blanks', async () => {
        sit = atApt('KJQF'); await open();
        expect(q('.rc-type').value).toBe('gnd_taxi');
        expect(text()).toContain('Concord Ground');
        expect(q('.rc-missing').textContent).toBe('[ATIS]');
        choose('atis', 'C');
        expect(text()).toContain('information Charlie');
    });

    it('override stays on refresh, and the suggestion is offered as a button', async () => {
        sit = atApt('KJQF'); await open();
        const s = q('.rc-type'); s.value = 'twr_ready'; s.dispatchEvent(new Event('change'));
        await view.refresh();
        expect(text()).toContain('Concord Tower');
        expect(q('.rc-suggest').hidden).toBe(false);
        q('.rc-suggest').click();
        expect(text()).toContain('Concord Ground');
        expect(q('.rc-suggest').hidden).toBe(true);
    });

    it('a new suggestion never swaps the call on screen', async () => {
        sit = atApt('KJQF'); await open();
        phase = 'runup'; await view.refresh();
        expect(text()).toContain('Concord Ground');
        expect(q('.rc-suggest').textContent).toContain('ready for departure');
    });

    it('after a flight the ground call is "clear of runway"; the next taxi-out resets it', async () => {
        view.noteSituation(atApt('KJQF', { ground_speed: 120 }));
        sit = atApt('KJQF'); await open();
        expect(q('.rc-type').value).toBe('gnd_clear');
        phase = 'taxi_out'; await view.refresh();
        expect(view._suggested).toBe('gnd_taxi');
    });

    it('no fix, a stale fix or a frozen feed gives no position and no call', async () => {
        for (const bad of [null, atApt('KJQF', { gps_fix_quality: 0 }), atApt('KJQF', { timestamp: Date.now() - 6000 })]) {
            sit = bad; panel.hide(); await open(); await view.refresh();
            expect(text()).toContain('No GPS position');
        }
    });

    it('tapping the frequency makes it current, with the facility name', async () => {
        sit = atApt('KJQF'); await open();
        q('.rc-freq').click();
        expect(FreqHistory.list()[0]).toMatchObject({ mhz: '121.850', label: 'Concord Ground' });
    });

    it('a corrected name is saved, used, and no longer asks to be checked', async () => {
        sit = atApt('KORL'); await open();
        expect(q('.rc-name .rc-check')).toBeTruthy();
        q('.rc-name input').value = 'Executive <b>'; q('.rc-save').click();
        expect(text()).toContain('Executive <b> Ground');
        expect(q('.rc-text b')).toBeNull();
        expect(q('.rc-name .rc-check')).toBeNull();
    });

    it('a runway chosen at one airport does not carry to another', async () => {
        sit = atApt('KJQF', { }); phase = 'runup'; await open();
        choose('rwy', '20');
        expect(text()).toContain('runway two zero');
        sit = atApt('KCAE'); view._near.at = null; await view.refresh();
        expect(text()).toContain('Columbia Tower');
        expect(text()).toContain('[runway]');
    });

    it('a non-towered field says so; hidden panel stops refreshing', async () => {
        sit = atApt('KLKR'); await open();
        expect(q('.rc-notes').textContent).toContain('KLKR has no tower');
        panel.hide();
        expect(view._timer).toBeNull();
    });

    it('a database error is logged and leaves the panel usable', async () => {
        db.getAirportsNear.mockRejectedValue(new Error('idb'));
        sit = atApt('KJQF'); await open();
        expect(DiagLog.log).toHaveBeenCalledWith('error', 'Radio call: idb');
        expect(text()).toContain('No facility');
    });
});
