/**
 * A recorded flight is stored with the pilot's local date (from v13.57; before, the UTC date of its
 * start), with its out time still in Zulu ("01:30Z") and its recording file still named for the UTC
 * date (YYYYMMDD_...). So 7:30 pm Central on Jan 31 is 2025-01-31 / 01:30Z / 20250201_....csv.
 *
 *  - createEntry stores the local date.
 *  - The list (and the Hobbs carried into the next entry) still goes by the real start, so that
 *    evening flight sorts above a 2 pm flight (20:00Z) the same day, as it did with UTC dates.
 *  - Days since the last flight (sticky-valve note) counts local days.
 * Synthetic data only.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const read = (p) => readFileSync(p, 'utf8');
global.DiagLog = { log: vi.fn() };
global.CockpitConfig = { get: () => ({}), aircraft: () => null };
global.IfrCurrency = new Function(read('web/shared/ifr-currency.js') + '\nreturn IfrCurrency;')();
const Logbook = new Function(read('web/cockpit/logbook.js') + '\nreturn Logbook;')();
global.EngineClient = new Function(read('web/shared/engine-client.js') + '\nreturn EngineClient;')();
const { StickyValveMonitor } = new Function(
    read('web/shared/sticky-valve.js') + '\nreturn { StickyValveMonitor };')();

const savedTz = process.env.TZ;
afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
    vi.useRealTimers();
});

function fakeLogbook() {
    return {
        _nasrDb: { getAirport: async () => null },
        _getRouteString: async () => '',
        _trackHobbs: false,
        _defaultConditions: 'VFR',
        _saveEntry: vi.fn(async () => {}),
        _saveMLLog: vi.fn(async () => {}),
    };
}
const create = (csv, detail) => Logbook.prototype.createEntry.call(fakeLogbook(), csv, detail);

describe('createEntry stores the local date of the start', () => {
    it('an evening flight in Chicago (01:30Z the next UTC day) is dated that evening', async () => {
        process.env.TZ = 'America/Chicago';
        const entry = await create('20250201_KAAA-KBBB.csv', {
            depIcao: 'KAAA', destIcao: 'KBBB', startTime: '2025-02-01T01:30:00.000Z', endTime: '2025-02-01T02:30:00.000Z',
        });
        expect(entry.date).toBe('2025-01-31');
        expect(entry.time_out).toBe('01:30Z');
        expect(entry.time_in).toBe('02:30Z');
        expect(entry.csvFilename).toBe('20250201_KAAA-KBBB.csv');
        expect(entry.date_basis).toBe('local');   // marks the date as local, whatever the zone later
    });
    it('also when dep/dest come from the file name (its date is UTC)', async () => {
        process.env.TZ = 'America/Chicago';
        const entry = await create('20250201_KAAA-KBBB.csv', { startTime: '2025-02-01T01:30:00.000Z' });
        expect(entry.from_airport).toBe('KAAA');
        expect(entry.date).toBe('2025-01-31');
    });
    it('a daytime flight has the same date either way; east of UTC the date can be the next day', async () => {
        process.env.TZ = 'America/Chicago';
        expect((await create('20250201_KAAA-KBBB.csv', { depIcao: 'KAAA', destIcao: 'KBBB', startTime: '2025-02-01T18:00:00.000Z' })).date).toBe('2025-02-01');
        process.env.TZ = 'Pacific/Auckland';
        expect((await create('20250131_KAAA-KBBB.csv', { depIcao: 'KAAA', destIcao: 'KBBB', startTime: '2025-01-31T19:00:00.000Z' })).date).toBe('2025-02-01');
    });
    it('with no start time: the file name\'s date, else the local date now', async () => {
        process.env.TZ = 'America/Chicago';
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2025-02-01T01:30:00Z'));
        expect((await create('20250201_KAAA-KBBB.csv', {})).date).toBe('2025-02-01');
        expect((await create('notes.csv', { depIcao: 'KAAA', destIcao: 'KBBB' })).date).toBe('2025-01-31');
    });
    it('the new entry still counts on its local date in the currency tab', async () => {
        process.env.TZ = 'America/Chicago';
        const entry = await create('20250201_KAAA-KBBB.csv', { depIcao: 'KAAA', destIcao: 'KBBB', startTime: '2025-02-01T01:30:00.000Z' });
        expect(IfrCurrency.localFlightDate(entry)).toBe('2025-01-31');
    });
});

describe('newest-first order goes by the real start of a recorded flight', () => {
    // 2 pm and 7:30 pm Central on Jan 31, stored the new way (local date).
    const afternoon = { id: 'afternoon', date: '2025-01-31', time_out: '20:00Z', csvFilename: '20250131_KAAA-KBBB.csv', date_basis: 'local', hobbs_end: 101.0 };
    const evening = { id: 'evening', date: '2025-01-31', time_out: '01:30Z', csvFilename: '20250201_KBBB-KAAA.csv', date_basis: 'local', hobbs_end: 102.5 };
    const ids = (list) => [...list].sort(Logbook.compareNewestFirst).map((x) => x.id);

    it('an evening flight past 00:00Z sorts above an afternoon flight the same local day', () => {
        process.env.TZ = 'America/Chicago';
        expect(ids([afternoon, evening])).toEqual(['evening', 'afternoon']);
        expect(ids([evening, afternoon])).toEqual(['evening', 'afternoon']);
    });
    it('the same order as before for rows stored with the UTC date, and mixed with new rows', () => {
        process.env.TZ = 'America/Chicago';
        const oldEvening = { id: 'oldEvening', date: '2025-01-30', time_out: '01:30Z', csvFilename: '20250130_KBBB-KAAA.csv' };
        const oldAfternoon = { id: 'oldAfternoon', date: '2025-01-29', time_out: '20:00Z', csvFilename: '20250129_KAAA-KBBB.csv' };
        expect(ids([oldAfternoon, afternoon, oldEvening, evening])).toEqual(['evening', 'afternoon', 'oldEvening', 'oldAfternoon']);
    });
    it('a date the pilot changed goes by that date', () => {
        process.env.TZ = 'America/Chicago';
        const moved = { ...evening, id: 'moved', date: '2025-01-20' };   // neither the UTC nor the local date
        expect(ids([moved, afternoon])).toEqual(['afternoon', 'moved']);
    });
    it('the order does not change when the tablet moves east (recorded in Los Angeles, viewed in New York)', () => {
        // 08:00 PST and 21:30 PST on Jan 31: 16:00Z, and 05:30Z on Feb 1. In New York the night flight's
        // start is already Feb 1, but its stored (local) date is still Jan 31.
        const morning = { id: 'morning', date: '2025-01-31', time_out: '16:00Z', csvFilename: '20250131_KAAA-KBBB.csv', date_basis: 'local', hobbs_end: 100 };
        const night = { id: 'night', date: '2025-01-31', time_out: '05:30Z', csvFilename: '20250201_KBBB-KAAA.csv', date_basis: 'local', hobbs_end: 102 };
        process.env.TZ = 'America/Los_Angeles';
        expect(ids([morning, night])).toEqual(['night', 'morning']);
        process.env.TZ = 'America/New_York';
        expect(ids([morning, night])).toEqual(['night', 'morning']);
    });
    it('sortNewestFirst works out each row\'s key once', () => {
        process.env.TZ = 'America/Chicago';
        const rows = Array.from({ length: 50 }, (_, i) => ({ ...afternoon, id: `r${i}`, time_out: `${String(10 + (i % 10)).padStart(2, '0')}:${String(i).padStart(2, '0')}Z` }));
        const spy = vi.spyOn(IfrCurrency, 'recordedUtcStart');
        const out = Logbook.sortNewestFirst(rows);
        expect(spy).toHaveBeenCalledTimes(50);
        spy.mockRestore();
        expect(out.map((x) => x.id)).toEqual([...rows].sort(Logbook.compareNewestFirst).map((x) => x.id));
    });
    it('a new entry carries Hobbs from the evening flight, not the afternoon one', async () => {
        process.env.TZ = 'America/Chicago';
        const lb = Object.create(Logbook.prototype);
        lb._openIdb = undefined;
        lb.getEntries = async ({ limit = 0 } = {}) => {
            const all = [afternoon, evening].sort(Logbook.compareNewestFirst);
            return limit ? all.slice(0, limit) : all;
        };
        expect(await lb._getLastHobbs()).toBe(102.5);
    });
});

describe('a row stored with the local date keeps it in another time zone', () => {
    it('recorded 00:30 EDT Aug 1 (04:30Z, same date in UTC), viewed in Los Angeles: still Aug 1', () => {
        const row = { date: '2025-08-01', time_out: '04:30Z', csvFilename: '20250801_KAAA-KBBB.csv', date_basis: 'local' };
        process.env.TZ = 'America/Los_Angeles';
        expect(IfrCurrency.localFlightDate(row)).toBe('2025-08-01');
        expect(IfrCurrency.recordedUtcStart(row).utc).toBe('2025-08-01T04:30');
    });
    it('a local date more than a day from the file\'s UTC date was edited: not tied to the file', () => {
        process.env.TZ = 'America/Chicago';
        const row = { date: '2025-01-20', time_out: '01:30Z', csvFilename: '20250201_KAAA-KBBB.csv', date_basis: 'local' };
        expect(IfrCurrency.recordedUtcStart(row)).toBe(null);
        expect(IfrCurrency.localFlightDate(row)).toBe('2025-01-20');
    });
    it('a row stored the old way (no marker) is still converted in the current zone', () => {
        process.env.TZ = 'America/Chicago';
        expect(IfrCurrency.localFlightDate({ date: '2025-02-01', time_out: '01:00Z', csvFilename: '20250201_0100Z.csv' })).toBe('2025-01-31');
    });
});

describe('days since the last flight counts local days', () => {
    it('an evening flight is 0 days ago that evening, stored either way', () => {
        process.env.TZ = 'America/Chicago';
        const now = Date.parse('2026-11-07T01:00:00Z');   // 7 pm CST Nov 6
        const d = (entries) => StickyValveMonitor.daysSinceLastFlight(entries, 'N00000', now, IfrCurrency.localFlightDate);
        expect(d([{ aircraft_tail: 'N00000', date: '2026-11-06', time_out: '00:30Z', csvFilename: '20261107_KAAA-KBBB.csv', date_basis: 'local' }])).toBe(0);
        expect(d([{ aircraft_tail: 'N00000', date: '2026-11-07', time_out: '00:30Z', csvFilename: '20261107_KAAA-KBBB.csv' }])).toBe(0);
        expect(d([{ aircraft_tail: 'N00000', date: '2026-11-05' }])).toBe(1);
    });
    it('app.js passes the local-date mapping', () => {
        expect(read('web/app.js')).toMatch(/daysSinceLastFlight\(entries, tail, Date\.now\(\), IfrCurrency\.localFlightDate\)/);
    });
});
