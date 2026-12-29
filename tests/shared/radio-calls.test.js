/** Radio call wording, facilities, sector frequencies and suggestions, on real NASR airport records. */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
global.window = globalThis;
new Function(read('web/shared/mag-var.js'))();
const { RadioSpeech, RadioNames, RadioCalls } = new Function(read('web/shared/radio-calls.js') + '\nreturn { RadioSpeech, RadioNames, RadioCalls };')();
const APTS = JSON.parse(read('tests/fixtures/radio-calls/airports.json')).airports;
const A = Object.fromEntries(APTS.map((a) => [a.icao, a]));
const CFG = { tail: 'N194JT', type: 'RV9', ...JSON.parse(read('web/cockpit-config.json')).radioCalls };   // the shipped wording
const nearOf = (pos) => APTS.map((apt) => ({ apt, nm: RadioCalls.distNm(pos.lat, pos.lon, apt.lat, apt.lon) }))
    .filter((n) => n.nm <= 65).sort((a, b) => a.nm - b.nm);
/** nm from an airport on a true bearing */
const off = (apt, nm, brg) => ({ lat: apt.lat + nm / 60 * Math.cos(brg * Math.PI / 180), lon: apt.lon + nm / 60 * Math.sin(brg * Math.PI / 180) / Math.cos(apt.lat * Math.PI / 180) });
const at = (pos, o = {}) => RadioCalls.situate({ pos, near: nearOf(pos), dest: null, groundSpeed: 130, course: 0, altFt: 2500, ...o });
const V = { loc: 'the ramp', atis: 'C', dir: '', rwy: '20', twy: 'B', park: 'the ramp', intent: 'full stop', target: null };
const say = (id, st, v = V, cfg = CFG, step = 0, mode = 'words') => RadioCalls.text(RadioCalls.build(id, st, v, cfg).steps[step], mode);

describe('RadioSpeech', () => {
    it('altitudes (AIM 4-2-9), rounded to 100 ft', () => {
        expect(RadioSpeech.altitude(2480).words).toBe('two thousand five hundred');
        expect(RadioSpeech.altitude(12500).words).toBe('one two thousand five hundred');
        expect(RadioSpeech.altitude(10000).words).toBe('one zero thousand');
        expect(RadioSpeech.altitude(900).words).toBe('niner hundred');
        expect(RadioSpeech.altitude(19000).words).toBe('flight level one niner zero');
        expect(RadioSpeech.altitude(2960).words).toBe('three thousand');
        for (const bad of [null, undefined, NaN, -40, 20]) expect(RadioSpeech.altitude(bad)).toBeNull();
    });
    it('runways without a leading zero', () => {
        expect(RadioSpeech.runway('02').words).toBe('two');
        expect(RadioSpeech.runway('18L').words).toBe('one eight left');
        expect(RadioSpeech.runway('20').words).toBe('two zero');
        expect(RadioSpeech.runway('H1')).toBeNull();
    });
});

describe('call sign', () => {
    it('AIM 4-2-4: no "November" after the type; "Experimental" dropped afterward', () => {
        expect(RadioCalls.callsign(CFG, true).words).toBe('Experimental RV niner one niner four Juliett Tango');
        expect(RadioCalls.callsign(CFG, false).words).toBe('RV niner one niner four Juliett Tango');
    });
    it('sayNovember on adds it; without a type the N is always said', () => {
        expect(RadioCalls.callsign({ ...CFG, sayNovember: true }, true).words).toBe('Experimental RV niner November one niner four Juliett Tango');
        expect(RadioCalls.callsign({ ...CFG, type: '', sayNovember: false }, false).words).toBe('November one niner four Juliett Tango');
    });
});

describe('facilities', () => {
    beforeEach(() => localStorage.clear());
    it('tower name is the city, or the airport name when towered airports share it; never verified', () => {
        expect(RadioCalls.towerName(A.KJQF, APTS)).toMatchObject({ name: 'Concord', verified: false });
        expect(RadioCalls.towerName(A.KORL, APTS).name).toBe('Orlando Executive');
        expect(RadioCalls.towerName(A.KGMU, [A.KGSP]).name).toBe('Greenville');
    });
    it('a saved name wins and is verified; an empty one goes back', () => {
        RadioNames.set('KORL:twr', '  Executive ');
        expect(RadioCalls.towerName(A.KORL, APTS)).toMatchObject({ name: 'Executive', verified: true });
        RadioNames.set('KORL:twr', '');
        expect(RadioCalls.towerName(A.KORL, APTS).verified).toBe(false);
    });
    it('approach near Lancaster is Charlotte, from the published clearance contact', () => {
        for (const k of ['KLKR', 'KUZA', 'KEQY']) expect(RadioCalls.approachFor(nearOf(A[k]))).toMatchObject({ name: 'Charlotte', apt: { icao: 'KCLT' } });
        expect(RadioCalls.approachFor(nearOf(A.KCUB)).name).toBe('Columbia');
        expect(RadioCalls.approachFromCd('On Fss Freq, Ctc Charlotte Apch')).toBe('Charlotte');
        expect(RadioCalls.approachFromCd('Atlanta Artcc')).toBeNull();
    });
    it('no approach facility in range -> no call', () => {
        expect(RadioCalls.build('app_ff', at({ lat: 45, lon: -110 }), V, CFG)).toBeNull();
        expect(RadioCalls.build('twr_inbound', at({ lat: 45, lon: -110 }), V, CFG)).toBeNull();
    });
    it('runway list has no helipads', () => { expect(RadioCalls.runwayEnds(A.KJQF)).toEqual(['02', '20']); });
});

describe('sector frequencies', () => {
    it('parses degrees and altitude bands; anything else is null', () => {
        expect(RadioCalls.parseSector('120-295 8000 FT & BLW')).toEqual({ from: 120, to: 295, lo: -Infinity, hi: 8000 });
        expect(RadioCalls.parseSector('075-245  ABV 8000 FT')).toEqual({ from: 75, to: 245, lo: 8000, hi: Infinity });
        expect(RadioCalls.parseSector('6000-8000 FT')).toMatchObject({ from: null, lo: 6000, hi: 8000 });
        for (const s of ['WEST', 'RWY 18/36', '337-037 TO 19 DME, FL220 & BLW', '141-270 SAT', 'ON OR NORTH OF V12', '']) expect(RadioCalls.parseSector(s)).toBeNull();
    });
    it('Charlotte: one frequency by bearing and altitude', () => {
        const f = (mag, alt) => RadioCalls.frequencyFor(A.KCLT, 'app', { mag }, alt).pick?.freq;
        expect(f(170, 3500)).toBe('120.05');
        expect(f(60, 3500)).toBe('128.325');
        expect(f(330, 3500)).toBe('134.75');
        expect(f(170, 9500)).toBe('124.0');
        expect(f(20, 9500)).toBe('120.5');       // 246-074 wraps through north
    });
    it('compass-point sectors or no position: no pick, all listed', () => {
        const g = RadioCalls.frequencyFor(A.KGSP, 'app', { mag: 90 }, 3000);
        expect(g.pick).toBeNull(); expect(g.all.length).toBe(3);
        expect(RadioCalls.frequencyFor(A.KCLT, 'app', null, 3000).pick).toBeNull();
    });
    it('a single unsectored tower frequency is picked', () => {
        expect(RadioCalls.frequencyFor(A.KJQF, 'twr', null, null).pick.freq).toBe('134.65');
    });
});

describe('suggested call', () => {
    const g = (icao, o) => at({ lat: A[icao].lat, lon: A[icao].lon }, { groundSpeed: 5, altFt: A[icao].elev_ft, ...o });
    it('on the ground at a towered field: taxi, ready, clear', () => {
        expect(RadioCalls.suggest(g('KJQF'))).toBe('gnd_taxi');
        expect(RadioCalls.suggest(g('KJQF', { phase: 'runup' }))).toBe('twr_ready');
        expect(RadioCalls.suggest(g('KJQF', { landed: true }))).toBe('gnd_clear');
        expect(RadioCalls.suggest(g('KLKR'))).toBe('app_ff');
    });
    it('in the air: tower or approach by distance to the destination, else flight following', () => {
        expect(RadioCalls.suggest(at(off(A.KJQF, 12, 180), { dest: A.KJQF }))).toBe('twr_inbound');
        expect(RadioCalls.suggest(at(off(A.KJQF, 30, 180), { dest: A.KJQF }))).toBe('app_ff');
        expect(RadioCalls.suggest(at(off(A.KCAE, 20, 0), { dest: A.KCAE }))).toBe('app_inbound');
        expect(RadioCalls.suggest(at(off(A.KCAE, 5, 0), { dest: A.KCAE }))).toBe('twr_inbound');
    });
    it('no route: a towered field only when flying toward it', () => {
        expect(RadioCalls.suggest(at(off(A.KJQF, 10, 180), { course: 0 }))).toBe('twr_inbound');
        expect(RadioCalls.suggest(at(off(A.KJQF, 10, 180), { course: 180 }))).toBe('app_ff');
        expect(RadioCalls.suggest(at(off(A.KJQF, 10, 180), { course: undefined }))).toBe('app_ff');
        expect(RadioCalls.suggest(at(off(A.KJQF, 10, 180), { course: 0, dest: A.KLKR }))).toBe('app_ff');
    });
    it('a low slow pass over a field is not "on the ground" 500 ft up', () => {
        expect(at({ lat: A.KJQF.lat, lon: A.KJQF.lon }, { groundSpeed: 30, altFt: 1500 }).onGround).toBe(false);
    });
});

describe('the calls', () => {
    beforeEach(() => localStorage.clear());
    const gnd = (icao, o) => at({ lat: A[icao].lat, lon: A[icao].lon }, { groundSpeed: 3, altFt: A[icao].elev_ft, ...o });
    const CS = 'Experimental RV niner one niner four Juliett Tango';
    it('taxi', () => {
        expect(say('gnd_taxi', gnd('KJQF', { dest: A.KLKR }))).toBe(`Concord Ground, ${CS}, at the ramp, information Charlie, VFR to Lancaster, Kilo Lima Kilo Romeo, request taxi.`);
        expect(say('gnd_taxi', gnd('KJQF'), { ...V, dir: 'south' })).toContain('VFR southbound, request taxi.');
    });
    it('ready, inbound, clear', () => {
        expect(say('twr_ready', gnd('KJQF'))).toBe(`Concord Tower, ${CS}, holding short runway two zero, ready for departure.`);
        expect(say('twr_inbound', at(off(A.KJQF, 10, 128), { dest: A.KJQF }))).toBe(`Concord Tower, ${CS}, one zero miles southeast, two thousand five hundred, inbound for a full stop, information Charlie.`);
        expect(say('gnd_clear', gnd('KJQF', { landed: true }))).toBe('Concord Ground, RV niner one niner four Juliett Tango, clear of runway two zero, at Bravo, request taxi to the ramp.');
    });
    it('flight following in two steps, position from the closest K airport', () => {
        const st = at(off(A.KLKR, 5, 308), { dest: A.KJQF, altFt: 3480 });
        expect(say('app_ff', st)).toBe(`Charlotte Approach, ${CS}, VFR request.`);
        expect(say('app_ff', st, V, CFG, 1)).toBe('RV niner one niner four Juliett Tango, five miles northwest of Lancaster, Kilo Lima Kilo Romeo, three thousand five hundred, VFR to Concord, Kilo Juliett Quebec Foxtrot, request flight following.');
        expect(say('app_ff', st, V, CFG, 1, 'short')).toBe('RV9 194JT, 5 miles northwest of Lancaster, KLKR, 3,500, VFR to Concord, KJQF, request flight following.');
    });
    it('check in: level, climbing, descending', () => {
        const st = at(off(A.KLKR, 5, 308), { altFt: 3500 });
        expect(say('app_checkin', st)).toMatch(/level three thousand five hundred\.$/);
        expect(say('app_checkin', st, { ...V, target: 5500 })).toMatch(/three thousand five hundred climbing five thousand five hundred\.$/);
        expect(say('app_checkin', st, { ...V, target: 2500 })).toMatch(/descending two thousand five hundred\.$/);
    });
    it('anything not known is a marked blank, never invented', () => {
        const c = RadioCalls.build('twr_ready', gnd('KJQF'), { ...V, rwy: '' }, CFG);
        expect(c.steps[0].parts.filter((p) => p.missing).map((p) => p.words)).toEqual(['holding short [runway]']);
        const d = RadioCalls.build('twr_inbound', at(off(A.KJQF, 10, 128), { dest: A.KJQF, altFt: undefined }), { ...V, atis: '' }, CFG);
        expect(d.steps[0].parts.filter((p) => p.missing).map((p) => p.words)).toEqual(['[altitude]', '[ATIS]']);
    });
});
