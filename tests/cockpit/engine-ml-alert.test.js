/**
 * Engine ML alert usable in flight (docs/superpowers/specs/2026-12-08-ml-alert-usable-design.md).
 *
 * 12-03 / 12-07: ML:ALERT flashed for nearly every cruise second and never said why, so
 * the pilot ignored it. Now: the alert needs 20 anomalous seconds out of the last 30,
 * names the feature with the largest reconstruction error, and a known-bad sensor
 * (Oil Pressure) can be left out of the score from MORE -> Configuration.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const EngineMLBridge = new Function(readFileSync('web/cockpit/engine-ml.js', 'utf8') + '\nreturn EngineMLBridge;')();

const COLS = ['RPM', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4', 'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4',
    'Oil Temp', 'Oil Pressure', 'Fuel Flow'];
// 12-07 cruise per-feature errors (engine_analysis feat_err.py). Oil Pressure is the largest
// (0.3885 of 0.9827 = 39.5%); CHT 2 next (0.1971).
const ERR_1207 = [0.0105, 0.0193, 0.0201, 0.0294, 0.0276, 0.0222, 0.1971, 0.0285, 0.1168, 0.0645, 0.3885, 0.0582];
const fe = (errs = ERR_1207) => COLS.map((name, i) => ({ name, error: errs[i] }));
const scored = (anomaly, extra = {}) => ({
    windowReady: true, phase: 'cruise', mlState: 'ok', score: anomaly ? 0.09 : 0.03, anomaly,
    featureErrors: fe(), ...extra,
});

let b, badge;

/** Smallest k (1-based second after the switch) where CHT 4's window sum exceeds Oil Pressure's. */
function firstK() {
    for (let k = 1; k <= 30; k++) {
        const n = Math.min(20, 30 - k);                  // Oil-Pressure-type seconds still in the window
        const op = (n + k) * 0.3885;
        const cht4 = n * 0.1168 + k * 0.9;
        if (cht4 > op) return k;
    }
    return -1;
}
const T0 = new Date('2026-12-07T21:15:00.000Z').getTime();

/** One scored sample per second: score it, then paint the badge (as _onEngineData does). */
function second(anomaly, extra) {
    vi.advanceTimersByTime(1000);
    const r = scored(anomaly, extra);
    const s = b._noteScore(r);
    b._updateDisplay(r);
    return s;
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    globalThis.DiagLog = { log: vi.fn() };
    delete globalThis.window.Capacitor;
    delete globalThis.Settings;
    b = new EngineMLBridge();
    badge = document.createElement('span');
    b._badgeEl = badge;
});

afterEach(() => {
    vi.useRealTimers();
    delete globalThis.Settings;
});

describe('ML alert persistence: 20 of the last 30 seconds', () => {
    it('one anomalous sample does not alert (it used to flash ML:ALERT)', () => {
        second(true);
        expect(b._alertActive).toBe(false);
        expect(badge.textContent).toBe('ML:cruise');
        expect(badge.style.animation).toBe('');
    });

    it('19 anomalous seconds: no alert; the 20th: alert', () => {
        for (let i = 0; i < 19; i++) second(true);
        expect(b._alertActive).toBe(false);
        const s = second(true);
        expect(s.active).toBe(true);
        expect(s.started).toBe(true);
        expect(badge.style.animation).toContain('thermal-flash');
    });

    it('20 anomalous seconds spread over the window with normal seconds between still alert', () => {
        // pattern: 2 anomalous, 1 normal, repeated 10 times = 30 s holding 20 anomalous seconds
        let s;
        for (let k = 0; k < 10; k++) { second(true); second(true); s = second(false); }
        expect(s.active).toBe(true);
    });

    it('clears once fewer than 20 of the last 30 seconds were anomalous', () => {
        for (let i = 0; i < 20; i++) second(true);      // seconds 1..20 anomalous
        for (let i = 0; i < 9; i++) second(false);      // 21..29: window 0..29 still holds 20
        expect(b._alertActive).toBe(true);
        second(false);                                  // 30: window 1..30 holds 1..20 = 20
        expect(b._alertActive).toBe(true);
        second(false);                                  // 31: window 2..31 holds 2..20 = 19
        expect(b._alertActive).toBe(false);
        expect(badge.textContent).toBe('ML:cruise');
        expect(badge.style.animation).toBe('');
    });

    it('two samples in the same second count once (2 Hz feed or repeated frames)', () => {
        // 20 anomalous samples, two per second, over 10 seconds
        for (let i = 0; i < 10; i++) {
            vi.advanceTimersByTime(500); b._noteScore(scored(true));
            vi.advanceTimersByTime(500); b._noteScore(scored(true));
        }
        expect(b._alertActive).toBe(false);
    });

    it('seconds with no score (data hole, busy, timeout) count neither way (review fix: 2/3 of scored seconds)', () => {
        for (let i = 0; i < 15; i++) second(true);
        for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(1000); b._noteScore({ windowReady: true, phase: 'cruise', mlState: 'busy' }); }
        for (let i = 0; i < 3; i++) second(false);
        // 15 anomalous of 18 scored, the oldest 27 s old: alert (15*3 >= 18*2)
        expect(b._alertActive).toBe(true);
        for (let i = 0; i < 6; i++) second(false);       // window now drops seconds 1..4: 11 anomalous of 20 scored
        expect(b._alertActive).toBe(false);
    });

    it('a window that is not full yet never alerts', () => {
        for (let i = 0; i < 25; i++) {
            vi.advanceTimersByTime(1000);
            b._noteScore({ windowReady: false, phase: 'taxi_out', mlState: 'ok', score: 0.5, anomaly: true });
        }
        expect(b._alertActive).toBe(false);
    });
});

describe('ML alert names the cause', () => {
    it('badge names the feature with the largest error: ML:OIL P on the 12-07 numbers', () => {
        for (let i = 0; i < 20; i++) second(true);
        expect(badge.textContent).toBe('ML:OIL P');
        expect(badge.style.color).toBe('var(--status-danger)');
    });

    it('with Oil Pressure excluded, the next largest is named: ML:CHT2', () => {
        for (let i = 0; i < 20; i++) second(true, { excluded: ['Oil Pressure'] });
        expect(badge.textContent).toBe('ML:CHT2');
    });

    it('no per-feature errors from the plugin: plain ML:ALERT', () => {
        for (let i = 0; i < 20; i++) second(true, { featureErrors: undefined });
        expect(badge.textContent).toBe('ML:ALERT');
    });

    it('alert message gives the feature and its share of the score', () => {
        for (let i = 0; i < 20; i++) second(true);
        // 0.3885 / 0.9827 = 39.53% -> 40%
        expect(b._alertMessage()).toBe('Engine ML: unusual pattern, mostly Oil Pressure (40% of score)');
    });

    it('with an exclusion the share is of the included features, and the message says so', () => {
        for (let i = 0; i < 20; i++) second(true, { excluded: ['Oil Pressure'] });
        // CHT 2 0.1971 of (0.9827 - 0.3885 = 0.5942) = 33.17% -> 33%
        expect(b._alertMessage()).toBe('Engine ML: unusual pattern, mostly CHT 2 (33% of score). Oil Pressure excluded.');
    });

    it('one second with a different top feature does not change the name (no flicker)', () => {
        for (let i = 0; i < 20; i++) second(true);
        const errs = [...ERR_1207];
        errs[8] = 0.9;                                   // CHT 4 the largest, for one second
        const s = second(true, { featureErrors: fe(errs) });
        // window sums: Oil Pressure 21 x 0.3885 = 8.16; CHT 4 20 x 0.1168 + 0.9 = 3.24
        expect(s.featureChanged).toBe(false);
        expect(badge.textContent).toBe('ML:OIL P');
    });

    it('a sustained change of top feature changes the name once', () => {
        for (let i = 0; i < 20; i++) second(true);       // seconds 1..20: Oil Pressure
        const errs = [...ERR_1207];
        errs[8] = 0.9;                                   // CHT 4 from second 21 on
        const changes = [];
        for (let i = 0; i < 30; i++) changes.push(second(true, { featureErrors: fe(errs) }).featureChanged);
        // At second 20+k the window holds n = min(20, 30-k) of the first kind and k of the new
        // kind. Oil Pressure is 0.3885 in both; CHT 4 is 0.1168 then 0.9. firstK() solves
        // (n+k)*0.3885 < n*0.1168 + k*0.9 by hand; k = 11 (n = 19: OP 11.66, CHT4 12.12).
        const first = changes.indexOf(true);
        expect(changes.filter(Boolean)).toHaveLength(1);
        expect(first).toBe(firstK() - 1);
        expect(badge.textContent).toBe('ML:CHT4');
    });
});

describe('advisory banner: once per alert, not every sample', () => {
    function wire() {
        const dispatched = [];
        b._dispatchAdvisory = (a) => dispatched.push(a);
        const analyze = vi.spyOn(b, '_analyzeMLAnomaly').mockReturnValue(null);
        return { dispatched, analyze };
    }

    it('dispatches the cause when an alert starts, and not again while it continues', () => {
        const { dispatched } = wire();
        for (let i = 0; i < 40; i++) b._afterScore(scored(true), {});
        // _afterScore uses Date.now(); without advancing time all 40 land in one second
        expect(dispatched).toHaveLength(0);
        for (let i = 0; i < 40; i++) { vi.advanceTimersByTime(1000); b._afterScore(scored(true), {}); }
        expect(dispatched).toHaveLength(1);
        expect(dispatched[0]).toEqual({
            type: 'ml_pattern_Oil Pressure',
            message: 'Engine ML: unusual pattern, mostly Oil Pressure (40% of score)',
            severity: 'caution',
        });
    });

    it('a sustained new top feature during the alert dispatches once more', () => {
        const { dispatched } = wire();
        for (let i = 0; i < 20; i++) { vi.advanceTimersByTime(1000); b._afterScore(scored(true), {}); }
        const errs = [...ERR_1207];
        errs[8] = 0.9;
        for (let i = 0; i < 30; i++) { vi.advanceTimersByTime(1000); b._afterScore(scored(true, { featureErrors: fe(errs) }), {}); }
        expect(dispatched.map((a) => a.type)).toEqual(['ml_pattern_Oil Pressure', 'ml_pattern_CHT 4']);
    });

    it('value-change advisories (_analyzeMLAnomaly) run only while an alert is active', () => {
        const { analyze } = wire();
        for (let i = 0; i < 19; i++) { vi.advanceTimersByTime(1000); b._afterScore(scored(true), {}); }
        expect(analyze).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        b._afterScore(scored(true), {});
        expect(analyze).toHaveBeenCalledTimes(1);
    });
});

describe('simulateAnomaly still shows the alert at once', () => {
    it('a simulated anomaly paints ML:ALERT without 20 s of history', () => {
        b._updateDisplay({ windowReady: true, phase: 'sim', mlState: 'ok', score: 1.0, anomaly: true, _simulated: true });
        expect(badge.textContent).toBe('ML:ALERT');
    });
});

describe('excluded features sent to the plugin', () => {
    it('nothing excluded by default', () => {
        expect(EngineMLBridge._excludedFeatures()).toEqual([]);
    });

    it('Settings.mlExcludeOilPressure on: Oil Pressure', () => {
        globalThis.Settings = { mlExcludeOilPressure: true };
        expect(EngineMLBridge._excludedFeatures()).toEqual(['Oil Pressure']);
    });

    it('the processSample payload carries the exclude list', async () => {
        globalThis.Settings = { mlExcludeOilPressure: true };
        const processSample = vi.fn().mockResolvedValue({ phase: 'cruise', windowReady: false });
        b._plugin = { processSample };
        b._initialized = true;
        await b._onEngineData({ RPM: 2380, data_count: 1 });
        expect(processSample).toHaveBeenCalledWith(expect.objectContaining({ exclude: ['Oil Pressure'] }));
    });
});
