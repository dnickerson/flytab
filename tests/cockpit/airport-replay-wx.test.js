/**
 * Airport panel during a flight replay: the recorded METAR in effect at the replay's moment.
 *
 * FlightReplay hands the panel a hook (setReplayWx(fn)); fn(icao) is null when no replay holds the
 * map, else { atMs, metar, loading } with metar the record from FlightReplayLayers.addWeatherLine
 * ({ ms, icao, raw, observedAt, cat, decoded }) or null. While it is non-null the WX tab shows the
 * recorded METAR (RECORDED) and nothing live: no cache, internet, FIS-B, TAF fetch or listeners.
 *
 * Real: AirportPopup, WindCompass, wireTap. Stubbed: fetch, the NASR store, a FIS-B client.
 * All data is synthetic.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
const { wireTap } = new Function(read('web/shared/tap-utils.js') + '\nreturn { wireTap };')();
const { WindCompass } = new Function(read('web/cockpit/wind-compass.js') + '\nreturn { WindCompass };')();
const AirportPopup = new Function(read('web/cockpit/airport-popup.js') + '\nreturn AirportPopup;')();

const NOW = Date.parse('2026-12-19T15:00:00Z');          // the tablet's clock: the day after the flight
const AT = Date.UTC(2026, 11, 18, 19, 42);               // the replay's moment
const KLKR = { icao: 'KLKR', name: 'LANCASTER COUNTY', lat: 34.72, lon: -80.85, elev_ft: 486,
    runways: [{ id: '06/24', length_ft: 6004 }], frequencies: [] };

/** A recorded METAR as FlightReplayLayers.addWeatherLine keeps it (synthetic). */
function rec(ms, raw, obs, extra = {}) {
    return {
        ms, icao: 'KLKR', raw, observedAt: obs, cat: 'VFR',
        decoded: {
            wind_dir: 270, wind_speed: 8, wind_gust: null, wind_variable: false, visibility_sm: 10,
            visibility_plus: false, ceiling_ft: null, temp_c: 5, dewpoint_c: -2, altimeter: 30.12,
            cb_skies: [], observed_at: obs, flight_category: 'VFR', ...extra,
        },
    };
}
const REC_1935 = rec(Date.UTC(2026, 11, 18, 19, 36), 'KLKR 181935Z <script>x</script> 27008KT 10SM CLR 05/M02 A3012', '2026-12-18T19:35:00.000Z');
const REC_2035 = rec(Date.UTC(2026, 11, 18, 20, 36), 'KLKR 182035Z 28010KT 10SM CLR 06/M02 A3010', '2026-12-18T20:35:00.000Z');

let nasrWx, fisb, vectorLayers, getWeather;

function newPopup() {
    getWeather = vi.fn(async (id) => (nasrWx[id] ? JSON.parse(JSON.stringify(nasrWx[id])) : null));
    const p = new AirportPopup({ closePopup() {} }, {
        getWeather,
        putWeather: async () => {},
        getRemarks: async () => [],
    });
    p.initPanel(document.body);
    p.setFisbClient(fisb);
    p.setVectorLayers(vectorLayers);
    return p;
}
async function settle() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 20; i++) await Promise.resolve();
}
const wxPane = () => document.querySelector('.apt-tab-pane[data-pane="wx"]');
const windPane = () => document.querySelector('.apt-wind-pane');
const panelOpen = () => document.querySelector('.airport-panel').classList.contains('open');

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    document.body.innerHTML = '';
    globalThis.wireTap = wireTap;
    globalThis.WindCompass = WindCompass;
    globalThis.NasrDB = { haversineNm: () => 5 };
    globalThis.CockpitConfig = { get: () => null };
    globalThis.Settings = { workerBase: 'https://proxy.test/api' };
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => [] }));
    nasrWx = { KLKR: { metar: { raw: 'KLKR 191453Z 00000KT 10SM CLR 08/01 A3020', decoded: { flight_category: 'VFR' } }, source: 'plan' } };
    fisb = {
        getMetar: vi.fn(() => null),
        getTaf: vi.fn(() => null),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    };
    vectorLayers = { _internetMetars: new Map(), _onInternetMetar: null };
});

afterEach(() => {
    vi.useRealTimers();
    for (const k of ['NasrDB', 'CockpitConfig', 'Settings', 'WindCompass']) delete globalThis[k];
});

describe('nothing from today and no live route action in a replay panel (review findings)', () => {
    const TFR_NEAR = [{ distanceNm: 0, status: 'active', tfr: { id: '6/1234', legal: '99.7', text: 'TODAY TFR' },
        area: { polygon: [[34.7, -80.9]], start: null, end: null, lowerFt: 0, lowerRef: 'SFC', upperFt: 3000, upperRef: 'MSL' } }];
    afterEach(() => { delete window.app; document.body.className = ''; });

    it("today's TFRs near the airport are listed live, not during a replay", async () => {
        window.app = { faaTfr: { near: () => TFR_NEAR }, cockpitMap: { isDebriefing: () => false } };
        const live = newPopup();
        expect(live._tfrBlockHtml(KLKR)).toContain('6/1234');
        window.app.cockpitMap.isDebriefing = () => true;
        expect(live._tfrBlockHtml(KLKR)).toBe('');
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        await settle();
        expect(document.querySelector('.airport-panel').textContent).not.toContain('6/1234');
    });

    it('Direct-To does nothing during a replay (and the CSS hides its buttons); it works live', async () => {
        const onDirectTo = vi.fn();
        window.app = { cockpitMap: { isDebriefing: () => true } };
        const p = newPopup();
        p._onDirectTo = onDirectTo;
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        await settle();
        const chip = document.querySelector('.apt-chip[data-action="direct-to"]');
        chip.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        expect(onDirectTo).not.toHaveBeenCalled();
        window.app.cockpitMap.isDebriefing = () => false;
        expect(p._directTo(KLKR)).toBe(true);
        expect(onDirectTo).toHaveBeenCalledWith(KLKR);
        const css = read('web/style.css');
        for (const sel of ['.apt-chip', '.popup-btn']) {
            const esc = sel.replace('.', '\\.');
            expect(css, sel).toMatch(new RegExp(`body\\.debrief-replay\\s+${esc}\\[data-action="direct-to"\\][^{]*\\{[^}]*display:\\s*none\\s*!important`));
        }
    });
});

describe('recorded METAR during a replay', () => {
    it('shows the METAR in effect at the replay moment, RECORDED, escaped, no TAF, nothing live', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        await settle();
        const pane = wxPane();
        expect(pane.querySelector('.wx-recorded-hdr').textContent).toBe('RECORDED · METAR in effect at 19:42Z');
        expect(pane.querySelector('.wx-source').textContent).toBe('RECORDED');
        expect(pane.querySelector('script')).toBeNull();
        expect(pane.querySelector('.wx-metar').textContent).toContain('KLKR 181935Z <script>x</script> 27008KT');
        expect(pane.querySelector('.wx-taf')).toBeNull();
        expect(pane.textContent).not.toContain('TAF');
        // Age at the replay's moment (19:35 observed, 19:42 replay), not at the tablet's clock.
        expect(pane.querySelector('.wx-age').textContent).toBe('(7m ago)');
        expect(pane.textContent).not.toContain('KLKR 191453Z');           // not today's cached METAR
        // Nothing live consulted or started.
        expect(fetch).not.toHaveBeenCalled();
        expect(fisb.getMetar).not.toHaveBeenCalled();
        expect(fisb.getTaf).not.toHaveBeenCalled();
        expect(fisb.addEventListener).not.toHaveBeenCalled();
        expect(getWeather).not.toHaveBeenCalled();
        expect(vectorLayers._onInternetMetar).toBeNull();
        // The WIND tab draws the recorded wind, says where it came from, and ages it at the replay's moment.
        expect(windPane().textContent).toContain('RECORDED METAR 1935Z');
        expect(windPane().textContent).toContain('270°T');
        expect(windPane().textContent).toContain('(7m ago)');
        expect(windPane().textContent).not.toContain('STALE');
    });

    it('no METAR received yet: "No METAR from <ICAO> received by HH:MMZ on this flight."', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: null, loading: false }));
        await p.show(KLKR);
        await settle();
        expect(wxPane().textContent).toContain('No METAR from KLKR received by 19:42Z on this flight.');
        expect(wxPane().textContent).not.toContain('No weather data');
        expect(fetch).not.toHaveBeenCalled();
        expect(getWeather).not.toHaveBeenCalled();
    });

    it('no weather file loaded (none): "No recorded weather for this flight.", not "No METAR from"', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: null, loading: false, none: true }));
        await p.show(KLKR);
        await settle();
        expect(wxPane().querySelector('.wx-recorded-hdr').textContent).toBe('RECORDED · METAR in effect at 19:42Z');
        expect(wxPane().querySelector('.wx-time').textContent).toBe('No recorded weather for this flight.');
        expect(wxPane().textContent).not.toContain('No METAR from');
        expect(fetch).not.toHaveBeenCalled();
        expect(getWeather).not.toHaveBeenCalled();
    });

    it('a change of none alone re-renders the pane', async () => {
        let r = { atMs: AT, metar: null, loading: false, none: false };
        const p = newPopup();
        p.setReplayWx(() => r);
        await p.show(KLKR);
        expect(wxPane().textContent).toContain('No METAR from KLKR received by 19:42Z on this flight.');
        r = { atMs: AT, metar: null, loading: false, none: true };
        p.replayMomentChanged();
        expect(wxPane().textContent).toContain('No recorded weather for this flight.');
        expect(wxPane().textContent).not.toContain('No METAR from');
    });

    it('the ICAO in that line is escaped', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: null, loading: false }));
        await p.show({ ...KLKR, icao: 'K<b>X' });
        expect(wxPane().querySelector('b')).toBeNull();
        expect(wxPane().textContent).toContain('No METAR from K<b>X received by 19:42Z');
    });

    it('while the recorded weather loads it says so; when the load ends the pane re-renders, even with no METAR', async () => {
        let r = { atMs: AT, metar: null, loading: true };
        const p = newPopup();
        p.setReplayWx(() => r);
        await p.show(KLKR);
        expect(wxPane().querySelector('.wx-recorded-hdr').textContent).toBe('RECORDED · METAR in effect at 19:42Z');
        expect(wxPane().textContent).toContain('Recorded weather is loading…');
        r = { atMs: AT, metar: null, loading: false };
        p.replayMomentChanged();
        expect(wxPane().textContent).not.toContain('loading');
        expect(wxPane().textContent).toContain('No METAR from KLKR received by 19:42Z on this flight.');
    });

    it('recorded decoded strings never reach HTML as markup, and a string altimeter does not break the panel', async () => {
        const hostile = rec(REC_1935.ms, 'KLKR 181935Z VRB05KT', '2026-12-18T19:35:00.000Z', {
            wind_dir: '<img src=x onerror=alert(1)>', wind_speed: '<img src=y onerror=alert(2)>',
            wind_gust: '<i>g</i>', wind_variable: true, visibility_sm: '<u>v</u>', temp_c: '<s>t</s>',
            dewpoint_c: '<s>d</s>', altimeter: '30.12', observed_at: '<b>obs</b>', flight_category: '<b>VFR</b>',
            cb_skies: [{ coverage: null, height_ft: null, type: null }],
        });
        hostile.cat = '<b>VFR</b>';
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: hostile, loading: false }));
        await expect(p.show(KLKR)).resolves.toBeUndefined();
        expect(panelOpen()).toBe(true);
        const panel = document.querySelector('.airport-panel');
        expect(panel.querySelectorAll('img, i, u, s, b, script')).toHaveLength(0);
        expect(wxPane().querySelector('.wx-metar').textContent).toContain('KLKR 181935Z VRB05KT');
    });
});

describe('the live path when no replay holds the map', () => {
    it('setReplayWx(null): the panel is exactly the live one (cache, FIS-B, TAF fetch, listeners)', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        p.setReplayWx(null);
        await p.show(KLKR);
        await settle();
        expect(getWeather).toHaveBeenCalledWith('KLKR');
        expect(fisb.getMetar).toHaveBeenCalledWith('KLKR');
        expect(fisb.addEventListener).toHaveBeenCalledWith('fisb:metar', expect.any(Function));
        expect(typeof vectorLayers._onInternetMetar).toBe('function');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(wxPane().querySelector('.wx-recorded-hdr')).toBeNull();
        expect(wxPane().querySelector('.wx-source').textContent).toBe('PLAN');
        expect(wxPane().textContent).toContain('KLKR 191453Z');
    });

    it('a hook returning null (no replay on the map) takes the live path', async () => {
        const p = newPopup();
        p.setReplayWx(() => null);
        await p.show(KLKR);
        await settle();
        expect(getWeather).toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(wxPane().querySelector('.wx-recorded-hdr')).toBeNull();
    });

    it('a hook that throws takes the live path', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const p = newPopup();
        p.setReplayWx(() => { throw new Error('boom'); });
        await p.show(KLKR);
        await settle();
        expect(getWeather).toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(wxPane().querySelector('.wx-recorded-hdr')).toBeNull();
        expect(wxPane().textContent).toContain('KLKR 191453Z');
        warn.mockRestore();
    });

    it('a live open still waiting on the cache does not replace a recorded panel opened after it', async () => {
        let release;
        const p = newPopup();
        p._nasr.getWeather = () => new Promise((res) => { release = res; });
        const live = p.show(KLKR);                     // live: waits on the cache
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);                            // recorded
        release(nasrWx.KLKR);
        await live;
        await settle();
        expect(wxPane().querySelector('.wx-recorded-hdr')).not.toBeNull();
        expect(fetch).not.toHaveBeenCalled();
        expect(fisb.addEventListener).not.toHaveBeenCalled();
    });
});

describe('replayMomentChanged', () => {
    it('a newer record for the station re-renders the WX pane', async () => {
        let r = { atMs: AT, metar: REC_1935, loading: false };
        const p = newPopup();
        p.setReplayWx(() => r);
        await p.show(KLKR);
        r = { atMs: Date.UTC(2026, 11, 18, 20, 40), metar: REC_2035, loading: false };
        p.replayMomentChanged();
        expect(wxPane().querySelector('.wx-metar').textContent).toContain('KLKR 182035Z');
        expect(wxPane().querySelector('.wx-recorded-hdr').textContent).toBe('RECORDED · METAR in effect at 20:40Z');
        expect(windPane().textContent).toContain('RECORDED METAR 2035Z');
    });

    it('the same record at the same minute does not touch the DOM', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        const pane = wxPane();
        const first = pane.firstElementChild;
        const html = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
        const set = vi.fn();
        Object.defineProperty(pane, 'innerHTML', { configurable: true, get() { return html.get.call(this); }, set(v) { set(v); html.set.call(this, v); } });
        p.setReplayWx(() => ({ atMs: AT + 20000, metar: REC_1935, loading: false }));   // 20 s later, same minute
        p.replayMomentChanged();
        expect(set).not.toHaveBeenCalled();
        expect(wxPane().firstElementChild).toBe(first);
    });

    it('the same record a minute later updates the moment and the age', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        p.setReplayWx(() => ({ atMs: AT + 60000, metar: REC_1935, loading: false }));
        p.replayMomentChanged();
        expect(wxPane().querySelector('.wx-recorded-hdr').textContent).toBe('RECORDED · METAR in effect at 19:43Z');
        expect(wxPane().querySelector('.wx-age').textContent).toBe('(8m ago)');
    });

    it('does nothing for a panel opened live (hook set, no replay on the map)', async () => {
        const p = newPopup();
        p.setReplayWx(() => null);
        await p.show(KLKR);
        await settle();
        const first = wxPane().firstElementChild;
        p.replayMomentChanged();
        expect(wxPane().firstElementChild).toBe(first);
        expect(wxPane().textContent).toContain('KLKR 191453Z');
        expect(panelOpen()).toBe(true);
    });

    it('a hook gone null drops the recorded METAR from the pane', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        p.setReplayWx(null);
        p.replayMomentChanged();
        expect(wxPane().textContent).not.toContain('KLKR 181935Z');
        expect(wxPane().querySelector('.wx-recorded-hdr')).toBeNull();
        // ... once: later calls with the hook still null leave the DOM alone.
        const first = wxPane().firstElementChild;
        p.replayMomentChanged();
        expect(wxPane().firstElementChild).toBe(first);
    });
});

describe('replayEnded', () => {
    it('closes a panel opened during the replay', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        expect(panelOpen()).toBe(true);
        p.setReplayWx(null);
        p.replayEnded();
        expect(panelOpen()).toBe(false);
    });

    it('leaves a panel opened live open', async () => {
        const p = newPopup();
        await p.show(KLKR);
        await settle();
        p.replayEnded();
        expect(panelOpen()).toBe(true);
    });

    it('leaves open a live panel opened after a recorded one', async () => {
        const p = newPopup();
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        await p.show(KLKR);
        p.setReplayWx(null);
        await p.show(KLKR);
        await settle();
        p.replayEnded();
        expect(panelOpen()).toBe(true);
        expect(wxPane().textContent).toContain('KLKR 191453Z');
    });
});

describe('a replay starting while the airport panel is live', () => {
    it('closes a panel open live and removes its live listeners', async () => {
        const p = newPopup();
        await p.show(KLKR);
        await settle();
        expect(panelOpen()).toBe(true);
        const onMetar = fisb.addEventListener.mock.calls.find((c) => c[0] === 'fisb:metar')[1];
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        expect(panelOpen()).toBe(false);
        expect(fisb.removeEventListener).toHaveBeenCalledWith('fisb:metar', onMetar);
        expect(vectorLayers._onInternetMetar).toBeNull();
    });

    it('a live show() still waiting on the cache opens nothing after the replay starts', async () => {
        let release;
        const p = newPopup();
        p._nasr.getWeather = () => new Promise((res) => { release = res; });
        const live = p.show(KLKR);
        p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }));
        release(nasrWx.KLKR);
        await live;
        await settle();
        expect(panelOpen()).toBe(false);
        expect(document.querySelector('.apt-tabs')).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
        expect(fisb.addEventListener).not.toHaveBeenCalled();
        expect(vectorLayers._onInternetMetar).toBeNull();
    });

    it('with nothing open: no error, nothing opened', () => {
        const p = newPopup();
        expect(() => p.setReplayWx(() => ({ atMs: AT, metar: REC_1935, loading: false }))).not.toThrow();
        expect(panelOpen()).toBe(false);
        expect(document.querySelector('.apt-tabs')).toBeNull();
    });

    it('setReplayWx(null) leaves a live panel open', async () => {
        const p = newPopup();
        await p.show(KLKR);
        await settle();
        p.setReplayWx(null);
        expect(panelOpen()).toBe(true);
        expect(wxPane().textContent).toContain('KLKR 191453Z');
    });
});
