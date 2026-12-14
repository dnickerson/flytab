/**
 * Flight Data plots: pure data helpers (no DOM, no Chart.js).
 * Parses a FlyTab flight CSV into time + per-column Float64Array series.
 * File contents are untrusted: column names are kept verbatim as plain text;
 * escaping is the UI's job.
 */
class FlightPlotsData {
    static MAX_BYTES = 20 * 1024 * 1024;
    /** Recordings are named YYYYMMDD_HHMMZ.csv / YYYYMMDD_ROUTE.csv; the folder also holds Engine ML
     *  score logs (engineml_*.csv) and, from older builds, ADS-B traffic logs (*_traffic.csv) and
     *  Savvy Aviation exports (*_savvy.csv, a copy of a recording in another format). A name must
     *  pass RECORDING_RE and fail NOT_RECORDING_RE to be a recording (Dana 2026-12-14: leave the
     *  Savvy export out). */
    static RECORDING_RE = /^\d{8}_[A-Za-z0-9_-]+\.csv$/;
    static NOT_RECORDING_RE = /_(traffic|savvy)\.csv$/i;
    static MAX_ROWS = 100000;
    static NON_PLOTTABLE = ['Zulu_Time', 'date', 'time_z', 'Operating_Condition', 'ml_phase', 'event'];
    /**
     * parseCsv's error when no row has a time: Zulu_Time comes from the engine data only, so a
     * GPS-only recording or a header-only file has none. The list leaves such files out (R20).
     */
    static NO_DATA = 'no data';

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
     * text holds the ml_phase, event and Operating_Condition cells of the kept rows, trimmed
     * ('' when blank or the column is absent); Operating_Condition is the Pi's LEAN / PEAK / RICH
     * mixture state, read by FlightNormal (ruling R19).
     * columns holds every header column except NON_PLOTTABLE; plottable is those
     * with at least one finite non-zero value, in header order.
     * Throws 'too many rows' past MAX_ROWS kept rows, 'no data' if none has a time.
     * dropped counts rows left out because their time is not after the last kept row's
     * (after the 24 h correction): times must only rise for the chart, and shifting them
     * would show readings at a time they were not taken, so the page tells the pilot instead.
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
        const iPhase = header.indexOf('ml_phase'), iEvent = header.indexOf('event');
        const iCond = header.indexOf('Operating_Condition');
        const textCols = { ml_phase: [], event: [], Operating_Condition: [] };   // aligned with times
        const seen = new Set();
        let prevMs = null, dropped = 0;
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
                if (prevMs != null && ms <= prevMs) { dropped++; continue; }   // out of order after the correction
                prevMs = ms;
                if (times.length >= FlightPlotsData.MAX_ROWS) throw new Error('too many rows');
                times.push(ms);
                textCols.ml_phase.push(iPhase >= 0 ? f[iPhase].trim() : '');
                textCols.event.push(iEvent >= 0 ? f[iEvent].trim() : '');
                textCols.Operating_Condition.push(iCond >= 0 ? f[iCond].trim() : '');
                for (let k = 0; k < numeric.length; k++) {
                    const cell = f[numeric[k]];
                    const v = cell.trim() !== '' ? Number(cell) : NaN;
                    cells[k].push(Number.isFinite(v) ? v : NaN);
                }
            }
        }
        if (!times.length) throw new Error(FlightPlotsData.NO_DATA);

        const columns = Object.create(null);   // keys are untrusted header text
        const plottable = [];
        numeric.forEach((idx, k) => {
            const arr = Float64Array.from(cells[k]);
            columns[header[idx]] = arr;
            if (arr.some((v) => v !== 0 && !Number.isNaN(v))) plottable.push(header[idx]);
        });
        return { times, columns, plottable, dropped, text: textCols };
    }

    /**
     * Mean of the finite values of col with time in (times[i] - windowMs, times[i]], or NaN
     * when fewer than minCount. O(n): running sum and count over a two-pointer window.
     */
    static trailingMean(times, col, windowMs, minCount) {
        const n = times.length;
        const out = new Float64Array(n);
        let left = 0, sum = 0, count = 0;
        for (let i = 0; i < n; i++) {
            const v = col[i];
            if (Number.isFinite(v)) { sum += v; count++; }
            while (times[left] <= times[i] - windowMs) {
                const o = col[left];
                if (Number.isFinite(o)) { sum -= o; count--; }
                left++;
            }
            out[i] = count >= minCount && count > 0 ? sum / count : NaN;
        }
        return out;
    }

    /**
     * The recording's row step: median step between consecutive rows (mean of the middle two
     * for an even count), clamped to [1000, 4000] ms; 1000 with fewer than 2 rows. Recordings
     * before late November 2026 are 0.5 Hz, later ones 1 Hz (ruling R7).
     */
    static rowStepMs(times) {
        const n = times.length;
        if (n < 2) return 1000;
        const steps = new Float64Array(n - 1);
        for (let i = 1; i < n; i++) steps[i - 1] = times[i] - times[i - 1];
        steps.sort();
        const m = steps.length, h = m >> 1;
        const med = m % 2 ? steps[h] : (steps[h - 1] + steps[h]) / 2;
        return Math.min(4000, Math.max(1000, med));
    }

    /** Half the rows a window of windowMs holds at stepMs: every count threshold on a time window. */
    static halfWindowCount(stepMs, windowMs) {
        return Math.ceil(windowMs / 2 / stepMs);
    }

    static MIN_SPAN_MS = 30000;
    /** Rows are 2 s apart (1-4 s in 99.8% of 117k steps over 115 recordings); a longer step is a gap. */
    static GAP_MS = 5000;

    /**
     * Lowest and highest finite value of the named readings over the whole flight, or null if
     * there is none. Used as each y axis's range, so zooming and panning change only the time
     * scale, never the vertical one (Dana 2026-12-13).
     */
    static extent(columns, names) {
        let min = Infinity, max = -Infinity;
        for (const name of names) {
            const col = columns[name];
            if (!col) continue;
            for (let i = 0; i < col.length; i++) {
                const v = col[i];
                if (v < min) min = v;   // NaN compares false both ways, so gaps are skipped
                if (v > max) max = v;
            }
        }
        return min <= max ? { min, max } : null;
    }

    /** First index with times[i] >= ms (times.length if none). */
    static lowerBound(times, ms) {
        let lo = 0, hi = times.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (times[mid] < ms) lo = mid + 1; else hi = mid;
        }
        return lo;
    }

    /**
     * Chart points [{x, y}] for one reading over the visible range [min, max], in time order.
     * - Gaps: a blank cell, or a step of more than GAP_MS between rows, gives one {x, y: null}
     *   point, so the line (spanGaps false) breaks instead of being drawn across time when
     *   nothing was recorded.
     * - Decimation: the range is cut into `buckets` (about one per pixel); in each bucket every
     *   unbroken run keeps only its first, lowest, highest and last sample. Blanks are never
     *   compared, so they can't hide a real minimum (Chart.js 4.4.1's min-max takes null as 0).
     *   With more buckets than samples the points are the samples themselves.
     * One sample beyond each end is included so the line reaches the chart edges.
     */
    static linePoints(times, col, min, max, buckets) {
        const out = [];
        const n = times.length;
        if (!n) return out;
        const lo = Math.max(0, FlightPlotsData.lowerBound(times, min) - 1);
        const hi = Math.min(n - 1, FlightPlotsData.lowerBound(times, max));
        const span = max - min;
        const nb = Math.max(1, Math.floor(buckets) || 1);
        const bucketOf = (t) => (span > 0 ? Math.floor((t - min) / span * nb) : 0);
        const gapPoint = (x) => { if (out.length && out[out.length - 1].y !== null) out.push({ x, y: null }); };
        let run = null;   // { b, first, lo, hi, last } sample indices of the open run
        const flush = () => {
            if (!run) return;
            const idx = [...new Set([run.first, run.lo, run.hi, run.last])].sort((a, b) => a - b);
            for (const i of idx) out.push({ x: times[i], y: col[i] });
            run = null;
        };
        for (let k = lo; k <= hi; k++) {
            const t = times[k], v = col[k];
            if (k > lo && t - times[k - 1] > FlightPlotsData.GAP_MS) { flush(); gapPoint((times[k - 1] + t) / 2); }
            if (!Number.isFinite(v)) { flush(); gapPoint(t); continue; }
            const b = bucketOf(t);
            if (run && run.b !== b) flush();
            if (!run) { run = { b, first: k, lo: k, hi: k, last: k }; continue; }
            run.last = k;
            if (v < col[run.lo]) run.lo = k;
            if (v > col[run.hi]) run.hi = k;
        }
        flush();
        return out;
    }
    static TICK_STEPS_MS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].map(s => s * 1000);

    /** Whole-UTC multiples of a round step inside [min, max]; the step is chosen for about `target` ticks. */
    static timeTicks(min, max, target = 7) {
        if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return [];
        const span = max - min;
        let step = FlightPlotsData.TICK_STEPS_MS[0], best = Infinity;
        for (const s of FlightPlotsData.TICK_STEPS_MS) {
            const d = Math.abs(span / s - target);
            if (d < best) { best = d; step = s; }
        }
        const out = [];
        for (let v = Math.ceil(min / step) * step; v <= max; v += step) out.push(v);
        return out;
    }

    /** Axis label for a tick: HH:MM when the step is a minute or more, HH:MM:SS below. */
    static tickLabel(ms, stepMs) {
        return FlightPlotsData.formatZulu(ms).slice(0, stepMs >= 60000 ? 5 : 8);
    }

    /** The saved layout rejects names over 64 characters (_validLayout), so such a reading can't be kept. */
    static isSavableName(name) {
        return typeof name === 'string' && name.length <= 64;
    }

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

    // ---- Layout, groups and colours ----

    static get MAX_CHARTS() { return 4; }
    static get LAYOUT_KEY() { return 'flytab_plot_layout'; }
    static get DEFAULT_LAYOUT() {
        return [
            { left: ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4'], right: [] },
            { left: ['EGT 1', 'EGT 2', 'EGT 3', 'EGT 4'], right: [] }
        ];
    }

    /** A chart's stored mode: its CHT/EGT lines as recorded, or as the difference from normal. */
    static MODES = ['actual', 'normal'];

    /**
     * Fresh, sanitised copy of a layout, or null if it is not a valid layout. A chart's optional
     * mode is kept when it is 'actual' or 'normal' and dropped otherwise (the chart stays).
     */
    static _validLayout(layout) {
        if (!Array.isArray(layout) || layout.length < 1 || layout.length > FlightPlotsData.MAX_CHARTS) return null;
        const names = a => Array.isArray(a) && a.every(n => typeof n === 'string' && n.length <= 64);
        const out = [];
        for (const c of layout) {
            if (!c || typeof c !== 'object' || !names(c.left) || !names(c.right)) return null;
            const chart = { left: c.left.slice(), right: c.right.slice() };
            if (FlightPlotsData.MODES.includes(c.mode)) chart.mode = c.mode;
            out.push(chart);
        }
        return out;
    }

    /**
     * 'CHT' or 'EGT' when the chart's cylinder readings (CHT / EGT 1-4) are of one group only,
     * with or without other readings; null with none, or with both CHTs and EGTs (ruling R20).
     */
    static cylinderGroup(chart) {
        const names = [...chart.left, ...chart.right];
        const cht = names.some((n) => /^CHT [1-4]$/.test(n)), egt = names.some((n) => /^EGT [1-4]$/.test(n));
        return cht && !egt ? 'CHT' : egt && !cht ? 'EGT' : null;
    }

    /**
     * A chart's name for its lane header, from its readings ({ left, right }), in this order:
     * one cylinder group, alone or with other readings (R20) -> "CHT °F" / "EGT °F"; holds MP or
     * RPM -> "Power"; holds altitude_ft or speed_kts -> "Flight"; otherwise the readings' display
     * names joined with ", " ('' for none). Plain text: the names are untrusted and must reach the
     * DOM through textContent.
     */
    static chartName(chart) {
        const names = [...chart.left, ...chart.right];
        if (!names.length) return '';
        const group = FlightPlotsData.cylinderGroup(chart);
        if (group) return group + ' \u00b0F';
        if (names.includes('MP') || names.includes('RPM')) return 'Power';
        if (names.includes('altitude_ft') || names.includes('speed_kts')) return 'Flight';
        return names.map(FlightPlotsData.displayName).join(', ');
    }

    /**
     * What the pilot reads for a column (ruling R20): legend keys, edit chips, the add-reading
     * picker and chart names. The stored layout keeps the column names. A Map, not an object, so
     * an untrusted header such as "__proto__" or "constructor" is never looked up as a property.
     */
    static DISPLAY_NAMES = new Map([
        ['altitude_ft', 'Altitude'], ['speed_kts', 'Ground speed'], ['Final_Percent_Power', '% power'],
        ['Fuel Flow', 'Fuel flow'], ['Oil Temp', 'Oil temp'], ['Oil Pressure', 'Oil pressure'],
        ['Carb Temp', 'Carb temp'], ['RPM', 'RPM'], ['MP', 'MP'],
    ]);

    /** The display name of a column; any column not listed shows its own name. */
    static displayName(name) {
        return FlightPlotsData.DISPLAY_NAMES.has(name) ? FlightPlotsData.DISPLAY_NAMES.get(name) : name;
    }

    // ---- Lane legend: units and values ----

    /**
     * Unit and decimals for the lane keys: every key reads "Name value unit" (R20). A reading not
     * listed shows no unit and up to 2 decimals (formatValue).
     */
    static UNITS = [
        [/^(?:CHT|EGT) [1-4]$|^(?:Oil Temp|Carb Temp|Max EGT|EGT Spread|CHT Spread)$/, '\u00b0F', 0],
        [/^MP$/, 'inHg', 1],
        [/^RPM$/, 'rpm', 0],
        [/^Final_Percent_Power$/, '%', 0],
        [/^Fuel Flow$/, 'gph', 1],
        [/^(?:Oil|Fuel) Pressure$/, 'psi', 0],
        [/^Volts$/, 'V', 1],
        [/^Amps$/, 'A', 1],
        [/^altitude_ft$/, 'ft', 0],
        [/^speed_kts$/, 'kt', 0],
    ];

    static _unitOf(name) {
        return FlightPlotsData.UNITS.find(([re]) => re.test(name)) || null;
    }

    /** { value, unit } of one reading for its key: "1,442" / "°F", "22.0" / "inHg"; "—" when blank. */
    static keyValue(name, v) {
        const u = FlightPlotsData._unitOf(name);
        if (!Number.isFinite(v)) return { value: '\u2014', unit: u ? u[1] : '' };
        if (!u) return { value: FlightPlotsData.formatValue(v), unit: '' };
        return { value: v.toLocaleString('en-US', { minimumFractionDigits: u[2], maximumFractionDigits: u[2] }), unit: u[1] };
    }

    /** A difference from normal as a key value: "+14°", "-3°" (rounded, as the attention marks write it). */
    static signedDeg(v) {
        const r = Math.round(v);
        return (r >= 0 ? '+' : '-') + Math.abs(r) + '\u00b0';
    }

    // ---- Smoothing of the Actual lines ----

    static get SMOOTH_KEY() { return 'flytab_plot_smoothing'; }

    /** 'smooth' (30 s trailing average, the default) or 'raw'. */
    static loadSmoothing() {
        try {
            if (localStorage.getItem(FlightPlotsData.SMOOTH_KEY) === 'raw') return 'raw';
        } catch { /* storage unavailable */ }
        return 'smooth';
    }

    static saveSmoothing(v) {
        if (v !== 'smooth' && v !== 'raw') return;
        try { localStorage.setItem(FlightPlotsData.SMOOTH_KEY, v); } catch { /* full/denied */ }
    }

    static loadLayout() {
        try {
            const raw = localStorage.getItem(FlightPlotsData.LAYOUT_KEY);
            if (raw !== null) {
                const ok = FlightPlotsData._validLayout(JSON.parse(raw));
                if (ok) return ok;
            }
        } catch { /* corrupt JSON or storage unavailable: use the default */ }
        return FlightPlotsData.DEFAULT_LAYOUT;
    }

    static saveLayout(layout) {
        const ok = FlightPlotsData._validLayout(layout);
        if (!ok) return;
        try { localStorage.setItem(FlightPlotsData.LAYOUT_KEY, JSON.stringify(ok)); } catch { /* storage full/denied */ }
    }

    /** Layout with each axis limited to readings present in the file; input is not modified. */
    static forFile(layout, plottable) {
        const have = new Set(plottable);
        return layout.map(c => ({
            left: c.left.filter(n => have.has(n)),
            right: c.right.filter(n => have.has(n))
        }));
    }

    static group(name) {
        if (/^(EGT|CHT)\b|Oil Temp|Carb Temp|Spread|Max EGT/.test(name)) return 'Engine temps';
        if (/RPM|^MP$|Fuel Flow|Percent|SFC/.test(name)) return 'Engine';
        if (/Pressure/.test(name)) return 'Pressures';
        if (/Volts|Amps/.test(name)) return 'Electrical';
        if (/Gallons|Fuel Level/.test(name)) return 'Fuel';
        if (/longitude|latitude|altitude_ft|speed_kts|bank|pitch|acc_vert|course/.test(name)) return 'GPS';
        if (/^ml_/.test(name)) return 'ML';
        return 'Other';
    }

    /** Cylinders 1-4 (CHT and EGT): blue, orange, teal, pink. They pass the dataviz validator for
     *  all pairs (CVD dE >= 8, normal >= 15, >= 3:1 on white); red is left out because it means danger. */
    static CYL_COLORS = ['#1b64be', '#d4570f', '#008a6e', '#e05a9e'];
    /** The first other reading on an axis: charcoal on the left, slate on the right. */
    static AXIS_COLORS = { yLeft: '#15181d', yRight: '#7c8796' };
    /** Further readings: a stable hash of the name. Every one >= 3:1 on white. */
    static PALETTE = ['#6a1b9a', '#00796b', '#ad1457', '#5d4037', '#37474f', '#283593', '#6b6b00', '#800000'];

    /**
     * Line colour for a reading. axis is 'yLeft' | 'yRight'; indexOnAxis counts the non-cylinder
     * readings before this one on that axis (0 = the first).
     */
    static color(name, axis = 'yLeft', indexOnAxis = 0) {
        const cyl = /^(?:EGT|CHT) ([1-4])$/.exec(name);
        if (cyl) return FlightPlotsData.CYL_COLORS[cyl[1] - 1];
        if (indexOnAxis === 0) return FlightPlotsData.AXIS_COLORS[axis === 'yRight' ? 'yRight' : 'yLeft'];
        const pal = FlightPlotsData.PALETTE;
        let h = 0;
        for (let i = 0; i < name.length; i++) h = (Math.imul(h, 31) + name.charCodeAt(i)) >>> 0;
        return pal[h % pal.length];
    }

    /** True for a cylinder reading (CHT/EGT 1-4), which keeps its own colour on any axis. */
    static isCylinder(name) {
        return /^(?:EGT|CHT) [1-4]$/.test(name);
    }

    // ---- Flight list: names and sorting ----

    /**
     * Date and route from a recording name. Route names follow FlightNormalCache.ROUTE_RE
     * (YYYYMMDD_FROM-TO[_N].csv); any other name keeps its date (when the first 8 digits are a
     * real date) and gives a null route.
     * @returns {{date: string|null, from: string|null, to: string|null, part: number|null}}
     */
    static parseName(name) {
        const out = { date: null, from: null, to: null, part: null };
        if (typeof name !== 'string') return out;
        const d = /^(\d{4})(\d{2})(\d{2})_/.exec(name);
        if (!d) return out;
        const t = new Date(Date.UTC(+d[1], +d[2] - 1, +d[3]));
        if (t.getUTCFullYear() !== +d[1] || t.getUTCMonth() !== +d[2] - 1 || t.getUTCDate() !== +d[3]) return out;
        out.date = `${d[1]}-${d[2]}-${d[3]}`;
        const r = FlightNormalCache.ROUTE_RE.exec(name);
        if (r) {
            out.from = r[2];
            out.to = r[3];
            out.part = r[4] != null ? Number(r[4]) : null;
        }
        return out;
    }

    static get SORT_KEY() { return 'flytab_plot_list_sort'; }
    static get SORT_DEFAULT() { return { key: 'date', dir: 'desc' }; }

    static _validSort(s) {
        return !!s && typeof s === 'object' && ['date', 'route', 'duration'].includes(s.key) && ['asc', 'desc'].includes(s.dir);
    }

    /** The saved list sort, or date/newest first when absent or invalid. */
    static loadSort() {
        try {
            const s = JSON.parse(localStorage.getItem(FlightPlotsData.SORT_KEY));
            if (FlightPlotsData._validSort(s)) return { key: s.key, dir: s.dir };
        } catch { /* corrupt JSON or storage unavailable */ }
        return FlightPlotsData.SORT_DEFAULT;
    }

    static saveSort(s) {
        if (!FlightPlotsData._validSort(s)) return;
        try { localStorage.setItem(FlightPlotsData.SORT_KEY, JSON.stringify({ key: s.key, dir: s.dir })); } catch { /* full/denied */ }
    }

    /**
     * Rows ({ name, date, route, durationMs, firstMs }) sorted by sort.key in sort.dir, as a new
     * array. A null key sorts last in either direction. Date ties break by firstMs (same-day
     * flights in flight order, not name order), then name. Route and duration ties keep the
     * default order (date, newest first).
     */
    static sortRows(rows, sort) {
        const s = FlightPlotsData._validSort(sort) ? sort : FlightPlotsData.SORT_DEFAULT;
        const sign = s.dir === 'asc' ? 1 : -1;
        // null last whatever the direction; otherwise compare in the given direction
        const cmp = (a, b, dirSign) => {
            const an = a == null, bn = b == null;
            if (an || bn) return an === bn ? 0 : (an ? 1 : -1);
            return a < b ? -dirSign : a > b ? dirSign : 0;
        };
        const byDate = (a, b, dirSign) => cmp(a.date, b.date, dirSign) || cmp(a.firstMs, b.firstMs, dirSign)
            || cmp(a.name, b.name, dirSign);
        const fns = {
            date: (a, b) => byDate(a, b, sign),
            route: (a, b) => cmp(a.route, b.route, sign) || byDate(a, b, -1),
            duration: (a, b) => cmp(a.durationMs, b.durationMs, sign) || byDate(a, b, -1),
        };
        return rows.slice().sort(fns[s.key]);
    }
}
