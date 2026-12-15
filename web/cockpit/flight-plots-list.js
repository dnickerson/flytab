/**
 * FlyTab — Flight Data list screen: the trend panel ("CHT in cruise, compared with normal") over a
 * sortable table of recorded flights. Built to the approved mockup
 * docs/superpowers/specs/assets/2026-12-13-flight-data/list.png (a local copy only: git-ignored
 * because it holds real flight data, ruling R17).
 *
 * It only displays: the page (FlightPlots) owns the listing, the cache, the model and the
 * maintenance log, and calls render() as each stage finishes.
 *
 * File names and maintenance text are untrusted: they reach the DOM only through textContent and
 * the canvas only through fillText. No innerHTML.
 */
class FlightPlotsList {
    /** Chart.js can't read CSS variables: these are the .fp-page custom properties as hex. */
    static INK = '#15181d';
    static INK_2 = '#434b57';
    static MUTED = '#5f6875';
    static GRID = '#edf0f3';
    static WHITE = '#ffffff';
    static TICK_FONT = { family: 'Roboto', size: 12, weight: 500 };
    static LABEL_FONT = '500 12px Roboto';
    /** Flights with less cruise than this are left out of the trend: cruise rows x the row step, so 0.5 Hz counts the same. */
    static MIN_CRUISE_MS = 60000;
    /** The four cylinders of one flight sit side by side so their dots don't cover each other. */
    static OFFSETS_PX = [-6, -2, 2, 6];
    static HIT_PX = 24;
    static Y_MIN_LIMIT = 30;
    static Y_AXIS_WIDTH = 58;
    static LABEL_ROW_PX = 16;
    static METRICS = { cht: { label: 'CHT', first: 0 }, egt: { label: 'EGT', first: 4 } };
    static COLUMNS = [['date', 'Date'], ['route', 'Route'], ['duration', 'Duration'], ['marks', 'Marks']];
    /** Natural direction for a header tapped for the first time. */
    static FIRST_DIR = { date: 'desc', route: 'asc', duration: 'desc' };
    static MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    static WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    static DAY_MS = 86400000;

    /**
     * @param {HTMLElement} parentEl
     * @param {{onOpen?: (name: string) => void, onMaintenance?: () => void}} [opts]
     */
    constructor(parentEl, { onOpen, onMaintenance } = {}) {
        this._parent = parentEl;
        this._onOpen = onOpen || (() => {});
        this._onMaintenance = onMaintenance || (() => {});
        this._metric = 'cht';
        this._sort = FlightPlotsData.loadSort();
        this._listing = [];
        this._records = [];
        this._modelInfo = null;
        this._maintenance = [];
        this._message = null;
        this._progress = null;
        this._chart = null;
        this._pts = [];
        this._buildDOM();
    }

    // ========== Public ==========

    /**
     * @param listing    [{ name, size_bytes, modified_ms }] already limited to what may be listed
     *                   (no traffic logs or Savvy exports, not the file being recorded); names failing RECORDING_RE
     *                   are dropped here too.
     * @param records    cache records (FlightNormalCache); [] when there is no cache yet.
     * @param modelInfo  { model, airborne, reason: 'few' | 'singular' | 'nocache' | null }, or null
     *                   while the normal is still being learned.
     * @param maintenance [{ date: 'YYYY-MM-DD', text }]
     */
    render(listing, records, modelInfo, maintenance) {
        this._listing = (Array.isArray(listing) ? listing : []).filter((e) => e && typeof e.name === 'string'
            && FlightPlotsData.RECORDING_RE.test(e.name) && !FlightPlotsData.NOT_RECORDING_RE.test(e.name));
        const names = new Set(this._listing.map((e) => e.name));
        this._records = (Array.isArray(records) ? records : []).filter((r) => r && names.has(r.name));
        this._modelInfo = modelInfo || null;
        this._maintenance = Array.isArray(maintenance) ? maintenance : [];
        this._message = null;
        this._renderTable();
        this._renderTrend();
    }

    /** A message in place of the table ("Loading…", "Couldn't load the flight list"). */
    setMessage(text) {
        this._message = text;
        this._renderTable();
        if (!this._modelInfo) this._showTrendMessage('');   // nothing is being learned without a listing
    }

    /** "Learning normal: 42 of 153"; setProgress(null) clears it. */
    setProgress(done, total) {
        this._progress = Number.isFinite(done) && Number.isFinite(total) ? `Learning normal: ${done} of ${total}` : null;
        this._progressEl.textContent = this._progress || '';
        if (!this._modelInfo) this._trendMsgEl.textContent = this._progress || 'Learning normal…';
    }

    setMetric(metric) {
        if (!FlightPlotsList.METRICS[metric]) return;
        this._metric = metric;
        for (const b of this._segEl.children) b.classList.toggle('fp-on', b.dataset.metric === metric);
        this._renderTrend();
    }

    /** Drops the trend chart, the table rows and the data behind them (the page is hidden); render() rebuilds them. */
    clear() {
        this._destroyChart();
        this._pts = [];
        this._listing = [];
        this._records = [];
        this._modelInfo = null;
        this._maintenance = [];
        this._tbodyEl.textContent = '';
        this._setNoData(0);
    }

    destroy() {
        this.clear();
        this._root.remove();
        this.maintenanceButton.remove();
    }

    // ========== DOM ==========

    _el_(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    _button(cls, text, handler) {
        const b = this._el_('button', cls, text);
        b.type = 'button';
        wireTap(b, handler);
        return b;
    }

    _buildDOM() {
        // The page puts this in its title bar ("Flight data", Maintenance log, ✕).
        this.maintenanceButton = this._button('fp-maint-btn', 'Maintenance log', () => this._onMaintenance());

        const root = this._root = this._el_('div', 'fp-listview');
        const trend = this._el_('div', 'fp-trend');
        const head = this._el_('div', 'fp-trend-head');
        const titles = this._el_('div', 'fp-trend-titles');
        this._trendNameEl = this._el_('div', 'fp-trend-name');
        titles.append(this._trendNameEl, this._el_('div', 'fp-trend-sub',
            'One dot per cylinder per flight. Above 0: hotter than this engine usually runs at those settings.'));
        const keys = this._el_('div', 'fp-keys');
        for (let i = 1; i <= 4; i++) {
            const k = this._el_('span', 'fp-key');
            k.append(this._el_('i', 'fp-key-dot fp-key-' + i), document.createTextNode('Cyl ' + i));
            keys.appendChild(k);
        }
        this._segEl = this._el_('div', 'fp-seg');
        for (const [m, info] of Object.entries(FlightPlotsList.METRICS)) {
            const b = this._button('fp-seg-btn', info.label, () => this.setMetric(m));
            b.dataset.metric = m;
            if (m === this._metric) b.classList.add('fp-on');
            this._segEl.appendChild(b);
        }
        head.append(titles, keys, this._segEl);
        const plot = this._el_('div', 'fp-trend-plot');
        this._canvas = this._el_('canvas', 'fp-trend-canvas');
        this._trendMsgEl = this._el_('div', 'fp-trend-msg');
        plot.append(this._canvas, this._trendMsgEl);
        trend.append(head, plot);
        this._wireTrendTap(this._canvas);

        const table = this._el_('div', 'fp-table');
        this._theadEl = this._el_('div', 'fp-trow fp-thead');
        this._headCells = {};
        for (const [key, label] of FlightPlotsList.COLUMNS) {
            const cell = key === 'marks'
                ? this._el_('span', 'fp-th', label)
                : this._button('fp-th', label, () => this._sortBy(key));
            cell.dataset.key = key;
            this._headCells[key] = cell;
            this._theadEl.appendChild(cell);
        }
        this._progressEl = this._el_('span', 'fp-progress');
        this._headCells.marks.appendChild(this._progressEl);
        this._tbodyEl = this._el_('div', 'fp-tbody');
        // Recordings with no engine data are left out of the table: one muted line says how many (R20).
        this._noDataEl = this._el_('div', 'fp-nodata');
        this._noDataEl.hidden = true;
        table.append(this._theadEl, this._tbodyEl, this._noDataEl);

        root.append(trend, table);
        this._parent.appendChild(root);
        this._renderHead();
        this._trendNameEl.textContent = this._trendTitle();
    }

    // ========== Table ==========

    _sortBy(key) {
        const s = this._sort;
        this._sort = s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: FlightPlotsList.FIRST_DIR[key] };
        FlightPlotsData.saveSort(this._sort);
        this._renderTable();
    }

    _renderHead() {
        for (const [key, label] of FlightPlotsList.COLUMNS) {
            if (key === 'marks') continue;
            const cell = this._headCells[key];
            const on = this._sort.key === key;
            cell.classList.toggle('fp-sorted', on);
            cell.textContent = label + (on ? (this._sort.dir === 'desc' ? ' ▾' : ' ▴') : '');
        }
    }

    _modelId() {
        const mi = this._modelInfo;
        return mi && mi.model ? mi.model.id : 'none';
    }

    /**
     * Table rows, sorted. A copy hidden by FlightNormalCache.dedupe is left out; so is a recording
     * with no engine data (parseCsv's NO_DATA), counted in this._noData instead (R20).
     */
    _rows() {
        const byName = new Map(this._records.map((r) => [r.name, r]));
        const hidden = FlightNormalCache.dedupe(this._records).hidden;
        const rows = [];
        this._noData = 0;
        for (const e of this._listing) {
            if (hidden.has(e.name)) continue;
            const p = FlightPlotsData.parseName(e.name);
            const rec = byName.get(e.name) || null;
            if (rec && rec.error === FlightPlotsData.NO_DATA) { this._noData++; continue; }
            const ok = rec && !rec.error && Number.isFinite(rec.firstMs) && Number.isFinite(rec.lastMs);
            rows.push({ name: e.name, date: p.date, from: p.from, to: p.to, part: p.part,
                route: p.from ? p.from + ' → ' + p.to : null,
                durationMs: ok ? rec.lastMs - rec.firstMs : null,
                firstMs: ok ? rec.firstMs : null, rec });
        }
        return FlightPlotsData.sortRows(rows, this._sort);
    }

    _renderTable() {
        this._renderHead();
        this._tbodyEl.textContent = '';
        this._setNoData(0);
        if (this._message != null) {
            this._tbodyEl.appendChild(this._el_('div', 'fp-empty', this._message));
            return;
        }
        const rows = this._rows();
        this._setNoData(this._noData);
        if (!rows.length) {
            this._tbodyEl.appendChild(this._el_('div', 'fp-empty', 'No recorded flights'));
            return;
        }
        const modelId = this._modelId();
        const frag = document.createDocumentFragment();
        for (const r of rows) frag.appendChild(this._row(r, modelId));
        this._tbodyEl.appendChild(frag);
    }

    /** "3 recordings have no engine data (not shown)" / "1 recording has …"; hidden at 0. */
    _setNoData(n) {
        this._noDataEl.textContent = n > 0
            ? n + (n === 1 ? ' recording has' : ' recordings have') + ' no engine data (not shown)' : '';
        this._noDataEl.hidden = !(n > 0);
    }

    _row(r, modelId) {
        const row = this._button('fp-trow fp-row', null, () => this._onOpen(r.name));
        row.dataset.name = r.name;

        const date = this._el_('span', 'fp-date');
        if (r.date) {
            const [day, weekday] = FlightPlotsList.dayParts(r.date, new Date().getUTCFullYear());
            date.append(this._el_('b', 'fp-date-b', day), this._el_('span', 'fp-weekday', weekday));
        } else {
            date.textContent = '—';
        }

        const route = this._el_('span', 'fp-route');
        if (r.from) {
            route.append(document.createTextNode(r.from), this._el_('span', 'fp-arrow', '→'), document.createTextNode(r.to));
            if (r.part != null) route.appendChild(this._el_('span', 'fp-part', 'part ' + r.part));
        } else {
            route.classList.add('fp-none');
            route.textContent = 'No route in file name';
        }

        const dur = this._el_('span', 'fp-dur', r.durationMs != null ? FlightPlotsList.formatDuration(r.durationMs) : '—');

        const marks = this._el_('span', 'fp-marks');
        const rec = r.rec;
        if (!rec) marks.textContent = '—';
        else if (rec.error) marks.textContent = 'Couldn\'t read file';
        else if (!rec.airborne) marks.textContent = 'Ground run';
        else if (!rec.marks) marks.textContent = '—';
        else {
            marks.textContent = String(rec.marks.count);
            if (rec.marks.modelId !== modelId) marks.classList.add('fp-stale');
            else if (rec.marks.count > 0) marks.classList.add('fp-has-marks');
        }
        row.append(date, route, dur, marks);
        return row;
    }

    // ========== Trend ==========

    _trendTitle() {
        return FlightPlotsList.METRICS[this._metric].label + ' in cruise, compared with normal';
    }

    _destroyChart() {
        if (this._chart) { try { this._chart.destroy(); } catch { /* already gone */ } }
        this._chart = null;
    }

    _showTrendMessage(text) {
        this._destroyChart();
        this._pts = [];
        this._canvas.style.display = 'none';
        this._trendMsgEl.style.display = '';
        this._trendMsgEl.textContent = text;
    }

    /** One point per cylinder per kept airborne flight with at least MIN_CRUISE_MS of cruise. */
    _points(model) {
        const first = FlightPlotsList.METRICS[this._metric].first;
        const pts = [];
        for (const r of FlightNormalCache.dedupe(this._records).keep) {
            if (r.error || !r.airborne || !r.cruise || !(r.cruise.n * r.rowStepMs >= FlightPlotsList.MIN_CRUISE_MS)
                || !Number.isFinite(r.firstMs)) continue;
            const d = FlightNormal.meanDiff(model, r.cruise);
            for (let c = 0; c < 4; c++) {
                const v = d[first + c];
                if (Number.isFinite(v)) pts.push({ name: r.name, x: r.firstMs, y: v, c });
            }
        }
        return pts;
    }

    _renderTrend() {
        this._trendNameEl.textContent = this._trendTitle();
        const mi = this._modelInfo;
        if (!mi) { this._showTrendMessage(this._progress || 'Learning normal…'); return; }
        if (!mi.model) {
            this._showTrendMessage(mi.reason === 'few'
                ? `Not enough flights yet to learn normal (${mi.airborne} of ${FlightNormalCache.MIN_AIRBORNE})`
                : 'Couldn\'t learn normal from these flights');
            return;
        }
        const pts = this._points(mi.model);
        if (!pts.length) { this._showTrendMessage('No flight has a minute of cruise yet'); return; }
        this._destroyChart();
        this._pts = pts;
        this._canvas.style.display = '';
        this._trendMsgEl.style.display = 'none';
        this._chart = new Chart(this._canvas, this._chartConfig(pts));
    }

    _chartConfig(pts) {
        const L = FlightPlotsList;
        const DAY = L.DAY_MS;
        let xMin = Infinity, xMax = -Infinity, yAbs = 0;
        for (const p of pts) {
            if (p.x < xMin) xMin = p.x;
            if (p.x > xMax) xMax = p.x;
            if (Math.abs(p.y) > yAbs) yAbs = Math.abs(p.y);
        }
        const pad = Math.max(3 * DAY, (xMax - xMin) * 0.03);
        xMin -= pad; xMax += pad;
        const { lim, step } = L.yRange(yAbs);
        const monthly = xMax - xMin >= 60 * DAY;
        const nowYear = new Date().getUTCFullYear();
        const names = FlightNormal.OUTPUTS.slice(L.METRICS[this._metric].first, L.METRICS[this._metric].first + 4);
        const datasets = [0, 1, 2, 3].map((c) => ({
            label: names[c], fpCyl: c,
            data: pts.filter((p) => p.c === c).map((p) => ({ x: p.x, y: p.y })),
            backgroundColor: FlightPlotsData.color(names[c]),
            borderColor: L.WHITE, borderWidth: 1.5,
            pointRadius: 5, pointHoverRadius: 5,
        }));
        const axisText = { color: L.INK_2, font: L.TICK_FONT, padding: 8 };
        return {
            type: 'scatter',
            data: { datasets },
            options: {
                animation: false, parsing: false,
                events: [],   // no Chart.js event work: FlyTab's own tap handler hit-tests the dots
                responsive: true, maintainAspectRatio: false,
                layout: { padding: { left: 0, right: 20, top: 0, bottom: 4 } },
                plugins: { legend: { display: false }, tooltip: { enabled: false } },
                scales: {
                    x: {
                        type: 'linear', min: xMin, max: xMax,
                        border: { display: false }, grid: { color: L.GRID, drawTicks: false },
                        afterBuildTicks: (scale) => { scale.ticks = L.dateTicks(scale.min, scale.max).map((value) => ({ value })); },
                        ticks: { ...axisText, maxRotation: 0, autoSkip: false,
                            callback: (v) => L.dateLabel(v, monthly, nowYear) },
                    },
                    y: {
                        min: -lim, max: lim,
                        border: { display: false }, grid: { color: L.GRID, drawTicks: false },
                        afterBuildTicks: (scale) => {
                            const t = [];
                            for (let v = -lim; v <= lim; v += step) t.push({ value: v });
                            scale.ticks = t;
                        },
                        ticks: { ...axisText, callback: (v) => (v > 0 ? '+' : '') + v + '°' },
                        afterFit: (scale) => { scale.width = L.Y_AXIS_WIDTH; },
                    },
                },
            },
            plugins: [this._offsetPlugin(), this._maintPlugin()],
        };
    }

    /** Shifts each cylinder's dots sideways by OFFSETS_PX after Chart.js has placed them. */
    _offsetPlugin() {
        return {
            id: 'fpDotOffset',
            afterDatasetsUpdate(chart) {
                chart.data.datasets.forEach((ds, i) => {
                    const off = FlightPlotsList.OFFSETS_PX[ds.fpCyl] || 0;
                    for (const el of chart.getDatasetMeta(i).data) el.x += off;
                });
            },
        };
    }

    /** The solid zero line, and each maintenance entry as a thin vertical line with its label. */
    _maintPlugin() {
        const self = this;
        return {
            id: 'fpMaint',
            beforeDatasetsDraw(chart) {
                const L = FlightPlotsList;
                const { ctx, chartArea: a, scales: { x, y } } = chart;
                if (!a || !x || !y) return;
                ctx.save();
                const y0 = y.getPixelForValue(0);
                ctx.strokeStyle = L.INK; ctx.lineWidth = 1.25;
                ctx.beginPath(); ctx.moveTo(a.left, y0); ctx.lineTo(a.right, y0); ctx.stroke();

                ctx.font = L.LABEL_FONT;
                const items = [];
                for (const e of self._maintenance) {
                    const ms = Date.parse(e.date);   // 'YYYY-MM-DD' parses as UTC midnight
                    if (!Number.isFinite(ms)) continue;
                    const px = x.getPixelForValue(ms);
                    if (!(px >= a.left && px <= a.right)) continue;
                    const w = ctx.measureText(e.text).width;
                    // right-aligned left of its line; flipped to the right when it would leave the chart
                    const right = px - 5 - w >= a.left;
                    items.push({ px, text: e.text, right,
                        left: right ? px - 5 - w : px + 5, rightEdge: right ? px - 5 : px + 5 + w });
                }
                items.sort((p, q) => p.left - q.left);
                const rows = L.labelRows(items.map((it) => ({ left: it.left, right: it.rightEdge })));
                items.forEach((it, k) => {
                    const ty = a.top + 11 + rows[k] * L.LABEL_ROW_PX;
                    ctx.strokeStyle = L.MUTED; ctx.lineWidth = 1;
                    ctx.beginPath(); ctx.moveTo(it.px, ty + 5); ctx.lineTo(it.px, a.bottom); ctx.stroke();
                    ctx.fillStyle = L.INK_2;
                    ctx.textAlign = it.right ? 'right' : 'left';
                    ctx.fillText(it.text, it.right ? it.px - 5 : it.px + 5, ty);   // canvas text: never parsed as markup
                });
                ctx.restore();
            },
        };
    }

    /** Nearest dot within HIT_PX of (px, py) in canvas pixels → its flight name, else null. */
    _dotAt(px, py) {
        const c = this._chart;
        if (!c || !c.scales || !c.scales.x || !c.scales.y) return null;
        let best = null, bestD = FlightPlotsList.HIT_PX * FlightPlotsList.HIT_PX;
        for (const p of this._pts) {
            const dx = c.scales.x.getPixelForValue(p.x) + FlightPlotsList.OFFSETS_PX[p.c] - px;
            const dy = c.scales.y.getPixelForValue(p.y) - py;
            const d = dx * dx + dy * dy;
            if (d <= bestD) { bestD = d; best = p.name; }
        }
        return best;
    }

    /**
     * wireTap, not raw pointer events: a dot tap opens the plot view under the finger, and wireTap's
     * shared guard keeps the browser's click after the touch from landing on a plot-view chip.
     */
    _wireTrendTap(canvas) {
        wireTap(canvas, (e) => {
            const p = e && e.changedTouches && e.changedTouches.length ? e.changedTouches[0] : e;
            if (!p || !Number.isFinite(p.clientX) || !Number.isFinite(p.clientY)) return;
            const r = canvas.getBoundingClientRect();
            const name = this._dotAt(p.clientX - r.left, p.clientY - r.top);
            if (name) this._onOpen(name);
        });
    }

    // ========== Pure helpers ==========

    /** y half-range and tick step: ±30 °F, widened in 15° steps to fit; the step doubles past ±60. */
    static yRange(maxAbs) {
        let lim = Math.max(FlightPlotsList.Y_MIN_LIMIT, Math.ceil((Number.isFinite(maxAbs) ? maxAbs : 0) / 15) * 15);
        const step = 15 * Math.ceil(lim / 60);
        lim = Math.ceil(lim / step) * step;
        return { lim, step };
    }

    /**
     * Label rows ({ left, right } pixel extents, any order; result in input order). Labels are
     * placed from the right: each goes in the first row where it ends before the labels already
     * there begin, so a label closer than its width to a later one steps down a row. Placing the
     * later label higher keeps it clear of the earlier entry's line, which starts under its own
     * (lower) label, as in the mockup.
     */
    static labelRows(items) {
        const order = items.map((_, i) => i).sort((a, b) => items[b].right - items[a].right);
        const starts = [];          // per row: left edge of the leftmost label placed so far
        const rows = new Array(items.length);
        for (const i of order) {
            const it = items[i];
            let r = starts.findIndex((start) => it.right + 4 <= start);
            if (r < 0) { r = starts.length; starts.push(it.left); } else starts[r] = it.left;
            rows[i] = r;
        }
        return rows;
    }

    /** UTC month starts in [min, max] for spans of 60 days or more (thinned past 12), else 7-day steps. */
    static dateTicks(min, max) {
        const DAY = FlightPlotsList.DAY_MS;
        if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return [];
        const out = [];
        if (max - min >= 60 * DAY) {
            const d = new Date(min);
            const y = d.getUTCFullYear(), m0 = d.getUTCMonth();
            const months = [];
            for (let k = 0; ; k++) {
                const t = Date.UTC(y, m0 + k, 1);   // Date.UTC rolls months past 11 into the next year
                if (t > max) break;
                if (t >= min) months.push(t);
            }
            const every = Math.max(1, Math.ceil(months.length / 12));
            months.forEach((t, i) => { if (i % every === 0) out.push(t); });
            return out;
        }
        const step = (max - min) > 21 * DAY ? 7 * DAY : (max - min) > 7 * DAY ? 2 * DAY : DAY;
        for (let t = Math.ceil(min / DAY) * DAY; t <= max; t += step) out.push(t);
        return out;
    }

    /** "Mar" (or "Dec 2025") for a monthly tick; "7 Dec" (or "7 Dec 2025") for a day tick. */
    static dateLabel(ms, monthly, nowYear) {
        const d = new Date(ms);
        const y = d.getUTCFullYear();
        const yr = y !== nowYear ? ' ' + y : '';
        const mon = FlightPlotsList.MONTHS[d.getUTCMonth()];
        return monthly ? mon + yr : d.getUTCDate() + ' ' + mon + yr;
    }

    /** ['7 Dec' (+ ' 2025' when not nowYear), 'Mon'] for 'YYYY-MM-DD'. */
    static dayParts(date, nowYear) {
        const ms = Date.parse(date);
        const d = new Date(ms);
        return [FlightPlotsList.dateLabel(ms, false, nowYear), FlightPlotsList.WEEKDAYS[d.getUTCDay()]];
    }

    /** h:mm, minutes rounded. */
    static formatDuration(ms) {
        const min = Math.max(0, Math.round(ms / 60000));
        return Math.floor(min / 60) + ':' + String(min % 60).padStart(2, '0');
    }
}
