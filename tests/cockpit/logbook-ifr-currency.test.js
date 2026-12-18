/**
 * The Logbook Currency tab's IFR section. FlyTab used 30.44-day windows, ignored the hold date when
 * working out the expiry, never showed an IPC's currency, never reached its grace period and counted a
 * ForeFlight "0;..." approach as one. These cases replay what it showed for the same logbooks
 * (today = 2026-12-17) against the calendar-month rules in web/shared/ifr-currency.js.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';

// The UTC-date case below needs a zone that is behind UTC; the other cases are zone-free.
process.env.TZ = 'America/New_York';

const read = (p) => readFileSync(p, 'utf8');
globalThis.IfrCurrency = new Function(read('web/shared/ifr-currency.js') + '\nreturn IfrCurrency;')();
const Logbook = new Function(read('web/cockpit/logbook.js') + '\nreturn Logbook;')();
globalThis.Settings = { workerBase: 'http://localhost:9090', apiHeaders: {} };
globalThis.fetch = vi.fn(async () => { throw new Error('offline'); });

async function ifrSection(entries, today = '2026-12-17') {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${today}T12:00:00`)); // local noon: the same day in any zone
    const lb = Object.create(Logbook.prototype);
    lb._body = { innerHTML: '' };
    lb.getEntries = async () => [...entries].sort((a, b) => (a.date < b.date ? 1 : -1));
    await lb._renderCurrency();
    const text = lb._body.innerHTML.replace(/<[^>]+>/g, '|').replace(/\s+/g, ' ').replace(/(\| ?)+/g, '|');
    return text.slice(text.indexOf('IFR Currency'), text.indexOf('Flight Review'));
}
async function ifrSectionAt(instant, entries) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));
    const lb = Object.create(Logbook.prototype);
    lb._body = { innerHTML: '' };
    lb.getEntries = async () => [...entries].sort((a, b) => (a.date < b.date ? 1 : -1));
    await lb._renderCurrency();
    const text = lb._body.innerHTML.replace(/<[^>]+>/g, '|').replace(/\s+/g, ' ').replace(/(\| ?)+/g, '|');
    return text.slice(text.indexOf('IFR Currency'), text.indexOf('Flight Review'));
}
const row = (n, holds = 0) => {
    const r = { holds };
    for (let i = 1; i <= n; i++) r[`approach_${i}`] = 'ILS 19';
    return r;
};

afterEach(() => vi.useRealTimers());

describe('index.html', () => {
    it('loads shared/ifr-currency.js before cockpit/logbook.js (the Logbook uses IfrCurrency)', () => {
        const html = read('web/index.html');
        const lib = html.indexOf('./shared/ifr-currency.js');
        expect(lib).toBeGreaterThan(-1);
        expect(lib).toBeLessThan(html.indexOf('./cockpit/logbook.js'));
    });
});

describe('Logbook currency tab — IFR section', () => {
    it('counts a flight recorded this evening (stored with tomorrow\'s UTC date) on today\'s local date', async () => {
        // 2026-12-17 20:30 in New York = 2026-12-18 01:30Z; createEntry stores 2026-12-18 / 01:30Z.
        const s = await ifrSectionAt('2026-12-18T01:30:00Z', [{ date: '2026-12-18', time_out: '01:30Z', csvFilename: '20261218_0130Z.csv', ...row(6, 1) }]);
        expect(s).toContain('6 of 6 |CURRENT');
        expect(s).toContain('IFR Current Through|2027-06-30');
    });
    it('month end: an evening flight on Jan 31 (stored as Feb 1 UTC) counts in January, not February', async () => {
        process.env.TZ = 'America/Chicago';
        try {
            const flight = [{ date: '2025-02-01', time_out: '01:00Z', csvFilename: '20250201_0100Z.csv', ...row(6, 1) }]; // 19:00 CST Jan 31
            const atFlight = await ifrSectionAt('2025-02-01T01:30:00Z', flight);
            expect(atFlight).toContain('IFR Current Through|2025-07-31');
            // On Aug 31 the pilot is in the grace period, not current.
            const aug31 = await ifrSectionAt('2025-08-31T17:00:00Z', flight);
            expect(aug31).toContain('NOT CURRENT');
            expect(aug31).toContain('GRACE PERIOD');
            expect(aug31).not.toContain('IFR Current Through');
        } finally { process.env.TZ = 'America/New_York'; }
    });
    it('month end, the other way: tasks on the last evening of grace regain currency', async () => {
        process.env.TZ = 'America/Chicago';
        try {
            // Current through 2025-01-31 (tasks in July 2024), grace through 2025-07-31; the regaining flight
            // is 19:00 CDT on 2025-07-31, stored as 2025-08-01 / 00:00Z.
            const rows = [{ date: '2024-07-10', ...row(6, 1) }, { date: '2025-08-01', time_out: '00:00Z', csvFilename: '20250801_0000Z.csv', ...row(6, 1) }];
            const s = await ifrSectionAt('2025-08-01T01:00:00Z', rows);
            expect(s).toContain('IFR Current Through|2026-01-31');
            expect(s).not.toContain('IPC REQUIRED');
        } finally { process.env.TZ = 'America/New_York'; }
    });
    it('counts the whole calendar month, not 182.6 days: 6 approaches + hold on 06-05 are current through 12-31', async () => {
        const s = await ifrSection([{ date: '2026-06-05', ...row(6, 1) }]);
        expect(s).toContain('6 of 6 |CURRENT');
        expect(s).toContain('1 of 1 |CURRENT');
        expect(s).toContain('IFR Current Through|2026-12-31 (14d)');
    });
    it('the hold sets the date when it is older than the 6th approach', async () => {
        const s = await ifrSection([{ date: '2026-10-10', ...row(6) }, { date: '2026-07-10', holds: 1 }]);
        expect(s).toContain('2027-01-31');
        expect(s).not.toContain('2027-04-30');
    });
    it('an IPC shows as current with its date (it used to show EXPIRED)', async () => {
        const s = await ifrSection([{ date: '2026-07-15', ipc: 'TRUE' }]);
        expect(s).toContain('IFR Current Through|2027-01-31');
        expect(s).toContain('Last IPC|2026-07-15');
        expect(s).not.toContain('EXPIRED|');
        expect(s).toContain('0 of 6 |CURRENT'); // the IPC stands in for approaches and holds
    });
    it('an IPC earlier in the six-month window still counts (06-10 -> through 12-31)', async () => {
        const s = await ifrSection([{ date: '2026-06-10', ipc: 'TRUE' }]);
        expect(s).toContain('IFR Current Through|2026-12-31 (14d)');
    });
    it('an ipc field of FALSE is not an IPC', async () => {
        const s = await ifrSection([{ date: '2026-12-01', ipc: 'FALSE' }]);
        expect(s).not.toContain('Last IPC');
        expect(s).toContain('NOT ESTABLISHED');
    });
    it('explicit zero-count approaches are zero', async () => {
        const z = '0;ILS;;;';
        const s = await ifrSection([{ date: '2026-12-01', holds: 1, approach_1: z, approach_2: z, approach_3: z, approach_4: z, approach_5: z, approach_6: z }]);
        expect(s).toContain('0 of 6 |EXPIRED');
        expect(s).toContain('NOT ESTABLISHED');
    });
    it('lapsed in October: NOT CURRENT (grace period), lapsed after 2026-10-31, regain without IPC by 2027-04-30', async () => {
        const s = await ifrSection([{ date: '2026-04-10', ...row(6, 1) }]);
        expect(s).toContain('IFR Status|NOT CURRENT|GRACE PERIOD');
        expect(s).toContain('Lapsed After|2026-10-31');
        expect(s).toContain('Regain Without IPC By|2027-04-30');
    });
    it('past the grace period: IPC REQUIRED', async () => {
        const s = await ifrSection([{ date: '2025-01-10', ...row(6, 1) }]);
        expect(s).toContain('IPC REQUIRED');
        expect(s).not.toContain('Regain Without IPC By');
    });
    it('a recorded date the pilot corrected to local is not shifted a day earlier (would wrongly regain)', async () => {
        process.env.TZ = 'America/Chicago';
        try {
            // Grace ends 2025-07-31. Flight Aug 1, 7 pm CDT, recorded as 2025-08-02 / 00:00Z; the pilot
            // edited the date to 2025-08-01. That is after grace: IPC REQUIRED, not current.
            const rows = [{ date: '2024-07-10', ...row(6, 1) },
                          { date: '2025-08-01', time_out: '00:00Z', csvFilename: '20250802_0000Z.csv', ...row(6, 1) }];
            const s = await ifrSectionAt('2025-08-02T15:00:00Z', rows);
            expect(s).toContain('IPC REQUIRED');
            expect(s).not.toContain('IFR Current Through');
            // Same flight typed manually with a local date and a Zulu time.
            const manual = await ifrSectionAt('2025-08-02T15:00:00Z', [rows[0], { date: '2025-08-01', time_out: '0000Z', source: 'manual', ...row(6, 1) }]);
            expect(manual).toContain('IPC REQUIRED');
        } finally { process.env.TZ = 'America/New_York'; }
    });
    it('tasks flown after the grace period ran out do not read CURRENT (61.57(d): IPC first)', async () => {
        const s = await ifrSection([{ date: '2024-01-10', ...row(6, 1) }, { date: '2026-11-10', ...row(6, 1) }], '2026-11-15');
        expect(s).toContain('IPC REQUIRED');
        expect(s).toContain('6 of 6 |NEEDS IPC');
        expect(s).toContain('1 of 1 |NEEDS IPC');
        expect(s).not.toContain('|CURRENT');
    });
    it('an ipc of N/A is not an IPC', async () => {
        const s = await ifrSection([{ date: '2026-07-15', ipc: 'N/A' }]);
        expect(s).not.toContain('Last IPC');
        expect(s).toContain('NOT ESTABLISHED');
    });
    it('no IFR history at all: NOT ESTABLISHED', async () => {
        const s = await ifrSection([{ date: '2026-12-01' }]);
        expect(s).toContain('NOT ESTABLISHED');
    });
});
