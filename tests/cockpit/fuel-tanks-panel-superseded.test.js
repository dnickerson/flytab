/**
 * Fuel tanks widget — a fresh tic or fuel stop closes an open CONFIRM FUEL STATE /
 * PREFLIGHT FUEL box.
 *
 * Found 2026-12-21 on the tablet: FlyTab starts with fuel state older than 45 min
 * (every preflight), so the widget opens CONFIRM FUEL STATE. The pilot applies a tic
 * on the Fuel Entry screen; the box stayed open, refreshed to the tic's numbers, and
 * tapping CONFIRM re-ran FuelTankState.init() with the same gallons 4-69 s later. The
 * K-factor then excluded every leg as a "tracker reset" (5 of 5 legs on the tablet).
 *
 * Contracts: an init() made elsewhere while the box is open closes it, unless the
 * pilot has typed in it; the box's own SET / CONFIRM still works.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(__dirname, '../../', p), 'utf8');

globalThis.wireTap = vi.fn((el, fn) => el && el.addEventListener && el.addEventListener('pointerup', fn));
globalThis.DiagLog = vi.fn();
globalThis.Settings      = new Function(read('web/shared/settings.js') + '\nreturn Settings;')();
globalThis.FuelEngine    = new Function(read('web/shared/fuel-engine.js') + '\nreturn FuelEngine;')();
globalThis.FuelTankState = new Function(read('web/shared/fuel-tank-state.js') + '\nreturn FuelTankState;')();
globalThis.FuelState     = new Function(read('web/shared/fuel-state.js') + '\nreturn FuelState;')();
globalThis.EngineClient  = new Function(read('web/shared/engine-client.js') + '\nreturn EngineClient;')();
const FuelTanksDisplay   = new Function(read('web/cockpit/fuel-tanks.js') + '\nreturn FuelTanksDisplay;')();

let widget = null;
let client = null;
let NOW = 0;
const at = (ms) => { NOW = ms; vi.setSystemTime(NOW); };
const MIN = 60000;

function mount() {
    client = new EventTarget();
    window.engineClient = client;
    widget = new FuelTanksDisplay(document.body);
    widget.init();
}
function restartApp() {
    widget.destroy();
    FuelTankState._state = null;
    FuelTankState._loaded = false;
    mount();
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(Date.UTC(2026, 10, 10, 15, 0));
    localStorage.clear();
    Settings.fuelManualOverride = null;
    FuelTankState._state = null;
    FuelTankState._loaded = false;
    globalThis.CockpitConfig = {
        get: () => null,
        aircraft: (p) => (p === 'performance.fuel_capacity_gal' ? 36
            : p === 'performance.fuel_sender_accurate_below_gal' ? 12 : undefined),
    };
    mount();
});

afterEach(() => {
    try { widget && widget.destroy(); } catch (_) { /* */ }
    widget = null;
    delete window.engineClient;
    document.body.innerHTML = '';
    vi.useRealTimers();
});

const panelOpen = () => widget._dom.initPanel.style.display === 'flex';

describe('a fresh measurement supersedes an open fuel box', () => {
    it('CONFIRM FUEL STATE (stale state at startup) closes when a tic is applied', () => {
        FuelTankState.init(18, 18, 'L', 'tic');
        at(NOW + 2 * 24 * 60 * MIN);                          // days on the ground
        restartApp();
        expect(FuelTankState.needsConfirmation()).toBe(true);
        widget._showRecoveryModal();                          // what init() schedules at 800 ms
        expect(panelOpen()).toBe(true);
        expect(widget._dom.initTitle.textContent).toBe('CONFIRM FUEL STATE');

        at(NOW + 30000);
        FuelTankState.init(9.2, 13.7, 'R', 'tic');            // APPLY TIC on the Fuel Entry screen
        const stamp = FuelTankState.getState().initialized_at;

        expect(panelOpen()).toBe(false);
        expect(widget._initPanelMode).toBeNull();
        // Nothing left to tap that could re-stamp the tracker.
        at(NOW + 35000);
        widget._dom.initOk.dispatchEvent(new Event('pointerup'));
        expect(FuelTankState.getState().initialized_at).toBe(stamp);
    });

    it('PREFLIGHT FUEL closes too when a tic is applied', () => {
        FuelTankState.init(18, 18, 'L', 'tic');
        widget._openInitDialog();
        expect(panelOpen()).toBe(true);
        at(NOW + 10000);
        FuelTankState.init(15, 15, 'L', 'fuel_stop');
        expect(panelOpen()).toBe(false);
    });

    it('stays open (with the pilot’s numbers) once the pilot has typed in it', () => {
        FuelTankState.init(18, 18, 'L', 'tic');
        widget._openInitDialog();
        widget._dom.initL.value = '12.5';
        widget._dom.initL.dispatchEvent(new Event('input'));
        at(NOW + 10000);
        FuelTankState.init(15, 15, 'L', 'tic');
        expect(panelOpen()).toBe(true);
        expect(widget._dom.initL.value).toBe('12.5');
    });

    it('a change that is not a new init (a tank switch, a burn sample) leaves it open', () => {
        FuelTankState.init(18, 18, 'L', 'tic');
        widget._openInitDialog();
        FuelTankState.switchTank('R');
        expect(panelOpen()).toBe(true);
    });

    it('the box’s own SET still applies and closes it', () => {
        FuelTankState.init(18, 18, 'L', 'tic');
        widget._openInitDialog();
        widget._dom.initL.value = '10'; widget._dom.initL.dispatchEvent(new Event('input'));
        widget._dom.initR.value = '11'; widget._dom.initR.dispatchEvent(new Event('input'));
        at(NOW + 10000);
        widget._dom.initOk.dispatchEvent(new Event('pointerup'));
        const s = FuelTankState.getState();
        expect(s.left_gal + s.right_gal).toBe(21);
        expect(panelOpen()).toBe(false);
    });
});
