/**
 * Logbook Currency tab — Flight Review expiry, 14 CFR 61.56(c): a review counts "since the beginning of
 * the 24th calendar month before the month in which that pilot acts as pilot in command", so a review in
 * month M is good through the LAST DAY of month M+24. The tab used setMonth(+24) on the review's day
 * (a review on 2025-01-15 showed 2027-01-15, and EXPIRED from 01-16), shifted by a day in zones ahead of
 * UTC (local midnight through toISOString), overflowed from 02-29 (2024-02-29 -> 2026-03-01), and compared
 * the date as UTC midnight, so the last day itself already read EXPIRED.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
globalThis.IfrCurrency = new Function(read('web/shared/ifr-currency.js') + '\nreturn IfrCurrency;')();
const Logbook = new Function(read('web/cockpit/logbook.js') + '\nreturn Logbook;')();
globalThis.Settings = { workerBase: 'http://localhost:9090', apiHeaders: {} };
globalThis.fetch = vi.fn(async () => { throw new Error('offline'); });

const ORIGINAL_TZ = process.env.TZ;
async function flightReview(entries, today, { at = '12:00:00', tz = 'America/New_York' } = {}) {
    process.env.TZ = tz;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${today}T${at}`)); // local time in `tz`
    const lb = Object.create(Logbook.prototype);
    lb._body = { innerHTML: '' };
    lb.getEntries = async () => [...entries].sort((a, b) => (a.date < b.date ? 1 : -1));
    await lb._renderCurrency();
    const text = lb._body.innerHTML.replace(/<[^>]+>/g, '|').replace(/\s+/g, ' ').replace(/(\| ?)+/g, '|');
    return text.slice(text.indexOf('Flight Review'));
}
const bfr = (date) => ({ date, flight_review: 'TRUE' });

afterEach(() => {
    vi.useRealTimers();
    if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ;
});

describe('Logbook currency tab — Flight Review expiry', () => {
    it('is the last day of the 24th calendar month after the review month', async () => {
        const s = await flightReview([bfr('2025-01-15')], '2026-12-17');
        expect(s).toContain('Last BFR|2025-01-15 |CURRENT');
        expect(s).toContain('BFR Expires|2027-01-31');
    });
    it('is still current later in the expiry month, and on the last day itself', async () => {
        expect(await flightReview([bfr('2025-01-15')], '2027-01-20')).toContain('|CURRENT');
        expect(await flightReview([bfr('2025-01-15')], '2027-01-31', { at: '23:30:00' })).toContain('|CURRENT');
    });
    it('is expired from the first day of the next month', async () => {
        const s = await flightReview([bfr('2025-01-15')], '2027-02-01', { at: '00:30:00' });
        expect(s).toContain('Last BFR|2025-01-15 |EXPIRED');
        expect(s).toContain('BFR Expires|2027-01-31');
    });
    it('a review on the 1st and on the last day of a month give the same expiry', async () => {
        expect(await flightReview([bfr('2025-03-01')], '2026-12-17')).toContain('BFR Expires|2027-03-31');
        expect(await flightReview([bfr('2025-03-31')], '2026-12-17')).toContain('BFR Expires|2027-03-31');
    });
    it('a Feb 29 review does not roll into March; leap-year February ends on the 29th', async () => {
        expect(await flightReview([bfr('2024-02-29')], '2026-12-17')).toContain('BFR Expires|2026-02-28');
        expect(await flightReview([bfr('2026-02-10')], '2026-12-17')).toContain('BFR Expires|2028-02-29');
    });
    it('does not depend on the tablet time zone', async () => {
        for (const tz of ['Pacific/Auckland', 'Europe/Paris', 'America/Los_Angeles', 'UTC']) {
            expect(await flightReview([bfr('2025-01-15')], '2026-12-17', { tz })).toContain('BFR Expires|2027-01-31');
        }
    });
    it('uses the newest review', async () => {
        const s = await flightReview([bfr('2023-05-04'), bfr('2025-01-15')], '2026-12-17');
        expect(s).toContain('Last BFR|2025-01-15');
    });
    it('a flight_review of FALSE, 0 or no is not a review (ForeFlight imports carry FALSE)', async () => {
        for (const v of ['FALSE', 'false', '0', ' no ', false, 'N/A', 'none', '-']) {
            const s = await flightReview([bfr('2025-01-15'), { date: '2026-05-01', flight_review: v }], '2026-12-17');
            expect(s).toContain('Last BFR|2025-01-15 |CURRENT');
            expect(s).toContain('BFR Expires|2027-01-31');
        }
        const none = await flightReview([{ date: '2026-05-01', flight_review: 'FALSE' }], '2026-12-17');
        expect(none).toContain('Last BFR|None');
    });
    it('free-text and boolean review flags count', async () => {
        expect(await flightReview([{ date: '2025-01-15', flight_review: 'BFR w/ CFI' }], '2026-12-17')).toContain('BFR Expires|2027-01-31');
        expect(await flightReview([{ date: '2025-01-15', flight_review: true }], '2026-12-17')).toContain('BFR Expires|2027-01-31');
    });
    it('a flagged row without a readable date does not hide an older review', async () => {
        for (const date of ['', null, undefined, 'garbage']) {
            const s = await flightReview([bfr('2025-01-15'), { date, flight_review: 'TRUE', created_at: '2026-06-01T10:00:00Z' }], '2026-12-17');
            expect(s).toContain('Last BFR|2025-01-15 |CURRENT');
            expect(s).toContain('BFR Expires|2027-01-31');
        }
    });
    it('a review recorded on the tablet in the evening counts on its local date', async () => {
        // 2025-01-31 19:00 in New York is stored as 2025-02-01 / 00:00Z: the review month is January.
        const s = await flightReview([{ date: '2025-02-01', time_out: '00:00Z', csvFilename: '20250201_0000Z.csv', flight_review: 'TRUE' }], '2026-12-17');
        expect(s).toContain('Last BFR|2025-01-31');
        expect(s).toContain('BFR Expires|2027-01-31');
    });
    it('no review: None, and no expiry row', async () => {
        const s = await flightReview([{ date: '2026-12-01' }], '2026-12-17');
        expect(s).toContain('Last BFR|None');
        expect(s).not.toContain('BFR Expires');
    });
});
