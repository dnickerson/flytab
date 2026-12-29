/**
 * LOAD on a plate loads that plate's procedure (2026-12-28). It took the first
 * I## for the runway, so the KBEH RNAV (GPS) RWY 28 plate put the ILS 28's fixes
 * (WOVKA, not GIDPE) in the route -- 686 RNAV plates in cycle 2613. The CIFP
 * rows below are KBEH's from that cycle.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const ApproachCharts = new Function('wireTap',
    readFileSync('web/cockpit/approach-charts.js', 'utf8') + '\nreturn ApproachCharts;')(
    (el, fn) => el.addEventListener('click', fn));

const step = (transition, fix_id, altitude1, path_term = 'TF') => ({ transition, fix_id, altitude1, path_term });
const KBEH = {
    procedures: [
        { name: 'I28', proc_type: 'APPROACH', transitions: ['WOVKA'] },
        { name: 'L28', proc_type: 'APPROACH', transitions: ['WOVKA'] },
        { name: 'R10', proc_type: 'APPROACH', transitions: ['TABGE', 'TAMPE', 'ZUYDU'] },
        { name: 'R28', proc_type: 'APPROACH', transitions: ['HAPUR', 'WIPEP'] },
    ],
    details: {
        I28: [step('', 'WOVKA', 3000, 'IF'), step('', 'MALLY', 2200, 'CF'), step('', 'RW28', 694, 'CF'), step('', '', 1300, 'CA'),
              step('', 'WOVKA', 3000, 'DF'), step('WOVKA', 'WOVKA', 3000, 'HF')],
        R28: [step('', 'GIDPE', 2500, 'IF'), step('', 'MALLY', 2200), step('', 'WESUG', 1220), step('', 'RW28', 694), step('', '', 849, 'CA'),
              step('', 'ZUYDU', 2500, 'DF'), step('HAPUR', 'HAPUR', 0, 'IF'), step('HAPUR', 'GIDPE', 2500),
              step('WIPEP', 'WIPEP', 0, 'IF'), step('WIPEP', 'GIDPE', 2500)],
    },
};
const FIXES = {
    GIDPE: [42.126011, -86.159744], MALLY: [42.127108, -86.305764], WESUG: [42.127558, -86.373622], HAPUR: [42.016236, -86.017953],
    WIPEP: [42.205367, -85.974381], ZUYDU: [42.129147, -86.693653], WOVKA: [42.126233, -86.187728],
};
const at = (id) => (FIXES[id] ? { lat: FIXES[id][0], lon: FIXES[id][1] } : null);

const procs = (...names) => names.map((proc_name) => ({ proc_name, proc_type: 'APPROACH', transitions: [] }));
const match = (chart, ...names) => ApproachCharts.matchPlateToProc(chart, procs(...names))?.proc_name ?? null;

describe('LOAD from the KBEH plates', () => {
    let ac, loaded, onLoad;
    beforeEach(() => {
        loaded = [];
        onLoad = (e) => loaded.push(e.detail);
        document.addEventListener('cifp:load-procedure', onLoad);
        ac = Object.create(ApproachCharts.prototype);
        Object.assign(ac, {
            _cifpBundle: { KBEH }, _container: document.createElement('div'), _procPickerEl: null, _showToast: vi.fn(),
            _nasrDb: { getFix: async (id) => at(id), getNavaid: async () => null,
                       getAirport: async () => ({ icao: 'KBEH', lat: 42.1283, lon: -86.4248, elev_ft: 649 }) },
        });
    });
    afterEach(() => document.removeEventListener('cifp:load-procedure', onLoad));

    const load = (name, pdf_name) => ac._loadCurrentPlateProc({ icao: 'KBEH', chart_name: name, pdf_name });
    const items = () => [...ac._container.querySelectorAll('.cifp-proc-item')];
    const pick = async (re) => { items().find((el) => re.test(el.textContent)).click(); await vi.waitFor(() => expect(loaded.length).toBe(1)); };
    const route = () => loaded[0].insertBefore.map((w) => w.icao);

    it('RNAV (GPS) RWY 28 offers its own entries and loads R28, never the ILS', async () => {
        await load('RNAV (GPS) RWY 28', '00721R28.PDF');
        expect(loaded).toEqual([]);                          // the ILS used to load here, unasked
        expect(items().map((el) => el.textContent)).toEqual(['HAPUR', 'WIPEP', 'Direct to GIDPE \u2014 only when cleared by ATC']);
        await pick(/HAPUR/);
        expect(loaded[0].procName).toBe('R28');
        expect(route()).toEqual(['HAPUR', 'GIDPE', 'MALLY', 'WESUG', 'RW28']);
        expect(loaded[0].insertAfter.map((w) => w.icao)).toEqual(['ZUYDU']);
    });

    it('Direct to GIDPE: the route starts at GIDPE, each fix once', async () => {
        await load('RNAV (GPS) RWY 28', '00721R28.PDF');
        await pick(/^Direct to GIDPE/);
        expect(loaded[0]).toMatchObject({ procName: 'R28', transition: '' });
        expect(route()).toEqual(['GIDPE', 'MALLY', 'WESUG', 'RW28']);
    });

    it('ILS OR LOC RWY 28 still loads the ILS', async () => {
        await load('ILS OR LOC RWY 28', '00721IL28.PDF');
        await vi.waitFor(() => expect(loaded.length).toBe(1));
        expect(loaded[0].procName).toBe('I28');
        expect(route()).toEqual(['WOVKA', 'MALLY', 'RW28']);
    });

    it('a plate with no matching procedure opens the full list instead of guessing', async () => {
        await load('VOR RWY 28', '00721V28.PDF');
        expect(loaded).toEqual([]);
        expect(items().map((el) => el.dataset.proc)).toEqual(['I28', 'L28', 'R10', 'R28']);
    });
});

describe('matchPlateToProc', () => {
    it.each([
        ['RNAV (GPS) RWY 02', 'R02', ['I02', 'L02', 'R02']],
        ['RNAV (GPS) RWY 6', 'R06', ['R06', 'R24']],                       // CIFP pads the runway
        ['RNAV (GPS) Y RWY 28', 'R28-Y', ['R28', 'R28-Y', 'R28-Z']],
        ['RNAV (GPS) Y RWY 28L', 'R28LY', ['I28L', 'R28RY', 'R28LZ', 'R28LY']],
        ['RNAV (RNP) Z RWY 28', 'H28-Z', ['R28-Z', 'H28-Z']],
        ['ILS Z OR LOC RWY 22R', 'I22RZ', ['I22L', 'L22R', 'I22RZ']],
        ['ILS OR LOC RWY 10', null, ['L10', 'R10']],
        ['LOC RWY 10', 'L10', ['I10', 'L10']],
        ['LOC BC RWY 30', 'B30', ['I30', 'L30', 'B30']],
        ['VOR RWY 18', 'S18', ['I18', 'R18', 'S18']],
        ['VOR OR TACAN RWY 36', 'S36', ['S36', 'R36']],
        ['VOR/DME RWY 08', 'D08', ['D08', 'I08', 'L08', 'R08']],
        ['VOR RWY 08', null, ['D08', 'I08', 'L08', 'R08']],                // KLNS: a different plate
        ['VOR RWY 34', null, ['S34', 'V34']],                              // KOQU: ambiguous
        ['GPS RWY 15', 'P15', ['P15', 'R15']],
        ['ILS RWY 09R (CAT II - III)', 'I09R', ['I09L', 'I09R', 'L09R']],
        ['RNAV (GPS) PRM Y RWY 10', 'R10-Y', ['H10-Z', 'I10', 'R10-Y']],
        ['RNAV (GPS) RWY 28', null, ['I28', 'L28']],
        ['RNAV (GPS) RWY 28', null, ['R28L', 'R28R', 'R28-Y']],            // another runway or variant
        ['RNAV (GPS)-A', null, ['I28', 'R28']],
        ['COPTER RNAV (GPS) RWY 05', null, ['R05']],
        ['VOR RWY 17L/R', null, ['V17', 'V17L']],
        ['', null, ['R28']],
    ])('%s -> %s', (chart, want, names) => expect(match(chart, ...names)).toBe(want));

    it('never matches a departure or arrival', () => {
        expect(ApproachCharts.matchPlateToProc('RNAV (GPS) RWY 28', [{ proc_name: 'R28', proc_type: 'SID', transitions: [] }])).toBe(null);
    });
});

describe('directEntryFix', () => {
    const proc = (proc_name, ...transitions) => ({ proc_name, proc_type: 'APPROACH', transitions });
    const steps = KBEH.details.R28;
    it('the fix the transitions join at', () => expect(ApproachCharts.directEntryFix(proc('R28', 'HAPUR', 'WIPEP'), steps)).toBe('GIDPE'));
    it('not when it is already a transition', () => expect(ApproachCharts.directEntryFix(proc('R28', 'HAPUR', 'GIDPE'), steps)).toBe(null));
    it('not when no transition joins there', () => expect(ApproachCharts.directEntryFix(proc('R28'), steps)).toBe(null));
    it('not for an ILS (its first fix may not be on the plate)', () => {
        expect(ApproachCharts.directEntryFix(proc('I31', 'ADM'), [step('', 'CFLBH', 2700, 'IF'), step('ADM', 'ADM', 0, 'IF'), step('ADM', 'CFLBH', 0)])).toBe(null);
    });
    it('not without procedure steps', () => expect(ApproachCharts.directEntryFix(proc('R28', 'HAPUR'), undefined)).toBe(null));
});
