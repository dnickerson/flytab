/**
 * IFR currency, 14 CFR 61.57(c)/(d). Port of flywhere's lib/logbook/currency.ts (flywhere #171);
 * the cases mirror its tests, on synthetic logbooks (no real flight data in this public repo).
 * The port was also checked against the flywhere module on 20,000 random logbooks.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const IfrCurrency = new Function(readFileSync('web/shared/ifr-currency.js', 'utf8') + '\nreturn IfrCurrency;')();
const { compute, countApproaches, endOfCalendarMonthsAfter, lastOfMonth, monthIndex, isFlagSet, daysBetween, localFlightDate } = IfrCurrency;

const e = (date, approaches = [], holds = 0, ipc = '') => {
    const row = { date, holds, ipc };
    approaches.forEach((a, i) => { row[`approach_${i + 1}`] = a; });
    return row;
};
const SIX = ['A', 'B', 'C', 'D', 'E', 'F'];

// Newest first, like Logbook.getEntries.
const SYN = [
    e('2026-09-20', ['RNAV 06'], 1),
    e('2026-08-05', ['RNAV 24']),
    e('2026-07-14', ['RNAV 06', 'RNAV 06']),
    e('2026-06-02', ['ILS 19'], 1),
    e('2026-05-18', ['RNAV 24', 'RNAV 24'], 1),
    e('2026-04-09', ['GPS 24']),
];

describe('calendar helpers', () => {
    it('month index, month ends, leap years', () => {
        expect(monthIndex('2026-12-03')).toBe(2026 * 12 + 11);
        expect(monthIndex('garbage')).toBeNull();
        expect(monthIndex('2026-13-01')).toBeNull();
        expect(lastOfMonth(monthIndex('2026-02-10'))).toBe('2026-02-28');
        expect(lastOfMonth(monthIndex('2028-02-10'))).toBe('2028-02-29');
        expect(endOfCalendarMonthsAfter('2026-05-29', 6)).toBe('2026-11-30');
        expect(endOfCalendarMonthsAfter('2026-08-31', 6)).toBe('2027-02-28');
        expect(endOfCalendarMonthsAfter('nope', 6)).toBeNull();
    });
    it('daysBetween is whole calendar days, zone-free', () => {
        expect(daysBetween('2026-12-17', '2026-12-31')).toBe(14);
        expect(daysBetween('2026-12-31', '2026-12-31')).toBe(0);
        expect(daysBetween('2026-12-31', '2026-12-30')).toBe(-1);
        expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
        expect(daysBetween('x', '2026-12-31')).toBeNull();
    });
});

describe('approach counting', () => {
    it('ForeFlight counts, bare names, explicit zero, blanks', () => {
        expect(countApproaches(e('2026-01-01', ['3;RNAV (GPS) RWY 24;24;KXYZ;;']))).toBe(3);
        expect(countApproaches(e('2026-01-01', ['0;RNAV (GPS) RWY 24;24;KXYZ;;']))).toBe(0);
        expect(countApproaches(e('2026-01-01', ['RNAV GPS 06', 'RNAV 06']))).toBe(2);
        expect(countApproaches(e('2026-01-01', ['', '  ', null]))).toBe(0);
        expect(countApproaches(e('2026-01-01', ['ILS;KXYZ;']))).toBe(1);
        // A bare name that starts with a digit is one approach, not that many.
        expect(countApproaches(e('2026-01-01', ['2 ILS 19']))).toBe(1);
        // A count that is not a whole number is read as one approach.
        expect(countApproaches(e('2026-01-01', ['2.5;RNAV;24;KXYZ;;', '-1;RNAV;24;KXYZ;;']))).toBe(2);
    });
    it('flag parsing: TRUE, x and notes are set; blanks, FALSE/0/no and placeholders are not', () => {
        for (const v of ['TRUE', 'x', 'X', true, 'BFR w/ CFI', 'yes', '1']) expect(isFlagSet(v)).toBe(true);
        for (const v of ['', null, undefined, 'FALSE', 'f', ' no ', 'n', '0', false,
                         'N/A', 'n/a', 'NA', 'none', 'None', 'null', 'nil', '-', '--', 'off', '  ']) expect(isFlagSet(v)).toBe(false);
    });
});

describe('localFlightDate (the pilot\'s local date of a row)', () => {
    const withTz = (tz, fn) => {
        const saved = process.env.TZ;
        process.env.TZ = tz;
        try { return fn(); } finally { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; }
    };
    // A row as createEntry writes it: UTC date, Zulu out time, and the recording's file name (UTC date).
    const rec = (date, time_out, extra = {}) => ({ date, time_out, csvFilename: `${date.replace(/-/g, '')}_${time_out.replace(/[:Zz]/g, '')}Z.csv`, ...extra });
    it('a recorded row (UTC date + Zulu out time, as recorded) gets the local date of that instant', () => {
        withTz('America/Chicago', () => {
            expect(localFlightDate(rec('2025-02-01', '01:00Z'))).toBe('2025-01-31'); // 7 pm CST Jan 31
            expect(localFlightDate(rec('2025-02-01', '0100z'))).toBe('2025-01-31');
            expect(localFlightDate(rec('2025-02-01', '18:00Z'))).toBe('2025-02-01');
            expect(localFlightDate(rec('2025-01-01', '03:00Z'))).toBe('2024-12-31'); // year boundary
            // A recording renamed to YYYYMMDD_DEP-DEST.csv keeps the UTC date in its name.
            expect(localFlightDate({ date: '2025-02-01', time_out: '01:00Z', csvFilename: '20250201_KAAA-KBBB.csv' })).toBe('2025-01-31');
        });
        withTz('Pacific/Auckland', () => {
            expect(localFlightDate(rec('2025-01-31', '12:00Z'))).toBe('2025-02-01'); // ahead of UTC
        });
    });
    it('a date the pilot edited, or a row not recorded on this tablet, keeps its date (no day-early shift)', () => {
        withTz('America/Chicago', () => {
            // Recorded 2025-08-02 00:00Z (Aug 1, 7 pm CDT); the pilot corrected the date to 2025-08-01.
            expect(localFlightDate({ date: '2025-08-01', time_out: '00:00Z', csvFilename: '20250802_0000Z.csv' })).toBe('2025-08-01');
            // Manual entry typed with a local date and a Zulu time: no recording file.
            expect(localFlightDate({ date: '2025-08-01', time_out: '0000Z', source: 'manual' })).toBe('2025-08-01');
            expect(localFlightDate({ date: '2025-08-01', time_out: '00:00Z', csvFilename: null })).toBe('2025-08-01');
            expect(localFlightDate({ date: '2025-08-01', time_out: '00:00Z', csvFilename: 'notes.csv' })).toBe('2025-08-01');
        });
    });
    it('keeps the date without an explicit Z time, for ForeFlight imports, and for bad input', () => {
        withTz('America/Chicago', () => {
            expect(localFlightDate(rec('2025-02-01', '01:00Z', { time_out: '01:00' }))).toBe('2025-02-01'); // out time edited to local
            expect(localFlightDate({ date: '2025-02-01', csvFilename: '20250201_0100Z.csv' })).toBe('2025-02-01');
            expect(localFlightDate(rec('2025-02-01', '01:00Z', { source: 'foreflight' }))).toBe('2025-02-01');
            expect(localFlightDate(rec('2025-02-01', '25:00Z'))).toBe('2025-02-01');
            expect(localFlightDate({ date: '2025-02-30', time_out: '01:00Z', csvFilename: '20250230_0100Z.csv' })).toBe('2025-02-30'); // no roll-over
            expect(localFlightDate({ date: 'garbage', time_out: '01:00Z' })).toBe('garbage');
            expect(localFlightDate({ date: '', time_out: '01:00Z' })).toBe('');
        });
    });
});

describe('compute', () => {
    it('current through the 6th calendar month after the 6th-most-recent approach', () => {
        const r = compute(SYN, '2026-09-25');
        expect(r).toMatchObject({
            status: 'current', lookbackStart: '2026-03-01', approachesInLookback: 8, holdsInLookback: 3,
            sixthApproachDate: '2026-05-18', lastHoldDate: '2026-09-20',
            currentThrough: '2026-11-30', graceThrough: '2027-05-31', limitedBy: 'approaches',
        });
    });
    it('last day of currency, then grace, then (after grace) lapsed', () => {
        expect(compute(SYN, '2026-11-30').status).toBe('current');
        expect(compute(SYN, '2026-12-01').status).toBe('grace');
        expect(compute(SYN, '2027-05-31').status).toBe('grace');
        expect(compute(SYN, '2027-06-01').status).toBe('lapsed');
    });
    it('one more approach moves the 6th-most-recent approach and extends currency', () => {
        // Newest first: 12-20:1, 09-20:2, 08-05:3, 07-14:5, 06-02:6 -> the 6th is 06-02.
        const r = compute([e('2026-12-20', ['RNAV GPS 24']), ...SYN], '2026-12-20');
        expect(r).toMatchObject({ status: 'current', sixthApproachDate: '2026-06-02', currentThrough: '2026-12-31' });
    });
    it('holds limit currency when the last hold is older than the 6th approach', () => {
        const r = compute([e('2026-07-10', ['A', 'B', 'C']), e('2026-06-10', ['A', 'B', 'C']), e('2026-05-05', [], 1)], '2026-12-15');
        expect(r).toMatchObject({ limitedBy: 'holds', currentThrough: '2026-11-30', graceThrough: '2027-05-31', status: 'grace' });
    });
    it('an old hold with new approaches never made the pilot current', () => {
        const rows = [e('2026-11-10', ['A', 'B', 'C']), e('2026-10-10', ['A', 'B', 'C']), e('2026-03-05', [], 1)];
        expect(compute(rows, '2026-11-15').status).toBe('none');
        const r = compute([e('2026-11-14', [], 1), ...rows], '2026-11-15');
        expect(r).toMatchObject({ status: 'current', currentThrough: '2027-04-30' });
    });
    it('61.57(d): lapsed beyond grace, then tasks without an IPC: still lapsed', () => {
        const r = compute([e('2026-11-10', SIX, 1), e('2024-01-10', SIX, 1)], '2026-11-15');
        expect(r).toMatchObject({ status: 'lapsed', currentThrough: '2024-07-31', approachesInLookback: 6 });
    });
    it('61.57(d): an IPC after the lapse restores it, and later tasks extend it', () => {
        const lapsed = [e('2024-01-10', SIX, 1)];
        const ipc = compute([e('2026-09-10', ['A'], 1, 'TRUE'), ...lapsed], '2026-11-15');
        expect(ipc).toMatchObject({ status: 'current', limitedBy: 'ipc', currentThrough: '2027-03-31' });
        const later = compute([e('2026-12-01', SIX, 1), e('2026-09-10', ['A'], 1, 'TRUE'), ...lapsed], '2026-12-15');
        expect(later).toMatchObject({ status: 'current', limitedBy: 'approaches', currentThrough: '2027-06-30' });
    });
    it('a placeholder ipc such as N/A is not an IPC', () => {
        expect(compute([e('2026-07-15', [], 0, 'N/A')], '2026-12-17').status).toBe('none');
    });
    it('an IPC alone (no approaches or holds) gives six calendar months', () => {
        expect(compute([e('2026-07-15', [], 0, 'TRUE')], '2026-12-17')).toMatchObject({ status: 'current', currentThrough: '2027-01-31', limitedBy: 'ipc' });
        expect(compute([e('2026-06-10', [], 0, 'TRUE')], '2026-12-17')).toMatchObject({ status: 'current', currentThrough: '2026-12-31' });
        expect(compute([e('2026-06-10', [], 0, 'FALSE')], '2026-12-17').status).toBe('none');
    });
    it('61.57(d): an old IPC does not cover tasks flown after a later lapse', () => {
        expect(compute([e('2026-11-10', SIX, 1), e('2024-03-01', ['A'], 1, 'TRUE')], '2026-11-15').status).toBe('lapsed');
    });
    it('six approaches and no hold ever: not current', () => {
        expect(compute([e('2026-11-10', SIX)], '2026-11-15')).toMatchObject({ status: 'none', currentThrough: null });
    });
    it('explicit zero-count approaches do not count', () => {
        const z = '0;ILS;;;';
        expect(compute([e('2026-12-01', [z, z, z, z, z, z], 1)], '2026-12-17').status).toBe('none');
    });
    it('year boundary lookback; future-dated and malformed rows ignored', () => {
        const r = compute([e('2027-03-01', SIX, 1), e('garbage', SIX, 1), e('2026-08-01', SIX, 1)], '2027-01-15');
        expect(r).toMatchObject({ lookbackStart: '2026-07-01', approachesInLookback: 6, currentThrough: '2027-02-28', status: 'current' });
    });
    it('leap year end of month', () => {
        const rows = [e('2027-08-31', SIX, 1)];
        expect(compute(rows, '2028-02-29')).toMatchObject({ status: 'current', currentThrough: '2028-02-29' });
        expect(compute(rows, '2028-03-01').status).toBe('grace');
    });
    it('empty or missing logbook', () => {
        expect(compute([], '2026-12-03')).toMatchObject({ status: 'none', approachesInLookback: 0 });
        expect(compute(undefined, '2026-12-03').status).toBe('none');
    });
    it('rejects a bad today', () => {
        expect(() => compute([], 'nope')).toThrow();
    });
});
