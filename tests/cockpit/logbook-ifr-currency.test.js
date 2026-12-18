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
const row = (n, holds = 0) => {
    const r = { holds };
    for (let i = 1; i <= n; i++) r[`approach_${i}`] = 'ILS 19';
    return r;
};

afterEach(() => vi.useRealTimers());

describe('Logbook currency tab — IFR section', () => {
    it('counts a flight recorded this evening, dated in UTC (tomorrow locally)', async () => {
        // 2026-12-17 20:30 in New York = 2026-12-18 01:30Z; createEntry stamps the entry 2026-12-18.
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-18T01:30:00Z'));
        expect(IfrCurrency.localToday()).toBe('2026-12-17'); // guards the zone this case depends on
        const lb = Object.create(Logbook.prototype);
        lb._body = { innerHTML: '' };
        lb.getEntries = async () => [{ date: '2026-12-18', ...row(6, 1) }];
        await lb._renderCurrency();
        const text = lb._body.innerHTML.replace(/<[^>]+>/g, '|').replace(/\s+/g, ' ').replace(/(\| ?)+/g, '|');
        expect(text).toContain('6 of 6 |CURRENT');
        expect(text).toContain('IFR Current Through|2027-06-30');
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
    it('lapsed in October: GRACE PERIOD, lapsed after 2026-10-31, IPC required by 2027-04-30', async () => {
        const s = await ifrSection([{ date: '2026-04-10', ...row(6, 1) }]);
        expect(s).toContain('GRACE PERIOD');
        expect(s).toContain('Lapsed After|2026-10-31');
        expect(s).toContain('IPC Required By|2027-04-30');
    });
    it('past the grace period: IPC REQUIRED', async () => {
        const s = await ifrSection([{ date: '2025-01-10', ...row(6, 1) }]);
        expect(s).toContain('IPC REQUIRED');
        expect(s).not.toContain('IPC Required By');
    });
    it('no IFR history at all: NOT ESTABLISHED', async () => {
        const s = await ifrSection([{ date: '2026-12-01' }]);
        expect(s).toContain('NOT ESTABLISHED');
    });
});
