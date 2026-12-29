/**
 * Flight debrief replay: recorded traffic, radar and METAR parsing and moment queries.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

globalThis.FlightReplayData = new Function(readFileSync('web/cockpit/flight-replay-data.js', 'utf8') + '\nreturn FlightReplayData;')();
globalThis.FisbNexrad = {
    REGIONAL_HOLD_MS: 900000,
    CONUS_HOLD_MS: 1800000,
    _productOf: (b) => (b.radarType === 64 || b.scale > 0) ? 'conus' : 'regional',
};
const { FlightReplayLayers: L, FlightReplayRadar } = new Function(
    readFileSync('web/cockpit/flight-replay-layers.js', 'utf8') + '\nreturn { FlightReplayLayers, FlightReplayRadar };')();

const inten = (v) => Array.from({ length: 128 }, () => v);
const blk = (lat, lon, v, extra = {}) => ({ lat, lon, h: 4, w: 48, intensity: inten(v), radarType: 0, scale: 0, ...extra });
const nex = (t, blocks) => JSON.stringify({ t, type: 'nexrad', dataTime: 'x', blocks });
const metar = (t, icao, obs, extra = {}) => JSON.stringify({ t, type: 'metar', icao, raw: 'RAW', observed_at: obs, cat: 'VFR', wind_dir: 180, ...extra });

describe('parseTrafficLine', () => {
    it('validates and normalises targets', () => {
        const line = '{"t":3,"ts":1000,"targets":[{"icao":"A1B2C3","cs":"N1<img>","lat":35,"lon":-80,"altFt":0,"hdg":"x"}]}';
        expect(L.parseTrafficLine(line)).toEqual({ ms: 1000, targets: [{ icao: 'A1B2C3', cs: '', lat: 35, lon: -80, altFt: null, hdg: 0 }] });
    });
    it('drops targets without position or valid icao, keeps good callsigns, wraps heading', () => {
        const r = L.parseTrafficLine(JSON.stringify({ ts: 5, targets: [
            { icao: 'A1B2C3', lat: null, lon: -80 },
            { icao: 'XYZ', lat: 35, lon: -80 },
            { icao: 'AABBCC', cs: ' N123AB ', lat: 35, lon: -80, altFt: 4500, hdg: 370 },
        ] }));
        expect(r.targets).toEqual([{ icao: 'AABBCC', cs: 'N123AB', lat: 35, lon: -80, altFt: 4500, hdg: 10 }]);
    });
    it('returns null for bad JSON or a non-finite ts', () => {
        expect(L.parseTrafficLine('{bad')).toBeNull();
        expect(L.parseTrafficLine('{"ts":"x","targets":[]}')).toBeNull();
    });
});

describe('weather lines', () => {
    const header = (t0) => JSON.stringify({ version: 1, t0 });
    it('parses nexrad, drops bad blocks, resets t0 on a later header', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, header(100));
        L.addWeatherLine(w, nex(5, [blk(35, -80, 3), { ...blk(35, -79, 3), intensity: inten(3).slice(1) }]));
        L.addWeatherLine(w, header(200));
        L.addWeatherLine(w, nex(1, [blk(36, -80, 2)]));
        L.finishWeather(w);
        expect(w.radar.length).toBe(2);
        expect(w.radar[0].ms).toBe(105000);
        expect(w.radar[0].blocks.length).toBe(1);
        expect(w.radar[0].blocks[0].received_at).toBe(105000);
        expect(w.radar[0].blocks[0]).toMatchObject({ latN: 35, lonW: -80, height: 4, width: 48 });
        expect(w.radar[0].blocks[0].intensity).toBeInstanceOf(Uint8Array);
        expect(w.radar[1].ms).toBe(201000);
        expect(w.bad).toBe(0);
    });
    it('sorts radar by ms in finishWeather', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, header(0));
        L.addWeatherLine(w, nex(9, [blk(1, 1, 1)]));
        L.addWeatherLine(w, nex(2, [blk(2, 2, 1)]));
        L.finishWeather(w);
        expect(w.radar.map((r) => r.ms)).toEqual([2000, 9000]);
    });
    it('keeps a repeated metar once, nulls a bad cat, caps raw', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, header(0));
        L.addWeatherLine(w, metar(1, 'KLKR', 'T1'));
        L.addWeatherLine(w, metar(2, 'KLKR', 'T1'));
        L.addWeatherLine(w, metar(3, 'KCAE', 'T2', { cat: 'XYZ', raw: 'x'.repeat(1500) }));
        expect(w.metars.get('KLKR').length).toBe(1);
        expect(w.metars.get('KLKR')[0].ms).toBe(1000);
        expect(w.metars.get('KLKR')[0].decoded).toMatchObject({ wind_dir: 180, flight_category: 'VFR' });
        const c = w.metars.get('KCAE')[0];
        expect(c.cat).toBeNull();
        expect(c.raw.length).toBe(1000);
    });
    it('sanitises decoded fields and observed_at by type and size', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, header(0));
        L.addWeatherLine(w, metar(1, 'KLKR', 'y'.repeat(100000), {
            wind_dir: 'z'.repeat(100000), wind_speed: { a: 1 }, wind_gust: [1, [2]], temp_c: Infinity,
            wind_variable: true, visibility_sm: 10, altimeter: 29.92,
            cb_skies: [{ coverage: 'SCT', height_ft: 2500, type: 'CB' }, { coverage: 'x'.repeat(5000), height_ft: 'a', type: {} }, 'junk',
                ...Array.from({ length: 50 }, () => ({ coverage: 'FEW', height_ft: 3000, type: 'TCU' }))],
        }));
        const r = w.metars.get('KLKR')[0];
        expect(r.observedAt).toBeNull();
        expect(r.decoded.observed_at).toBeNull();
        expect(r.decoded.wind_dir).toBeNull();
        expect(r.decoded.wind_speed).toBeNull();
        expect(r.decoded.wind_gust).toBeNull();
        expect(r.decoded.temp_c).toBeNull();
        expect(r.decoded.wind_variable).toBe(true);
        expect(r.decoded.visibility_sm).toBe(10);
        expect(r.decoded.altimeter).toBe(29.92);
        expect(r.decoded.cb_skies.length).toBeLessThanOrEqual(10);
        expect(r.decoded.cb_skies[0]).toEqual({ coverage: 'SCT', height_ft: 2500, type: 'CB' });
        for (const s of r.decoded.cb_skies) {
            expect(s.coverage === null || s.coverage.length <= 16).toBe(true);
            expect(s.height_ft === null || Number.isFinite(s.height_ft)).toBe(true);
        }
        expect(JSON.stringify(r.decoded).length).toBeLessThan(5000);
    });
    it('keeps every report that has no observed_at, deduping on raw', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, header(0));
        L.addWeatherLine(w, metar(1, 'KLKR', null, { raw: 'FIRST' }));
        L.addWeatherLine(w, metar(2, 'KLKR', null, { raw: 'SECOND' }));
        L.addWeatherLine(w, metar(3, 'KLKR', null, { raw: 'SECOND' }));
        L.addWeatherLine(w, metar(4, 'KLKR', '', { raw: 'THIRD' }));
        expect(w.metars.get('KLKR').map((m) => m.raw)).toEqual(['FIRST', 'SECOND', 'THIRD']);
        expect(L.metarAt(w, 'KLKR', 2500).raw).toBe('SECOND');
        expect(w.metars.get('KLKR')[0].observedAt).toBeNull();
    });
    it('ignores other types, counts truncated lines and data before a header', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, nex(1, [blk(1, 1, 1)]));
        expect(w.bad).toBe(1);
        L.addWeatherLine(w, header(0));
        L.addWeatherLine(w, '{"t":2,"type":"notam","text":"version of things"}');
        expect(w.bad).toBe(1);
        expect(w.radar.length + w.metars.size).toBe(0);
        L.addWeatherLine(w, '{"t":3,"type":"nexrad","blocks":[{"lat":3');
        expect(w.bad).toBe(2);
    });
});

describe('trafficAt', () => {
    const snaps = [{ ms: 0, targets: ['a'] }, { ms: 5000, targets: ['b'] }];
    it('picks the latest snap within the age limit', () => {
        expect(L.trafficAt(snaps, 4999)).toEqual(['a']);
        expect(L.trafficAt(snaps, 5000)).toEqual(['b']);
        expect(L.trafficAt(snaps, 20000)).toEqual(['b']);
        expect(L.trafficAt(snaps, 20001)).toEqual([]);
        expect(L.trafficAt(snaps, -1)).toEqual([]);
        expect(L.trafficAt([], 5)).toEqual([]);
    });
});

describe('styleTraffic', () => {
    // 1 nm of latitude is 1/60 degree.
    const at = (nm, altFt) => ({ icao: 'AABBCC', cs: '', lat: 35 + nm / 60, lon: -80, altFt, hdg: 0 });
    const own = { lat: 35, lon: -80, altFt: 3000 };
    const band = { maxAboveAlt: 5000, maxBelowAlt: 5000 };
    it('colours by distance and altitude, labels signed feet like the live map', () => {
        const r = L.styleTraffic([at(0.5, 3300), at(2, 3800), at(10, 3300), at(0.5, 2700)], own, band);
        expect(r.map((t) => t.color)).toEqual(['#ff4444', '#ffaa00', '#ffffff', '#ff4444']);
        expect(r[0].altLabel).toBe('+300');
        expect(r[3].altLabel).toBe('-300');
    });
    it('drops targets outside the band', () => {
        expect(L.styleTraffic([at(1, 9000)], own, band)).toEqual([]);
    });
    it('keeps unknown-altitude targets white with no label', () => {
        const r = L.styleTraffic([at(0.1, null)], own, band);
        expect(r.length).toBe(1);
        expect(r[0]).toMatchObject({ color: '#ffffff', altLabel: '' });
    });
    it('drops nothing and colours white when own altitude is missing', () => {
        for (const o of [{ ...own, altFt: 0 }, { ...own, altFt: NaN }, null]) {
            const r = L.styleTraffic([at(0.5, 9000), at(0.5, 3100)], o, band);
            expect(r.map((t) => t.color)).toEqual(['#ffffff', '#ffffff']);
            expect(r.map((t) => t.altLabel)).toEqual(['', '']);
        }
    });
});

describe('FlightReplayRadar', () => {
    const A = (v) => ({ latN: 35, lonW: -80, height: 4, width: 48, intensity: Uint8Array.from(inten(v)), radarType: 0, scale: 0 });
    const B = () => ({ latN: 36, lonW: -81, height: 4, width: 48, intensity: Uint8Array.from(inten(9)), radarType: 64, scale: 1 });
    const mkRecords = () => [
        { ms: 0, blocks: [{ ...A(1), received_at: 0 }] },
        { ms: 60000, blocks: [{ ...A(2), received_at: 60000 }] },
        { ms: 120000, blocks: [{ ...B(), received_at: 120000 }] },
    ];
    const snap = (r) => [...r.blocks].map(([k, b]) => [k, b.intensity[0]]).sort();

    it('applies records up to ms, latest block per key winning', () => {
        const r = new FlightReplayRadar(mkRecords()).at(90000);
        expect(r.blocks.size).toBe(1);
        expect(r.blocks.get('regional,35,-80').intensity[0]).toBe(2);
    });
    it('expires blocks by product hold', () => {
        const r = new FlightReplayRadar(mkRecords()).at(60000 + 900001);
        expect([...r.blocks.keys()]).toEqual(['conus,36,-81']);
    });
    it('seek equals fresh build', () => {
        const x = new FlightReplayRadar(mkRecords());
        x.at(130000); x.at(10000);
        const seeked = x.at(130000);
        expect(snap(seeked)).toEqual(snap(new FlightReplayRadar(mkRecords()).at(130000)));
    });
    it('treats a non-finite ms as no change and keeps backward seeks working', () => {
        const x = new FlightReplayRadar(mkRecords());
        x.at(130000);
        for (const bad of [NaN, undefined, Infinity]) {
            const r = x.at(bad);
            expect(r.changed).toBe(false);
            expect(r.blocks.size).toBe(2);
        }
        expect([...x.at(10000).blocks.keys()]).toEqual(['regional,35,-80']);
    });
    it('reports changed only when something was applied or expired', () => {
        const x = new FlightReplayRadar(mkRecords());
        expect(x.at(1000).changed).toBe(true);
        expect(x.at(1000).changed).toBe(false);
        expect(x.at(2000).changed).toBe(false);
        expect(x.at(900001).changed).toBe(true); // A (received 0) expired
    });
    it('a backward seek to before the first record that empties the map reports changed', () => {
        const x = new FlightReplayRadar(mkRecords().slice(1));   // first record at 60000
        expect(x.at(70000).blocks.size).toBe(1);
        const r = x.at(10000);
        expect(r.blocks.size).toBe(0);
        expect(r.changed).toBe(true);
        expect(x.at(10000).changed).toBe(false);                 // nothing to clear the second time
        const e = new FlightReplayRadar(mkRecords().slice(1));
        e.at(20000);                                              // empty already
        expect(e.at(10000).changed).toBe(false);                  // clearing an empty map is no change
    });
});

describe('metarAt / stationCats', () => {
    it('finds the report in effect by received time', () => {
        const w = L.newWeather();
        L.addWeatherLine(w, '{"version":1,"t0":0}');
        L.addWeatherLine(w, metar(5, 'KLKR', 'T2', { cat: 'IFR' }));
        L.addWeatherLine(w, metar(1, 'KLKR', 'T1'));
        L.addWeatherLine(w, metar(2, 'KCAE', 'T9', { cat: 'XYZ' }));
        expect(L.metarAt(w, 'KLKR', 4000).ms).toBe(1000);
        expect(L.metarAt(w, 'KLKR', 5000).cat).toBe('IFR');
        expect(L.metarAt(w, 'KLKR', 500)).toBeNull();
        expect(L.metarAt(w, 'KZZZ', 9000)).toBeNull();
        expect(L.stationCats(w, 500).size).toBe(0);
        expect([...L.stationCats(w, 6000)]).toEqual([['KLKR', 'IFR']]);
    });
});
