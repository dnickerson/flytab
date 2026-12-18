/**
 * Flight Data page wiring: script order in index.html, the MORE item, the
 * logbook's PLOT ENGINE DATA button (edit form only, valid csvFilename only),
 * and the app version.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

global.DiagLog = { log: vi.fn() };
global.CockpitConfig = { aircraft: () => 'N194JT' };
global.wireTap = (el, fn) => el.addEventListener('click', fn);
// index.html loads shared/ifr-currency.js before cockpit/logbook.js; the entry form uses it for its date.
global.IfrCurrency = new Function(readFileSync('web/shared/ifr-currency.js', 'utf8') + '\nreturn IfrCurrency;')();
const src = readFileSync('web/cockpit/logbook.js', 'utf8');
const Logbook = new Function(src + '\nreturn Logbook;')();

function formFor(entry) {
    const lb = Object.create(Logbook.prototype);
    lb._el = document.createElement('div');
    lb._defaultConditions = 'VFR';
    lb._showForm(entry);
    return lb._el.querySelector('#logbookForm');
}
const plotBtn = (form) => [...form.querySelectorAll('.lb-form-actions button')].find(b => b.textContent === 'PLOT ENGINE DATA');

describe('index.html script order', () => {
    it('loads flight-plots-data.js before flight-plots.js, after chart.min.js', () => {
        const html = readFileSync('web/index.html', 'utf8');
        const chart = html.indexOf('./lib/chart.min.js');
        const data = html.indexOf('./cockpit/flight-plots-data.js');
        const page = html.indexOf('./cockpit/flight-plots.js');
        expect(chart).toBeGreaterThan(-1);
        expect(data).toBeGreaterThan(chart);
        expect(page).toBeGreaterThan(data);
    });
    it('loads flight-plots-list.js after the normal/maintenance scripts and before flight-plots.js', () => {
        const html = readFileSync('web/index.html', 'utf8');
        const at = (f) => html.indexOf('./cockpit/' + f);
        expect(at('flight-plots-list.js')).toBeGreaterThan(at('flight-maintenance.js'));
        expect(at('flight-plots-list.js')).toBeGreaterThan(at('flight-normal-store.js'));
        expect(at('flight-plots-list.js')).toBeLessThan(at('flight-plots.js'));
        expect(html.indexOf('./shared/engine-limits.js')).toBeLessThan(at('flight-plots.js'));
    });
    it('loads flight-plots-overview.js after flight-plots-data.js and before flight-plots.js', () => {
        const html = readFileSync('web/index.html', 'utf8');
        const at = (f) => html.indexOf('./cockpit/' + f);
        expect(at('flight-plots-overview.js')).toBeGreaterThan(at('flight-plots-data.js'));
        expect(at('flight-plots-overview.js')).toBeLessThan(at('flight-plots.js'));
    });
});

describe('MORE menu and app', () => {
    it('has a Flight Data item that calls flightPlots.show()', () => {
        const tb = readFileSync('web/cockpit/tab-bar.js', 'utf8');
        expect(tb).toContain("label: 'Flight Data'");
        expect(tb).toContain('c.flightPlots?.show');
        expect(tb).toContain('c.flightPlots.show()');
    });
    it('app creates FlightPlots and exposes it as this.flightPlots', () => {
        const app = readFileSync('web/app.js', 'utf8');
        expect(app).toContain('this.flightPlots = null;');
        expect(app).toContain("if (typeof FlightPlots !== 'undefined') {");
        expect(app).toContain('this.flightPlots = new FlightPlots();');
    });
    it('app hands flightPlots to the TabBar, after creating it (MORE reads c.flightPlots)', () => {
        const app = readFileSync('web/app.js', 'utf8');
        const start = app.indexOf('new TabBar({');
        expect(start).toBeGreaterThan(-1);
        const block = app.slice(start, app.indexOf('});', start));
        expect(block).toMatch(/\bflightPlots: this\.flightPlots,/);
        expect(app.indexOf('this.flightPlots = new FlightPlots();')).toBeLessThan(start);
    });
    it('version is at least v13.45 (the release with the lanes: legend keys, vs normal, smoothing, shading)', () => {
        const m = /FLYTAB_VERSION = 'v(\d+)\.(\d+)'/.exec(readFileSync('web/app.js', 'utf8'));
        expect(m).not.toBeNull();
        expect(Number(m[1]) * 100 + Number(m[2])).toBeGreaterThanOrEqual(1345);   // build.sh's versionCode
    });
});

describe('tab bar closes Flight Data', () => {
    it('_selectTab hides Flight Data with the other full-screen pages', () => {
        const TabBar = new Function(readFileSync('web/cockpit/tab-bar.js', 'utf8') + '\nreturn TabBar;')();
        const hide = vi.fn();
        const tb = Object.create(TabBar.prototype);
        tb._comps = { flightPlots: { hide } };
        tb._tabBar = document.createElement('div');
        tb._closeMoreDrawer = vi.fn();
        tb._selectTab('map', null);
        expect(hide).toHaveBeenCalledTimes(1);
    });
    it('the overlay watcher already covers the Flight Data page (it has class logbook-page)', () => {
        const TabBar = new Function(readFileSync('web/cockpit/tab-bar.js', 'utf8') + '\nreturn TabBar;')();
        expect(TabBar.FS_OVERLAY_SELECTORS.split(',')).toContain('.logbook-page');
        const page = readFileSync('web/cockpit/flight-plots.js', 'utf8');
        expect(page).toContain("'logbook-page fp-page'");
    });
});

describe('logbook PLOT ENGINE DATA button', () => {
    it('shows for an edited entry with a valid csvFilename and opens that file', () => {
        const open = vi.fn();
        window.app = { flightPlots: { open } };
        const form = formFor({ id: 1, csvFilename: '20261207_KLKR-KLKR.csv' });
        const btn = plotBtn(form);
        expect(btn).toBeTruthy();
        btn.click();
        expect(open).toHaveBeenCalledWith('20261207_KLKR-KLKR.csv');
    });
    it.each(['../x.csv', 'a/b.csv', '', undefined, 'x.csv"><img>'])('is absent for csvFilename %j', (name) => {
        expect(plotBtn(formFor({ id: 1, csvFilename: name }))).toBeUndefined();
    });
    it('is absent on a new-entry form', () => {
        expect(plotBtn(formFor(null))).toBeUndefined();
    });
    it('does not throw when the app has no flightPlots', () => {
        window.app = {};
        const btn = plotBtn(formFor({ id: 1, csvFilename: 'a.csv' }));
        expect(() => btn.click()).not.toThrow();
    });
});
