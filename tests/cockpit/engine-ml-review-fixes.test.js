/**
 * Review fixes to the 2026-12-08 ML alert change (docs/superpowers/specs/2026-12-08-ml-alert-usable-design.md):
 *  1. The Pi feed falls back to HTTP polling every 2 s (engine-client.js), so at most 15 seconds
 *     of 30 carry a score: "20 of 30 seconds" could never alert. The rule is now: anomalous
 *     seconds are at least 2/3 of the scored seconds in the last 30 s, at least 10 of them, and
 *     the oldest is at least 19 s old (anomalous for 20 s). At a steady 1 Hz that is exactly
 *     20 of 30.
 *  2. With Oil Pressure excluded, Scenario 6's low-oil-pressure leg confirms with the score that
 *     still includes oil pressure (scoreAll), so the exclusion doesn't weaken it.
 *  3. The route-sheet engine card follows the persistent alert, not each sample.
 *  4. The "mostly X" banner is shown after (not before) a value-change advisory of the same
 *     sample, so it isn't overwritten; an excluded sensor gets no value-change advisory.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const EngineMLBridge = new Function(readFileSync('web/cockpit/engine-ml.js', 'utf8') + '\nreturn EngineMLBridge;')();
globalThis.FuelEngine = globalThis.FuelEngine || new Function(readFileSync('web/shared/fuel-engine.js', 'utf8') + '\nreturn FuelEngine;')();
const RouteTable = new Function(readFileSync('web/cockpit/route-table.js', 'utf8') + '\nreturn RouteTable;')();

const scored = (anomaly, extra = {}) => ({
    windowReady: true, phase: 'cruise', mlState: 'ok', score: anomaly ? 0.09 : 0.03, anomaly, ...extra,
});
const T0 = new Date('2026-12-07T21:15:00.000Z').getTime();
let b;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    globalThis.DiagLog = { log: vi.fn() };
    b = new EngineMLBridge();
});
afterEach(() => {
    vi.useRealTimers();
    delete globalThis.Settings;
});

/** Feed `pattern` (true = anomalous) one sample every `stepMs`; returns _alertActive after each. */
function feed(pattern, stepMs) {
    return pattern.map((a) => { vi.advanceTimersByTime(stepMs); return b._noteScore(scored(a)).active; });
}

describe('alert rule works on a 2 s (HTTP polling) feed', () => {
    it('every sample anomalous at 0.5 Hz: alert once anomalous for 20 s (11th sample), not before', () => {
        const act = feed(Array(15).fill(true), 2000);
        // samples at 2, 4, ... s: the 10th (20 s) is 18 s after the first; the 11th (22 s) is 20 s after
        expect(act.indexOf(true)).toBe(10);
    });

    it('0.5 Hz, 10 of 15 scored seconds anomalous (2/3): alert', () => {
        const act = feed([true, true, false, true, true, false, true, true, false, true, true, false, true, true, false], 2000);
        expect(act.at(-1)).toBe(true);
    });

    it('0.5 Hz, 8 of 15 anomalous: no alert', () => {
        const act = feed([true, false, true, false, true, false, true, false, true, false, true, false, true, false, true], 2000);
        expect(act.some(Boolean)).toBe(false);
    });

    it('fewer than 10 anomalous seconds never alert, even with nothing else scored', () => {
        feed(Array(9).fill(true), 1000);
        for (let i = 0; i < 20; i++) { vi.advanceTimersByTime(1000); b._noteScore({ windowReady: true, phase: 'cruise', mlState: 'busy' }); }
        expect(b._alertActive).toBe(false);
    });

    it('steady 1 Hz is still exactly 20 of the last 30', () => {
        expect(feed(Array(20).fill(true), 1000).indexOf(true)).toBe(19);
        feed(Array(10).fill(false), 1000);               // window 1..30 holds 20
        expect(b._alertActive).toBe(true);
        feed([false], 1000);                             // 2..31 holds 19 of 30
        expect(b._alertActive).toBe(false);
    });
});

describe('Scenario 6 with Oil Pressure excluded', () => {
    let trigger;
    beforeEach(() => {
        trigger = vi.fn();
        window.emergencyGlide = { trigger };
        globalThis.EmergencyGlide = function () {};
        b._hasLaunched = true;
        b._altHistory = [5000];
    });
    afterEach(() => { delete window.emergencyGlide; delete globalThis.EmergencyGlide; });
    const LOW_OIL = { RPM: 2400, MP: 24, Oil_Press: 15 };

    it('low oil pressure: the score with oil pressure in it (scoreAll) confirms', () => {
        b._checkEmergencyTrigger(LOW_OIL, null, scored(false, { score: 0.03, scoreAll: 0.2, threshold: 0.0745, excluded: ['Oil Pressure'] }));
        expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('low oil pressure, scoreAll under the threshold too: no trigger', () => {
        b._checkEmergencyTrigger(LOW_OIL, null, scored(false, { score: 0.03, scoreAll: 0.05, threshold: 0.0745, excluded: ['Oil Pressure'] }));
        expect(trigger).not.toHaveBeenCalled();
    });

    it('nothing excluded: unchanged, needs result.anomaly', () => {
        b._checkEmergencyTrigger(LOW_OIL, null, scored(false, { threshold: 0.0745 }));
        expect(trigger).not.toHaveBeenCalled();
        b._checkEmergencyTrigger(LOW_OIL, null, scored(true, { threshold: 0.0745 }));
        expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('a MAP drop is confirmed by the score as sent (oil pressure out), not by scoreAll', () => {
        const prev = { RPM: 2400, MP: 24 };
        b._checkEmergencyTrigger({ RPM: 2400, MP: 17, Oil_Press: 70 }, null,
            scored(false, { score: 0.03, scoreAll: 0.2, threshold: 0.0745, excluded: ['Oil Pressure'] }), prev);
        expect(trigger).not.toHaveBeenCalled();
    });
});

describe('route-sheet engine card follows the persistent alert', () => {
    function card(engineML) {
        const el = document.createElement('div');
        const self = {
            _engineML: engineML,
            _engineCardEl: el,
            _engineCardPhaseEl: document.createElement('span'),
            _engineCardScoreEl: document.createElement('span'),
        };
        return { self, update: (r) => RouteTable.prototype._updateEngineStatusCard.call(self, r) };
    }

    it('an anomalous sample without an active alert: ok, not red', () => {
        const { self, update } = card({ _alertActive: false, _alertFeature: null });
        update(scored(true));
        expect(self._engineCardEl.className).toBe('engine-status-card engine-status-card--ok');
        expect(self._engineCardPhaseEl.textContent).toBe('CRUISE');
    });

    it('an active alert, even on a normal sample: red, named after its feature', () => {
        const { self, update } = card({ _alertActive: true, _alertFeature: 'Oil Pressure' });
        update(scored(false));
        expect(self._engineCardEl.className).toBe('engine-status-card engine-status-card--alert');
        expect(self._engineCardPhaseEl.textContent).toBe('⚠ OIL PRESSURE');
    });

    it('a simulated anomaly still shows at once', () => {
        const { self, update } = card({ _alertActive: false, _alertFeature: null });
        update(scored(true, { _simulated: true }));
        expect(self._engineCardEl.className).toBe('engine-status-card engine-status-card--alert');
    });
});

describe('banner order and excluded value-change advisories', () => {
    it('the "mostly X" banner comes after the value-change advisory of the same sample', () => {
        const dispatched = [];
        b._dispatchAdvisory = (a) => dispatched.push(a.type);
        vi.spyOn(b, '_analyzeMLAnomaly').mockReturnValue({ type: 'ml_cht2_rising', message: 'x', severity: 'monitor' });
        const fe = [{ name: 'Oil Pressure', error: 0.4 }, { name: 'CHT 2', error: 0.2 }];
        for (let i = 0; i < 20; i++) { vi.advanceTimersByTime(1000); b._afterScore(scored(true, { featureErrors: fe }), {}); }
        expect(dispatched.slice(0, 2)).toEqual(['ml_cht2_rising', 'ml_pattern_Oil Pressure']);
    });

    it('an excluded Oil Pressure gets no value-change advisory', () => {
        b._baseline = { cht1: 370, cht2: 367, cht3: 369, cht4: 372, oil_press: 70, rpm: 2400 };
        const d = { CHT1: 371, CHT2: 368, CHT3: 369, CHT4: 372, Oil_Press: 86, RPM: 2400 };
        expect(b._analyzeMLAnomaly(scored(true), d)?.type).toMatch(/oil/);   // 23 % off: it is the top one
        expect(b._analyzeMLAnomaly(scored(true, { excluded: ['Oil Pressure'] }), d)).toBeNull();
    });
});
