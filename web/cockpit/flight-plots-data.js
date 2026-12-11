/**
 * Flight Data plots: pure data helpers (no DOM, no Chart.js).
 * Parses a FlyTab flight CSV into time + per-column Float64Array series.
 * File contents are untrusted: column names are kept verbatim as plain text;
 * escaping is the UI's job.
 */
class FlightPlotsData {
    static MAX_BYTES = 20 * 1024 * 1024;
    static MAX_ROWS = 100000;
    static NON_PLOTTABLE = ['Zulu_Time', 'date', 'time_z', 'Operating_Condition', 'ml_phase', 'event'];

    /** Epoch ms from 'YYYY-MM-DD' + 'h:mm:ss AM|PM' or 'HH:mm:ss'; null if either part is not parsable. */
    static parseTime(date, time) {
        const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
        if (!d) return null;
        let h, m, s;
        const t12 = /^(\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(time || '');
        if (t12) {
            if (+t12[1] < 1 || +t12[1] > 12) return null;
            h = (+t12[1] % 12) + (t12[4] === 'PM' ? 12 : 0);
            m = +t12[2]; s = +t12[3];
        } else {
            const t24 = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(time || '');
            if (!t24 || +t24[1] > 23) return null;
            h = +t24[1]; m = +t24[2]; s = +t24[3];
        }
        if (m > 59 || s > 59) return null;
        return Date.UTC(+d[1], +d[2] - 1, +d[3], h, m, s);
    }

    /**
     * { times, columns, plottable } from flight CSV text. First row per
     * date + Zulu_Time wins; a step of more than 12 h between kept rows is a wrong
     * date across 00:00Z and is corrected by 24 h (as Logbook.mlFromCsv does).
     * columns holds every header column except NON_PLOTTABLE; plottable is those
     * with at least one finite non-zero value, in header order.
     * Throws 'too many rows' past MAX_ROWS kept rows, 'no data' if none has a time.
     */
    static parseCsv(text) {
        const lines = String(text).split(/\r?\n/);
        const header = lines[0].split(',');
        const iTime = header.indexOf('Zulu_Time'), iDate = header.indexOf('date');
        const numeric = [];
        const names = new Set();   // a repeated header name: the first column wins
        header.forEach((name, i) => {
            if (FlightPlotsData.NON_PLOTTABLE.includes(name) || names.has(name)) return;
            names.add(name);
            numeric.push(i);
        });

        const times = [];
        const cells = numeric.map(() => []);
        const seen = new Set();
        let prevMs = null;
        if (iTime >= 0 && iDate >= 0) {
            for (let n = 1; n < lines.length; n++) {
                const line = lines[n];
                if (!line || line === lines[0]) continue;
                const f = line.split(',');
                if (f.length !== header.length) continue;
                let ms = FlightPlotsData.parseTime(f[iDate], f[iTime]);
                if (ms == null) continue;
                const key = f[iDate] + ' ' + f[iTime];
                if (seen.has(key)) continue;
                seen.add(key);
                if (prevMs != null && ms < prevMs - 43200000) ms += 86400000;
                else if (prevMs != null && ms > prevMs + 43200000) ms -= 86400000;
                prevMs = ms;
                if (times.length >= FlightPlotsData.MAX_ROWS) throw new Error('too many rows');
                times.push(ms);
                for (let k = 0; k < numeric.length; k++) {
                    const cell = f[numeric[k]];
                    const v = cell.trim() !== '' ? Number(cell) : NaN;
                    cells[k].push(Number.isFinite(v) ? v : NaN);
                }
            }
        }
        if (!times.length) throw new Error('no data');

        const columns = Object.create(null);   // keys are untrusted header text
        const plottable = [];
        numeric.forEach((idx, k) => {
            const arr = Float64Array.from(cells[k]);
            columns[header[idx]] = arr;
            if (arr.some((v) => v !== 0 && !Number.isNaN(v))) plottable.push(header[idx]);
        });
        return { times, columns, plottable };
    }
}
