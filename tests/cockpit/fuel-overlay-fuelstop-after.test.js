/**
 * Fuel overlay — recording a fuel stop AFTER THE FACT, and without tic marks.
 *
 * Found on the tablet 2026-12-20: a stop at KLKR dated 12-18 14:00 (12.9 gal) was
 * entered two days later. RECORD FUEL STOP demanded a tic reading, the pilot entered
 * the reading from after that fuelling (11/11 = 36.0 gal), and _recordFuelStop()
 * re-initialised FuelTankState from it: tracked fuel jumped from the 22.9 gal just
 * measured to 36.0 gal, and the last measurement was overwritten with a reading
 * stamped "now".
 *
 * Contracts:
 *  1. Tic marks are optional. Without a reading entered on this visit, RECORD FUEL
 *     STOP saves the stop and leaves tracked fuel, its initialized_at (the in-flight
 *     Continue gate) and the last measurement untouched.
 *  2. A stop dated more than 30 min before the form was filled in is a PAST stop:
 *     the tic reading on screen is never used, even if the pilot entered one.
 *  3. A past stop is attached to the first tic measurement taken at or after its
 *     date/time and within 2 h (fuel_stop_gal on that history entry), so the history
 *     shows FUEL STOP +x and the K-factor can count the leg. No such entry, or one
 *     already marked as a stop: the stop is saved on its own.
 *  4. Re-entering the same stop (airport, date, time, gallons) does not duplicate it;
 *     an unattached one is attached, an attached one is refused.
 *  5. The K-factor's legacy-stop rule places a stop at its own date/time, and skips
 *     a stop attached to a history entry.
 *  6. At the pump (stop dated now) with a reading entered this visit: unchanged —
 *     tracked fuel is reset from the tic.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(__dirname, '../../', p), 'utf8');

globalThis.Settings      = new Function(read('web/shared/settings.js') + '\nreturn Settings;')();
globalThis.FuelEngine    = new Function(read('web/shared/fuel-engine.js') + '\nreturn FuelEngine;')();
globalThis.FuelTankState = new Function(read('web/shared/fuel-tank-state.js') + '\nreturn FuelTankState;')();
globalThis.FuelState     = new Function(read('web/shared/fuel-state.js') + '\nreturn FuelState;')();
globalThis.EngineClient  = new Function(read('web/shared/engine-client.js') + '\nreturn EngineClient;')();
const FuelOverlay        = new Function(read('web/cockpit/fuel-overlay.js') + '\nreturn FuelOverlay;')();

const AC = JSON.parse(read('web/aircraft-config.json'));
const MAX_TIC = AC.tic_polynomial.max_tic;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

let overlay = null;
let realFetch = null;

beforeEach(() => {
    localStorage.clear();
    FuelTankState._state = null;
    FuelTankState._loaded = false;
    delete window.enginePanel;
    globalThis.CockpitConfig = {
        get: () => null,
        aircraft: (p) => {
            if (p === 'tic_polynomial') return AC.tic_polynomial;
            if (p === 'performance.fuel_capacity_gal') return AC.performance.fuel_capacity_gal;
            return undefined;
        },
    };
    window.engineClient = { ip: '192.168.1.50' };
    realFetch = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new Error('offline'));
    globalThis.wireTap = (el, fn) => { if (el) el.addEventListener('click', fn); };
    overlay = new FuelOverlay(document.body);
});

afterEach(() => {
    overlay?._el?.remove();
    overlay = null;
    globalThis.fetch = realFetch;
    delete window.engineClient;
});

/* ---------------------------------------------------------------- helpers */

const pad = (n) => String(n).padStart(2, '0');
/** Local date and time strings, as the <input type=date/time> fields hold them. */
function localFields(ms) {
    const d = new Date(ms);
    return {
        date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    };
}
/** The minute a local date/time field pair names, in ms. */
const minuteOf = (ms) => { const d = new Date(ms); d.setSeconds(0, 0); return d.getTime(); };

function open() { overlay.show(); overlay._shownAt = 0; return overlay._dom; }
function drag(el, tic) { el.value = String(tic); el.dispatchEvent(new window.Event('input')); }
const tap = (id) => overlay._el.querySelector('#' + id)
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const status = () => overlay._dom.addStatus.textContent;
const rejected = () => overlay._dom.addStatus.className.includes('fo-add-status-error');
const stops = () => JSON.parse(localStorage.getItem('flytab_fuel_stops') || '[]');
const history = () => JSON.parse(localStorage.getItem('flypi_fuel_history') || '[]');
function tank() {
    const s = FuelTankState.getState();
    return s && { total: +(s.left_gal + s.right_gal).toFixed(1), stampedAt: s.initialized_at };
}

/** A history entry as APPLY TIC writes it, measured at `ms`. */
function histEntry(ms, l, r, extra = {}) {
    const m = FuelEngine.createMeasurement(l, r, overlay._coefficients);
    return { ...m, id: `fm-${ms}`, measured_at: new Date(ms).toISOString(), ts: ms,
        tracked_gal: null, tracked_since: null, tracked_stale: false,
        dropped_applied_since_init_gal: 0, flow_burn_since_init_gal: null,
        gap_burn_since_init_gal: null, tank_init_at: new Date(ms).toISOString(), ...extra };
}

/** Today's state: tanks measured at `tic` a few minutes ago (APPLY TIC). */
function currentlyMeasured(l, r) {
    const m = FuelEngine.createMeasurement(l, r, overlay._coefficients);
    FuelState.saveMeasurement(m);
    FuelTankState.init(m.left_gal, m.right_gal, 'L', 'tic');
    return { tank: tank(), measurement: Settings.fuelMeasurement };
}

/** Fill in FUEL ADDED and tap RECORD FUEL STOP. `whenMs` null = leave the date/time
 *  show() filled in (a stop recorded at the pump). */
function recordStop({ gallons = 12.9, airport = 'KLKR', whenMs = null, price = '' } = {}) {
    const d = overlay._dom;
    d.addGal.value = String(gallons);
    d.addAirport.value = airport;
    d.addPrice.value = String(price);
    if (whenMs != null) {
        const f = localFields(whenMs);
        d.addDate.value = f.date;
        d.addTime.value = f.time;
    }
    tap('fo-add-record');
}

/* ------------------------------------------------------------------ tests */

describe('tic marks are optional', () => {
    it('at the pump with no reading entered: saves the stop, leaves tracked fuel alone', () => {
        const before = currentlyMeasured(5.5, 6);
        open();
        recordStop({ gallons: 15 });

        expect(rejected()).toBe(false);
        expect(status()).toMatch(/Recorded: \+15\.0 gal at KLKR/);
        expect(status()).toMatch(/Tracked fuel not changed/i);
        expect(stops()).toHaveLength(1);
        expect(stops()[0]).toMatchObject({ airport: 'KLKR', gallons: 15 });
        // The Continue gate compares initialized_at: it must not move.
        expect(tank()).toEqual(before.tank);
        expect(Settings.fuelMeasurement).toEqual(before.measurement);
        expect(history()).toHaveLength(0);
    });

    it('a reading touched but left at 0/0 is not used (no 4.5 gal intercept written)', () => {
        const before = currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        drag(d.leftSlider, 0);
        drag(d.rightSlider, 0);
        recordStop({ gallons: 10 });

        expect(rejected()).toBe(false);
        expect(stops()).toHaveLength(1);
        expect(tank()).toEqual(before.tank);
    });

    it('at the pump WITH a reading entered this visit: unchanged, tracked fuel reset from it', () => {
        currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        drag(d.leftSlider, 6);
        drag(d.rightSlider, 6);
        recordStop({ gallons: 12 });

        expect(rejected()).toBe(false);
        expect(tank().total).toBe(26);
        const h = history();
        expect(h).toHaveLength(1);
        expect(h[0].fuel_stop_gal).toBe(12);
        expect(stops()[0].measurement_id).toBe(h[0].id);
    });
});

describe('a stop recorded after the fact', () => {
    it('the 12-20 KLKR case: never touches tracked fuel, even with a tic entered', () => {
        const now = Date.now();
        const stopMs = now - 2 * 24 * HOUR;
        const ticAfterFuel = minuteOf(stopMs) + 62 * 1000;           // 1 min 2 s later
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(stopMs - 27 * HOUR, 5.5, 6),
            histEntry(ticAfterFuel, MAX_TIC, MAX_TIC),
            histEntry(now - 5 * MIN, 3.5, 6.5),
        ]));
        const before = currentlyMeasured(3.5, 6.5);                    // 22.9 gal on board

        const d = open();
        drag(d.leftSlider, MAX_TIC);                                  // what was entered on 12-20
        drag(d.rightSlider, MAX_TIC);
        recordStop({ gallons: 12.9, whenMs: stopMs });

        expect(rejected()).toBe(false);
        expect(tank()).toEqual(before.tank);                          // still 22.9, same stamp
        expect(Settings.fuelMeasurement).toEqual(before.measurement);
        expect(status()).toMatch(/Tracked fuel not changed/i);

        const h = history();
        expect(h).toHaveLength(3);                                    // nothing appended
        expect(h[1].fuel_stop_gal).toBe(12.9);                       // attached to the post-fuel tic
        expect(h[0].fuel_stop_gal).toBeUndefined();
        expect(h[2].fuel_stop_gal).toBeUndefined();
        const s = stops();
        expect(s).toHaveLength(1);
        expect(s[0]).toMatchObject({ airport: 'KLKR', gallons: 12.9, measurement_id: h[1].id });
        expect(new Date(s[0].stop_at).getTime()).toBe(minuteOf(stopMs));
    });

    it('also needs no tic at all', () => {
        const stopMs = Date.now() - 3 * HOUR;
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(minuteOf(stopMs) + 10 * MIN, 9, 9)]));
        const before = currentlyMeasured(4, 4);
        open();
        recordStop({ gallons: 8, whenMs: stopMs });

        expect(rejected()).toBe(false);
        expect(tank()).toEqual(before.tank);
        expect(history()[0].fuel_stop_gal).toBe(8);
    });

    it('a tic within the same minute as the stop time counts as after it', () => {
        const stopMs = minuteOf(Date.now() - 5 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + 40 * 1000, 9, 9)]));
        open();
        recordStop({ gallons: 8, whenMs: stopMs + 50 * 1000 });     // field shows the same HH:MM
        expect(history()[0].fuel_stop_gal).toBe(8);
    });

    it('not attached to a tic before the stop time (a pre-fuel dip) or more than 2 h after', () => {
        const stopMs = minuteOf(Date.now() - 10 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(stopMs - 5 * MIN, 3, 3),
            histEntry(stopMs + 2 * HOUR + MIN, 9, 9),
        ]));
        open();
        recordStop({ gallons: 12, whenMs: stopMs });

        expect(rejected()).toBe(false);
        expect(status()).toMatch(/No tic reading within 2 h after it/);
        expect(history().every(e => e.fuel_stop_gal === undefined)).toBe(true);
        expect(stops()).toHaveLength(1);
        expect(stops()[0].measurement_id).toBeNull();
    });

    it('attaches to the FIRST tic after the stop, never skips past one that is already a stop', () => {
        const stopMs = minuteOf(Date.now() - 10 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(stopMs + 30 * MIN, 9, 9),
            histEntry(stopMs + 10 * MIN, 8, 8, { fuel_stop_gal: 5 }),   // out of order on purpose
        ]));
        open();
        recordStop({ gallons: 12, whenMs: stopMs });

        const h = history();
        expect(h[1].fuel_stop_gal).toBe(5);                           // untouched
        expect(h[0].fuel_stop_gal).toBeUndefined();                  // not skipped to
        expect(stops()[0].measurement_id).toBeNull();
    });

    it('a stop dated less than 30 min before the form was filled is a stop at the pump', () => {
        currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        drag(d.leftSlider, 6);
        drag(d.rightSlider, 6);
        recordStop({ gallons: 12, whenMs: Date.now() - 20 * MIN });
        expect(tank().total).toBe(26);
    });

    it('a form left open a long time still records a stop at the pump (filled-in time, not now)', () => {
        currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        overlay._addFilledAt -= 2 * HOUR;                              // opened 2 h ago, date/time untouched
        const f = localFields(overlay._addFilledAt);
        d.addDate.value = f.date;
        d.addTime.value = f.time;
        drag(d.leftSlider, 6);
        drag(d.rightSlider, 6);
        recordStop({ gallons: 12 });
        expect(tank().total).toBe(26);
    });
});

describe('re-entering the same stop', () => {
    it('attaches an existing unattached record instead of adding a second (the 12-20 record)', () => {
        const stopMs = minuteOf(Date.now() - 2 * 24 * HOUR);
        const f = localFields(stopMs);
        localStorage.setItem('flytab_fuel_stops', JSON.stringify([{
            airport: 'KLKR', date: f.date, time: f.time, gallons: 12.9,
            price_per_gallon: null, saved_at: new Date(Date.now() - HOUR).toISOString() }]));
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + 62 * 1000, MAX_TIC, MAX_TIC)]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });

        expect(rejected()).toBe(false);
        const s = stops();
        expect(s).toHaveLength(1);
        expect(s[0].measurement_id).toBe(history()[0].id);
        expect(history()[0].fuel_stop_gal).toBe(12.9);
    });

    it('refuses a stop that is already attached — the gallons are never counted twice', () => {
        const stopMs = minuteOf(Date.now() - 2 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + MIN, MAX_TIC, MAX_TIC)]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });

        expect(rejected()).toBe(true);
        expect(status()).toMatch(/already recorded/i);
        expect(stops()).toHaveLength(1);
        expect(history()[0].fuel_stop_gal).toBe(12.9);
    });

    it('a double tap at the pump without tics records one stop', () => {
        const before = currentlyMeasured(5, 5);
        open();
        recordStop({ gallons: 15 });
        recordStop({ gallons: 15 });
        expect(stops()).toHaveLength(1);
        expect(tank()).toEqual(before.tank);
    });

    it('at the pump: stop saved without tics, then the tic entered and RECORD again → tank set, one record', () => {
        currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        recordStop({ gallons: 12 });
        drag(d.leftSlider, 6);
        drag(d.rightSlider, 6);
        recordStop({ gallons: 12 });

        expect(rejected()).toBe(false);
        expect(tank().total).toBe(26);
        expect(stops()).toHaveLength(1);
        expect(stops()[0].measurement_id).toBe(history()[0].id);
        expect(history()[0].fuel_stop_gal).toBe(12);
    });

    it('at the pump: a second RECORD with a fresh tic for an already-attached stop is refused', () => {
        currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        drag(d.leftSlider, 6);
        drag(d.rightSlider, 6);
        recordStop({ gallons: 12 });
        const after = tank();
        drag(d.leftSlider, 7);
        drag(d.rightSlider, 7);
        recordStop({ gallons: 12 });

        expect(rejected()).toBe(true);
        expect(tank()).toEqual(after);
        expect(history().filter(e => e.fuel_stop_gal != null)).toHaveLength(1);
    });
});

describe('K-factor with a stop recorded after the fact', () => {
    /** Entries chained the way the K-factor wants them: next.tracked_since === prev.tank_init_at. */
    function chained(rows) {
        const out = [];
        for (const [ms, l, r, flow] of rows) {
            const prev = out[out.length - 1];
            const cur = FuelEngine.createMeasurement(l, r, overlay._coefficients);
            // 'auto': the fuel-flow burn equals the tic drop exactly (ratio 1.0).
            const burn = flow === 'auto' ? prev.total_gal - cur.total_gal : flow;
            out.push(histEntry(ms, l, r, prev ? {
                tracked_gal: 0, tracked_since: prev.tank_init_at, flow_burn_since_init_gal: burn,
                gap_burn_since_init_gal: 0 } : {}));
        }
        return out;
    }

    it('counts the leg into the stop once it is attached', () => {
        const t0 = minuteOf(Date.now() - 3 * 24 * HOUR);
        const rows = chained([[t0, 5.5, 6, null], [t0 + 27 * HOUR + MIN, MAX_TIC, MAX_TIC, 1.9]]);
        localStorage.setItem('flypi_fuel_history', JSON.stringify(rows));
        expect(overlay._computeKFactor().pairs).toBe(0);              // tic rose, no stop: unusable

        open();
        recordStop({ gallons: 12.9, whenMs: t0 + 27 * HOUR });
        const kf = overlay._computeKFactor();
        expect(kf.pairs).toBe(1);
        const actual = rows[0].total_gal - (rows[1].total_gal - 12.9);
        expect(kf.actual).toBeCloseTo(actual, 6);
    });

    it('an unattached past stop excludes the leg it falls in, not a later one', () => {
        const t0 = minuteOf(Date.now() - 3 * 24 * HOUR);
        const rows = chained([[t0, 9, 9, null], [t0 + 24 * HOUR, 7, 7, 'auto'], [t0 + 48 * HOUR, 5, 5, 'auto']]);
        localStorage.setItem('flypi_fuel_history', JSON.stringify(rows));
        const legsBefore = overlay._computeKFactor().pairs;
        expect(legsBefore).toBe(2);

        // Stop between the 1st and 2nd entries, but the 2nd is more than 2 h after it.
        open();
        recordStop({ gallons: 6, whenMs: t0 + 12 * HOUR });
        expect(stops()[0].measurement_id).toBeNull();
        const kf = overlay._computeKFactor();
        expect(kf.excluded.older).toBe(1);
        // Saved now (after every entry), its saved_at alone would have excluded nothing.
        expect(kf.pairs).toBe(legsBefore - 1);
    });
});

describe('structural', () => {
    it('only the at-the-pump path re-initialises FuelTankState', () => {
        const src = read('web/cockpit/fuel-overlay.js');
        const body = src.slice(src.indexOf('    _recordFuelStop() {'), src.indexOf('    _droppedBurnMaxGal() {'));
        expect(body.match(/FuelTankState\.init\(/g) || []).toHaveLength(1);
        expect(body).toMatch(/useTics/);
    });
});

/* ---- 2026-12-21: every fuel stop is its own MEASUREMENT HISTORY row; ✕ confirms ---- */

const rowsText = () => [...overlay._dom.histBody.querySelectorAll('tr')]
    .map(tr => tr.textContent.replace(/\s+/g, ' ').trim());
const stopRows = () => [...overlay._dom.histBody.querySelectorAll('tr.fo-hist-row-stop')];
const tapEl = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

describe('MEASUREMENT HISTORY: each fuel stop has its own row', () => {
    it('a past stop with no tic after it gets a row at its own date/time (the 12-21 case)', () => {
        const stopMs = minuteOf(Date.now() - 3 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(stopMs - 26 * HOUR, 5.5, 6),
            histEntry(stopMs + 50 * HOUR, 3.5, 6.5),
        ]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });

        const rows = stopRows();
        expect(rows).toHaveLength(1);
        expect(rows[0].querySelector('.fo-hist-stop').textContent).toBe('FUEL STOP +12.9 gal');
        expect(rows[0].textContent).toMatch(/KLKR/);
        expect(rows[0].textContent).toMatch(overlay._fmtDate(new Date(stopMs)));
        const tds = [...rows[0].querySelectorAll('td')].slice(1, 3).map(td => td.textContent);
        expect(tds).toEqual(['--', '--']);
        // Sorted by time, newest first: tic (after) · stop · tic (before).
        const all = rowsText();
        expect(all).toHaveLength(3);
        expect(all[1]).toMatch(/FUEL STOP \+12\.9/);
    });

    it('an attached stop is its own row and the tic row carries no second tag', () => {
        const stopMs = minuteOf(Date.now() - 2 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + MIN, MAX_TIC, MAX_TIC)]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });

        expect(history()[0].fuel_stop_gal).toBe(12.9);               // still attached for the K-factor
        const all = [...overlay._dom.histBody.querySelectorAll('tr')];
        expect(all).toHaveLength(2);
        expect(all[0].classList.contains('fo-hist-row-stop')).toBe(false);   // tic 2:01p, newest
        expect(all[0].querySelector('.fo-hist-stop')).toBeNull();
        expect(all[1].classList.contains('fo-hist-row-stop')).toBe(true);    // stop 2:00p
    });

    it('a stop at the pump without tics shows a row too (it used to show nowhere)', () => {
        open();
        recordStop({ gallons: 15, airport: 'KMYL' });
        expect(stopRows()).toHaveLength(1);
        expect(stopRows()[0].textContent).toMatch(/KMYL/);
    });

    it('an old entry tagged fuel_stop_gal with no stop record keeps its tag', () => {
        const t = Date.now() - 5 * 24 * HOUR;
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(t, 9, 9, { fuel_stop_gal: 19.9 })]));
        open();
        const [row] = overlay._dom.histBody.querySelectorAll('tr');
        expect(row.querySelector('.fo-hist-stop').textContent).toBe('FUEL STOP +19.9 gal');
    });

    it('a stop row has edit and delete buttons', () => {
        open();
        recordStop({ gallons: 15 });
        expect(stopRows()[0].querySelector('.fo-hist-edit')).not.toBeNull();
        expect(stopRows()[0].querySelector('.fo-hist-del')).not.toBeNull();
    });
});

describe('✕ asks before deleting', () => {
    function armAndConfirm(btn) {
        tapEl(btn);
        overlay._delArmedAt -= 1000;                                  // past the double-tap guard
        tapEl(btn);
    }

    it('first tap arms (DELETE?), nothing is deleted; it disarms on its own', () => {
        vi.useFakeTimers();
        try {
            localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(Date.now() - HOUR, 9, 9)]));
            open();
            const btn = overlay._dom.histBody.querySelector('.fo-hist-del');
            tapEl(btn);
            expect(btn.textContent).toBe('DELETE?');
            expect(btn.classList.contains('fo-hist-del-armed')).toBe(true);
            expect(history()).toHaveLength(1);
            vi.advanceTimersByTime(FuelOverlay.DELETE_CONFIRM_MS + 10);
            expect(btn.textContent).toBe('✕');
            expect(btn.classList.contains('fo-hist-del-armed')).toBe(false);
            tapEl(btn);                                               // re-arms, does not delete
            expect(history()).toHaveLength(1);
        } finally { vi.useRealTimers(); }
    });

    it('a second tap within the window deletes the tic row', () => {
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(Date.now() - 2 * HOUR, 9, 9), histEntry(Date.now() - HOUR, 8, 8)]));
        open();
        armAndConfirm(overlay._dom.histBody.querySelector('.fo-hist-del'));   // newest row
        expect(history()).toHaveLength(1);
        expect(history()[0].left_tic).toBe(9);
    });

    it('a double tap (second tap < 400 ms after arming) does not delete', () => {
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(Date.now() - HOUR, 9, 9)]));
        open();
        const btn = overlay._dom.histBody.querySelector('.fo-hist-del');
        tapEl(btn);
        tapEl(btn);
        expect(history()).toHaveLength(1);
        expect(btn.textContent).toBe('DELETE?');
    });

    it('deleting a stop row removes only the stop, and its gallons from the tic it was attached to', () => {
        const stopMs = minuteOf(Date.now() - 2 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + MIN, MAX_TIC, MAX_TIC)]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });
        armAndConfirm(stopRows()[0].querySelector('.fo-hist-del'));

        expect(stops()).toHaveLength(0);
        expect(history()).toHaveLength(1);                            // the tic reading stays
        expect(history()[0].fuel_stop_gal).toBeUndefined();
        expect(stopRows()).toHaveLength(0);
    });

    it('deleting a tic row leaves its stop as its own row', () => {
        const stopMs = minuteOf(Date.now() - 2 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + MIN, MAX_TIC, MAX_TIC)]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });
        const ticRow = [...overlay._dom.histBody.querySelectorAll('tr')].find(tr => !tr.classList.contains('fo-hist-row-stop'));
        armAndConfirm(ticRow.querySelector('.fo-hist-del'));

        expect(history()).toHaveLength(0);
        expect(stops()).toHaveLength(1);
        expect(stopRows()).toHaveLength(1);
    });
});

/* ---- 2026-12-21: a fuel stop is editable in full (airport, date, time, gallons, price) ---- */

describe('editing a fuel stop row', () => {
    /** Open the stop row's editor; returns its inputs. */
    function editStop(row = stopRows()[0]) {
        tapEl(row.querySelector('.fo-hist-edit'));
        const q = (c) => row.querySelector(c);
        return { row, apt: q('.fo-stop-edit-apt'), date: q('.fo-stop-edit-date'), time: q('.fo-stop-edit-time'),
            gal: q('.fo-stop-edit-gal'), price: q('.fo-stop-edit-price'), err: q('.fo-stop-edit-err'),
            save: () => tapEl(q('.fo-hist-save')), cancel: () => tapEl(q('.fo-hist-cancel')) };
    }

    it('opens prefilled with every field', () => {
        const stopMs = minuteOf(Date.now() - 3 * 24 * HOUR);
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs, price: 5.85 });
        const e = editStop();
        const f = localFields(stopMs);
        expect([e.apt.value, e.date.value, e.time.value, e.gal.value, e.price.value])
            .toEqual(['KLKR', f.date, f.time, '12.9', '5.85']);
    });

    it('saves a new date and time: record, stop_at and the row move; tracked fuel untouched', () => {
        const before = currentlyMeasured(3.5, 6.5);
        const stopMs = minuteOf(Date.now() - 3 * 24 * HOUR);
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });
        const newMs = stopMs - 24 * HOUR + 30 * MIN;
        const f = localFields(newMs);
        const e = editStop();
        e.date.value = f.date; e.time.value = f.time;
        e.save();

        const s = stops();
        expect(s).toHaveLength(1);
        expect(s[0]).toMatchObject({ airport: 'KLKR', date: f.date, time: f.time, gallons: 12.9 });
        expect(new Date(s[0].stop_at).getTime()).toBe(newMs);
        expect(stopRows()[0].textContent).toMatch(overlay._fmtDate(new Date(newMs)));
        expect(tank()).toEqual(before.tank);
        expect(Settings.fuelMeasurement).toEqual(before.measurement);
    });

    it('saves airport, gallons and price', () => {
        open();
        recordStop({ gallons: 12.9, whenMs: Date.now() - 5 * HOUR });
        const e = editStop();
        e.apt.value = ' kafp '; e.gal.value = '13.4'; e.price.value = '6.10';
        e.save();
        expect(stops()[0]).toMatchObject({ airport: 'KAFP', gallons: 13.4, price_per_gallon: 6.1 });
        expect(stopRows()[0].querySelector('.fo-hist-stop').textContent).toBe('FUEL STOP +13.4 gal');
    });

    it('an empty price clears it', () => {
        open();
        recordStop({ gallons: 12.9, whenMs: Date.now() - 5 * HOUR, price: 5 });
        const e = editStop();
        e.price.value = '';
        e.save();
        expect(stops()[0].price_per_gallon).toBeNull();
    });

    it('new gallons follow onto the tic reading it is attached to', () => {
        const stopMs = minuteOf(Date.now() - 2 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + MIN, MAX_TIC, MAX_TIC)]));
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });
        const e = editStop();
        e.gal.value = '14';
        e.save();
        expect(history()[0].fuel_stop_gal).toBe(14);
        expect(stops()[0].measurement_id).toBe(history()[0].id);
    });

    it('a new time re-attaches: to the tic after the new time, and off the old one', () => {
        const stopMs = minuteOf(Date.now() - 4 * 24 * HOUR);
        const later = stopMs + 24 * HOUR;
        localStorage.setItem('flypi_fuel_history', JSON.stringify([
            histEntry(stopMs + 10 * MIN, 9, 9), histEntry(later + 10 * MIN, 8, 8)]));
        open();
        recordStop({ gallons: 12, whenMs: stopMs });
        expect(history()[0].fuel_stop_gal).toBe(12);

        const f = localFields(later);
        const e = editStop();
        e.date.value = f.date; e.time.value = f.time;
        e.save();
        expect(history()[0].fuel_stop_gal).toBeUndefined();
        expect(history()[1].fuel_stop_gal).toBe(12);
        expect(stops()[0].measurement_id).toBe(history()[1].id);
    });

    it('a time with no tic within 2 h after it leaves the stop unattached', () => {
        const stopMs = minuteOf(Date.now() - 4 * 24 * HOUR);
        localStorage.setItem('flypi_fuel_history', JSON.stringify([histEntry(stopMs + 10 * MIN, 9, 9)]));
        open();
        recordStop({ gallons: 12, whenMs: stopMs });
        const f = localFields(stopMs + 20 * MIN);                    // now after the tic
        const e = editStop();
        e.time.value = f.time; e.date.value = f.date;
        e.save();
        expect(history()[0].fuel_stop_gal).toBeUndefined();
        expect(stops()[0].measurement_id).toBeNull();
    });

    it('a stop recorded at the pump with a tic stays on that reading when only gallons change', () => {
        currentlyMeasured(MAX_TIC, MAX_TIC);
        const d = open();
        drag(d.leftSlider, 6); drag(d.rightSlider, 6);
        recordStop({ gallons: 12 });
        const afterRecord = tank();
        const e = editStop();
        e.gal.value = '12.5';
        e.save();
        expect(history()).toHaveLength(1);
        expect(history()[0].fuel_stop_gal).toBe(12.5);
        expect(stops()[0].measurement_id).toBe(history()[0].id);
        expect(tank()).toEqual(afterRecord);                          // an edit never resets tracked fuel
    });

    it('refuses bad input and saves nothing', () => {
        const stopMs = minuteOf(Date.now() - 3 * 24 * HOUR);
        open();
        recordStop({ gallons: 12.9, whenMs: stopMs });
        const saved = JSON.stringify(stops());
        for (const [field, val, re] of [
            ['gal', '0', /gallons/i], ['gal', '', /gallons/i], ['gal', '150', /gallons/i],
            ['date', '', /date and time/i], ['time', '', /date and time/i],
            ['price', '-2', /price/i],
        ]) {
            open();
            const e = editStop();
            e[field].value = val;
            e.save();
            expect(e.err.textContent).toMatch(re);
            expect(JSON.stringify(stops())).toBe(saved);
        }
    });

    it('refuses a date/time in the future', () => {
        open();
        recordStop({ gallons: 12.9, whenMs: Date.now() - 5 * HOUR });
        const f = localFields(Date.now() + 2 * 24 * HOUR);
        const e = editStop();
        e.date.value = f.date; e.time.value = f.time;
        e.save();
        expect(e.err.textContent).toMatch(/future/i);
    });

    it('refuses an edit that makes it the same as another recorded stop', () => {
        const a = minuteOf(Date.now() - 3 * 24 * HOUR), b = a - 24 * HOUR;
        open();
        recordStop({ gallons: 12.9, whenMs: a });
        open();
        recordStop({ gallons: 12.9, whenMs: b });
        const fa = localFields(a);
        const row = stopRows().find(r => r.textContent.includes(overlay._fmtDate(new Date(b))));
        const e = editStop(row);
        e.date.value = fa.date; e.time.value = fa.time;
        e.save();
        expect(e.err.textContent).toMatch(/already recorded/i);
        expect(stops()).toHaveLength(2);
    });

    it('cancel changes nothing', () => {
        open();
        recordStop({ gallons: 12.9, whenMs: Date.now() - 5 * HOUR });
        const saved = JSON.stringify(stops());
        const e = editStop();
        e.gal.value = '20';
        e.cancel();
        expect(JSON.stringify(stops())).toBe(saved);
        expect(stopRows()[0].querySelector('.fo-hist-stop').textContent).toBe('FUEL STOP +12.9 gal');
    });

    it('an airport with markup is kept as text', () => {
        open();
        recordStop({ gallons: 12.9, whenMs: Date.now() - 5 * HOUR });
        const e = editStop();
        e.apt.value = '<b>x';
        e.save();
        expect(stopRows()[0].querySelector('b')).toBeNull();
        expect(stopRows()[0].querySelector('.fo-hist-stop-apt').textContent).toBe('<B>X');
    });
});
