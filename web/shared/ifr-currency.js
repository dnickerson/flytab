'use strict';

/**
 * FlyTab — IFR currency (14 CFR 61.57(c)/(d)) from logbook entries.
 *
 * A port of flywhere's lib/logbook/currency.ts (flywhere PR #171). Keep the two in step:
 * the same rules and the same answers for the same logbook. Differences, both FlyTab-side:
 *  - localFlightDate(): the tablet stamps a recorded flight with its UTC date and a Zulu out time
 *    ("01:00Z"); the Logbook converts such rows, while still as recorded, to the pilot's local date
 *    before compute(), so an evening flight is not counted in the next day's (or month's) calendar month.
 *  - isFlagSet() treats placeholders such as "N/A", "none", "-" as not set.
 *
 * Everything works on 'YYYY-MM-DD' strings and calendar-month indexes, never on Date
 * arithmetic, so the result does not depend on the tablet's time zone.
 *
 * Rules applied:
 *  - 61.57(c)(1): six instrument approaches, holding procedures and tasks, and course
 *    intercepting/tracking within the 6 calendar months preceding the month of the flight.
 *    Tasks flown earlier in the current month also count, so the lookback runs from the
 *    1st of the month six months back through today.
 *  - Currency runs through the last day of the 6th calendar month after the month of the
 *    oldest task needed: the 6th-most-recent approach, and the most recent hold.
 *  - 61.57(d): an IPC makes the pilot current through the end of the 6th calendar month
 *    after the IPC month.
 *  - Grace: for 6 calendar months after currency lapses the pilot may regain it with a
 *    safety pilot / sim / ATD. After that only an IPC restores it (61.57(d)): tasks flown
 *    once that has happened do not count until an IPC is logged.
 *  - The logbook is walked oldest to newest so a lapse of more than six months that is
 *    followed by new tasks is still seen. Before the first currency the logbook shows
 *    (an imported logbook, or the rating checkride not logged as an IPC), tasks establish it.
 *  - Logged approaches are assumed to have been flown in actual or simulated instrument
 *    conditions; the logbook does not record that per approach.
 *
 * Entry fields read: date, holds, approach_1..approach_6, ipc.
 * Result status: 'current' | 'grace' | 'lapsed' | 'none'.
 */
const IfrCurrency = (() => {
    const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/;
    const pad = (n) => String(n).padStart(2, '0');

    /** Calendar-month index (year * 12 + month0) of a YYYY-MM-DD string, or null if malformed. */
    function monthIndex(date) {
        const m = DATE_RE.exec(date || '');
        if (!m) return null;
        const month = Number(m[2]);
        if (month < 1 || month > 12) return null;
        return Number(m[1]) * 12 + (month - 1);
    }

    /** First day of the month with this index, as YYYY-MM-DD. */
    function firstOfMonth(mi) {
        return `${Math.floor(mi / 12)}-${pad((mi % 12) + 1)}-01`;
    }

    /** Last day of the month with this index, as YYYY-MM-DD. */
    function lastOfMonth(mi) {
        const year = Math.floor(mi / 12);
        const month0 = mi % 12;
        // Day 0 of the next month is the last day of this one; UTC keeps it zone-free.
        const day = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
        return `${year}-${pad(month0 + 1)}-${pad(day)}`;
    }

    /** Last day of the Nth calendar month after the month of `date` (61.56 / 61.57 style), or null. */
    function endOfCalendarMonthsAfter(date, months) {
        const mi = monthIndex(date);
        return mi === null ? null : lastOfMonth(mi + months);
    }

    /** Today's date in the tablet's local zone, as YYYY-MM-DD. */
    function localToday(now = new Date()) {
        return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    }

    /** Whole days from YYYY-MM-DD `from` to `to` (negative if `to` is earlier); zone-free. */
    function daysBetween(from, to) {
        const f = DATE_RE.exec(from || '');
        const t = DATE_RE.exec(to || '');
        if (!f || !t) return null;
        return Math.round((Date.UTC(+t[1], +t[2] - 1, +t[3]) - Date.UTC(+f[1], +f[2] - 1, +f[3])) / 86400000);
    }

    /**
     * Number of approaches recorded in one entry.
     * ForeFlight stores "count;type;runway;airport;comments" — the leading count is used,
     * and an explicit 0 counts as 0. FlyTab and manual entries store a bare name such as
     * "RNAV GPS 06", which counts as 1. Empty slots count as 0.
     */
    function countApproaches(entry) {
        let total = 0;
        for (const raw of [entry.approach_1, entry.approach_2, entry.approach_3,
                           entry.approach_4, entry.approach_5, entry.approach_6]) {
            const a = String(raw ?? '').trim();
            if (!a) continue;
            const first = a.split(';')[0].trim();
            if (a.includes(';') && /^\d+$/.test(first)) {
                total += Number(first);
            } else {
                total += 1;
            }
        }
        return total;
    }

    // Values of a free-text endorsement field (flight_review, ipc) that mean "not done".
    const NOT_SET = new Set(['', 'false', 'f', '0', 'no', 'n', 'none', 'n/a', 'na', 'null', 'nil', '-', '--', 'off']);

    /**
     * True for a logged boolean-ish endorsement field ("TRUE", "x", a note such as "BFR w/ CFI");
     * false for blanks, FALSE/0/no and placeholders ("N/A", "none", "-"). flywhere stores these
     * fields as free text, so anything else typed there counts.
     */
    function isFlagSet(v) {
        if (v === true) return true;
        if (v === false || v === null || v === undefined) return false;
        return !NOT_SET.has(String(v).trim().toLowerCase());
    }

    const ZULU_TIME_RE = /^(\d{1,2}):?(\d{2})\s*z$/i;

    // The recorder's file name starts with the UTC date of the recording's start: YYYYMMDD_...
    const CSV_DATE_RE = /^(\d{4})(\d{2})(\d{2})_/;

    /**
     * The pilot's local date for a logbook row. A row recorded on the tablet (createEntry) carries the
     * UTC date of its start and a Zulu out time ("01:00Z"): that pair is one instant, converted here to
     * the tablet's local date (7 pm Central on Jan 31 is stored as 2025-02-01 / 01:00Z -> 2025-01-31).
     * Only a row still as recorded is converted: its date equals the UTC date in its recording's file
     * name (csvFilename, kept on the tablet) and its out time ends in "Z". A date the pilot edited (on
     * the tablet or flywhere.app), a manual entry, a ForeFlight import, or a row with no recording file
     * on this tablet keeps its date: converting a date that is already local would move it a day early.
     * A malformed date is returned as it was.
     */
    function localFlightDate(entry) {
        const raw = entry ? entry.date : undefined;
        const m = DATE_RE.exec(raw || '');
        if (!m) return raw;
        const date = String(raw).slice(0, 10);
        if (entry.source === 'foreflight') return date;
        const f = CSV_DATE_RE.exec(typeof entry.csvFilename === 'string' ? entry.csvFilename : '');
        if (!f || `${f[1]}-${f[2]}-${f[3]}` !== date) return date;
        const t = ZULU_TIME_RE.exec(String(entry.time_out ?? '').trim());
        if (!t) return date;
        const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
        const hh = Number(t[1]), mm = Number(t[2]);
        const mi = monthIndex(date);
        if (mi === null || d < 1 || date > lastOfMonth(mi) || hh > 23 || mm > 59) return date;
        return localToday(new Date(Date.UTC(y, mo - 1, d, hh, mm)));
    }

    /**
     * @param {Array} entries logbook rows (any order), dated in the pilot's local calendar
     *   (see localFlightDate)
     * @param {string} today  the local date, YYYY-MM-DD: sets the lookback and the status.
     *   Rows dated after it are future-dated and ignored.
     */
    function compute(entries, today = localToday()) {
        const todayMi = monthIndex(today);
        if (todayMi === null) throw new Error(`IfrCurrency.compute: bad today "${today}"`);
        const lookbackMi = todayMi - 6;
        const lookbackStart = firstOfMonth(lookbackMi);

        // Oldest first; ignore malformed and future-dated rows.
        const rows = (entries || [])
            .filter(e => e && monthIndex(e.date) !== null && String(e.date).slice(0, 10) <= today)
            .map(e => ({
                date: String(e.date).slice(0, 10),
                mi: monthIndex(e.date),
                approaches: countApproaches(e),
                holds: Number(e.holds) || 0,
                ipc: isFlagSet(e.ipc),
            }))
            .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

        let approachesInLookback = 0;
        let holdsInLookback = 0;
        for (const r of rows) {
            if (r.mi >= lookbackMi) {
                approachesInLookback += r.approaches;
                holdsInLookback += r.holds;
            }
        }

        // Approaches so far (oldest first) and the 6th-most-recent of them.
        const approachDays = [];
        const sixthApproach = () => {
            let cum = 0;
            for (let k = approachDays.length - 1; k >= 0; k--) {
                cum += approachDays[k].n;
                if (cum >= 6) return approachDays[k];
            }
            return null;
        };

        let thru = null;        // last month of currency
        let limitedBy = null;
        let ipcOnly = false;    // failed (c) for more than six calendar months: only an IPC restores
        let lastHold = null;
        let lastIpcDate = null;

        // One day at a time, so an IPC and that day's other rows are applied together.
        for (let i = 0; i < rows.length;) {
            const day = rows[i].date;
            const mi = rows[i].mi;
            if (thru !== null && mi > thru + 6) ipcOnly = true;
            let ipcToday = false;
            for (; i < rows.length && rows[i].date === day; i++) {
                const r = rows[i];
                if (r.approaches > 0) approachDays.push({ date: day, mi, n: r.approaches });
                if (r.holds > 0) lastHold = { date: day, mi };
                if (r.ipc) ipcToday = true;
            }
            if (ipcToday) {
                lastIpcDate = day;
                ipcOnly = false;
                if (thru === null || mi + 6 > thru) {
                    thru = mi + 6;
                    limitedBy = 'ipc';
                }
            }
            if (ipcOnly) continue;
            const sixth = sixthApproach();
            if (sixth && lastHold) {
                // Counts only if it keeps the pilot current on this day: an old hold with new
                // approaches gives a past month, and the pilot was never current on those tasks.
                const tasksThru = Math.min(sixth.mi, lastHold.mi) + 6;
                if (tasksThru >= mi && (thru === null || tasksThru > thru)) {
                    thru = tasksThru;
                    limitedBy = sixth.mi <= lastHold.mi ? 'approaches' : 'holds';
                }
            }
        }

        let status = 'none';
        if (thru !== null) {
            if (ipcOnly || todayMi > thru + 6) status = 'lapsed';
            else if (todayMi <= thru) status = 'current';
            else status = 'grace';
        }

        return {
            status,
            currentThrough: thru === null ? null : lastOfMonth(thru),
            graceThrough: thru === null ? null : lastOfMonth(thru + 6),
            lookbackStart,
            approachesInLookback,
            holdsInLookback,
            limitedBy,
            sixthApproachDate: sixthApproach()?.date ?? null,
            lastHoldDate: lastHold?.date ?? null,
            lastIpcDate,
        };
    }

    return { monthIndex, firstOfMonth, lastOfMonth, endOfCalendarMonthsAfter, localToday, daysBetween, countApproaches, isFlagSet, localFlightDate, compute };
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { IfrCurrency };
}
