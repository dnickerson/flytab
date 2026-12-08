/**
 * "Leave oil pressure out of the ML score" (MORE -> Configuration -> Engine ML), 2026-12-08.
 * Off by default, kept across restarts; the config editor saves it and logs the change.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const Settings = new Function(readFileSync('web/shared/settings.js', 'utf8') + '\nreturn Settings;')();
const ConfigEditor = new Function(readFileSync('web/cockpit/config-editor.js', 'utf8') + '\nreturn ConfigEditor;')();

describe('Settings.mlExcludeOilPressure', () => {
    beforeEach(() => localStorage.clear());

    it('off by default', () => {
        expect(Settings.mlExcludeOilPressure).toBe(false);
    });

    it('switched on stays on (saved), and off again', () => {
        Settings.mlExcludeOilPressure = true;
        expect(localStorage.getItem('flypi_ml_exclude_oil_pressure')).toBe('true');
        expect(Settings.mlExcludeOilPressure).toBe(true);
        Settings.mlExcludeOilPressure = false;
        expect(Settings.mlExcludeOilPressure).toBe(false);
    });
});

describe('ConfigEditor: Engine ML card', () => {
    beforeEach(() => {
        localStorage.clear();
        globalThis.Settings = Settings;
        globalThis.DiagLog = { log: vi.fn() };
    });

    const body = () => {
        const el = document.createElement('div');
        el.innerHTML = ConfigEditor._engineMlCard();
        return el;
    };

    it('shows the switch, unchecked by default, checked once on', () => {
        expect(body().querySelector('#ce-ml-exclude-oil-press').checked).toBe(false);
        Settings.mlExcludeOilPressure = true;
        expect(body().querySelector('#ce-ml-exclude-oil-press').checked).toBe(true);
    });

    it('saving a change stores it and logs it once; saving unchanged logs nothing', () => {
        const el = body();
        el.querySelector('#ce-ml-exclude-oil-press').checked = true;
        ConfigEditor._saveEngineMl(el);
        expect(Settings.mlExcludeOilPressure).toBe(true);
        expect(DiagLog.log).toHaveBeenCalledTimes(1);
        expect(DiagLog.log).toHaveBeenCalledWith('ml', 'Oil Pressure left out of the ML score');
        ConfigEditor._saveEngineMl(el);
        expect(DiagLog.log).toHaveBeenCalledTimes(1);
        el.querySelector('#ce-ml-exclude-oil-press').checked = false;
        ConfigEditor._saveEngineMl(el);
        expect(DiagLog.log).toHaveBeenLastCalledWith('ml', 'Oil Pressure back in the ML score');
    });

    it('no switch in the page: nothing changes', () => {
        Settings.mlExcludeOilPressure = true;
        ConfigEditor._saveEngineMl(document.createElement('div'));
        expect(Settings.mlExcludeOilPressure).toBe(true);
    });
});

describe('ConfigEditor: changing the exclusion resets the adapted thresholds', () => {
    beforeEach(() => {
        localStorage.clear();
        globalThis.Settings = Settings;
        globalThis.DiagLog = { log: vi.fn() };
    });

    it('thresholds learned on the other score definition are reset once per change', () => {
        const resetThresholds = vi.fn();
        window.engineML = { resetThresholds };
        const el = document.createElement('div');
        el.innerHTML = ConfigEditor._engineMlCard();
        el.querySelector('#ce-ml-exclude-oil-press').checked = true;
        ConfigEditor._saveEngineMl(el);
        ConfigEditor._saveEngineMl(el);                  // unchanged: no second reset
        expect(resetThresholds).toHaveBeenCalledTimes(1);
        delete window.engineML;
    });
});

describe('ConfigEditor._saveEngineMl never throws (a Stratux IP change is applied after it)', () => {
    it('a failing settings write is caught', () => {
        const el = document.createElement('div');
        el.innerHTML = ConfigEditor._engineMlCard();
        el.querySelector('#ce-ml-exclude-oil-press').checked = true;
        globalThis.Settings = { get mlExcludeOilPressure() { return false; }, set mlExcludeOilPressure(v) { throw new Error('QuotaExceededError'); } };
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(() => ConfigEditor._saveEngineMl(el)).not.toThrow();
        expect(err).toHaveBeenCalledTimes(1);
        err.mockRestore();
    });
});
