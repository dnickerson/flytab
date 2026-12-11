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

    static MIN_SPAN_MS = 30000;

    /** Range with span >= min(MIN_SPAN_MS, bounds span), <= bounds span, shifted inside bounds. */
    static clamp(range, bounds) {
        const bSpan = bounds.max - bounds.min;
        const floor = Math.min(FlightPlotsData.MIN_SPAN_MS, bSpan);
        let span = Number.isFinite(range.max - range.min) ? range.max - range.min : bSpan;
        span = Math.min(Math.max(span, floor), bSpan);
        let min = Number.isFinite(range.min) ? range.min : bounds.min;
        min = Math.min(Math.max(min, bounds.min), bounds.max - span);
        return { min, max: min + span };
    }

    /** Scale the span by factor (< 1 zooms in), keeping centerMs at the same fraction of the span. */
    static zoom(range, factor, centerMs, bounds) {
        const span = range.max - range.min;
        const frac = span > 0 ? (centerMs - range.min) / span : 0.5;
        const bSpan = bounds.max - bounds.min;
        const floor = Math.min(FlightPlotsData.MIN_SPAN_MS, bSpan);
        const newSpan = Math.min(Math.max(span * factor, floor), bSpan);
        const min = centerMs - frac * newSpan;
        return FlightPlotsData.clamp({ min, max: min + newSpan }, bounds);
    }

    static pan(range, deltaMs, bounds) {
        return FlightPlotsData.clamp({ min: range.min + deltaMs, max: range.max + deltaMs }, bounds);
    }

    /** Index of the time nearest ms (ties go to the earlier); -1 for empty times. */
    static indexAt(times, ms) {
        if (!times.length) return -1;
        let lo = 0, hi = times.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (times[mid] < ms) lo = mid + 1; else hi = mid;
        }
        if (lo > 0 && ms - times[lo - 1] <= times[lo] - ms) return lo - 1;
        return lo;
    }

    static formatValue(v) {
        return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '\u2014';
    }

    /** HH:MM:SS UTC. */
    static formatZulu(ms) {
        if (!Number.isFinite(ms)) return '\u2014';
        return new Date(ms).toISOString().slice(11, 19);
    }
}
