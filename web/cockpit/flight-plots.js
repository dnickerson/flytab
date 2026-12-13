/**
 * FlyTab — Flight Data page.
 * List view (FlightPlotsList): a trend of each flight's cruise CHT/EGT against the engine's
 * learned normal over a sortable table of recorded flights. The page owns the per-recording cache
 * (FlightNormalStore/FlightNormalCache), fits the normal and recounts the marks, and hands each
 * stage's result to the list.
 * Plot view: up to 4 stacked Chart.js charts that share one time axis (synced zoom / pan / readout).
 * Nothing loads until the page is opened; hide() stops the cache work, destroys every chart and
 * drops the data. File names and contents are untrusted: everything file-derived is set with
 * textContent.
 */
class FlightPlots {
    static BASE_URL = 'http://localhost:9090/flights/';
    static NAME_RE = /^[A-Za-z0-9_-]+\.csv$/;
    /** Aliases: the patterns live on FlightPlotsData (loaded first) so FlightNormalCache shares them. */
    static RECORDING_RE = FlightPlotsData.RECORDING_RE;
    static TRAFFIC_RE = FlightPlotsData.TRAFFIC_RE;
    static GROUP_ORDER = ['Engine temps', 'Engine', 'Pressures', 'Electrical', 'Fuel', 'GPS', 'ML', 'Other'];
    static TAP_SLOP_PX = 10;
    /** Fixed y-axis width (px) on every chart, so stacked charts' time axes line up. */
    static Y_AXIS_WIDTH = 56;
    /** Chart.js can't read CSS variables: --text-primary and --accent as hex (CLAUDE.md Chart.js table). */
    static TEXT_COLOR = '#1a1a2e';
    static READOUT_LINE_COLOR = '#0066cc';
    /** Axis and legend text: the 14 px label size of the type scale, bold for sunlight. */
    static AXIS_FONT = { size: 14, weight: 700 };
    /** Visible pages that hide the Leaflet controls while open (each restores them itself on close). */
    static CONTROL_HIDING_PAGES = '.logbook-page.visible, .config-editor-page.visible, .data-status-page.visible, .checklist-page.visible';
    static FETCH_TIMEOUT_MS = 15000;
    /** IndexedDB open/delete can hang (CLAUDE.md "IDB transaction hang"): give up and run without the cache. */
    static STORE_TIMEOUT_MS = 10000;

    constructor() {
        this._layout = FlightPlotsData.loadLayout();   // the user's layout; what gets saved
        this._data = null;                             // { times, columns, plottable }
        this._bounds = null;
        this._range = null;
        this._charts = [];
        this._blocks = [];
        this._readoutT = null;
        this._name = null;
        this._listed = new Map();                      // name -> size_bytes from the last listing
        this._listing = null;                          // listed entries (eligible names only)
        this._token = 0;                               // bumped by open()/hide(): stale loads are dropped
        this._listToken = 0;                           // bumped by show()/open()/hide(): stops the cache work
        this._store = null;                            // FlightNormalStore, or null when running without the cache
        this._storeReady = null;                       // promise of the above (one open attempt at a time)
        this._cache = null;                            // FlightNormalCache over _store
        this._records = [];                            // cache records of the listed files
        this._model = null;                            // the fitted normal, or null
        this._modelInfo = null;                        // FlightNormalCache.model() result; null until fitted
        this._syncing = null;                          // the running cache pipeline: only one at a time
        this._maintenance = [];
        this._buildDOM();
    }

    // ========== Public ==========

    _setMapControlsVisible(visible) {
        document.querySelectorAll('.leaflet-control-container')
            .forEach(c => { c.style.display = visible ? '' : 'none'; });
    }

    _makeVisible() {
        this._el.classList.add('visible');
        this._setMapControlsVisible(false);   // Leaflet controls (z-index 1000) would draw over the page
    }

    show() {
        this._makeVisible();
        this._token++;                         // drop a pending open()
        this._closePicker();
        this._destroyCharts();
        this._data = null;
        this._chartsEl.textContent = '';
        this._showView('list');
        return this._loadList();
    }

    async open(name) {
        this._makeVisible();
        const tok = ++this._token;
        this._listToken++;                     // stop the list's cache work: this file is wanted now
        this._closeMaintenance();
        this._closePicker();
        this._destroyCharts();
        this._data = null;
        this._name = null;
        if (typeof name !== 'string' || !FlightPlots.NAME_RE.test(name)) {
            this._showMessage('Couldn\'t open ' + String(name));
            return;
        }
        const maxMb = Math.round(FlightPlotsData.MAX_BYTES / 1048576);
        const tooBig = () => this._showMessage(name + ' is too large to open (limit ' + maxMb + ' MB)');
        const listed = this._listed.get(name);
        if (Number.isFinite(listed) && listed > FlightPlotsData.MAX_BYTES) { tooBig(); return; }

        this._showMessage('Loading ' + name + '…', false);
        let text;
        try {
            text = await this._fetchText(name);
        } catch (e) {
            if (tok === this._token) {
                if (e && e.code === 'too-big') tooBig();
                else this._showMessage('Couldn\'t open ' + name);
            }
            return;
        }
        if (tok !== this._token) return;
        let data;
        try {
            data = FlightPlotsData.parseCsv(text);
        } catch (e) {
            this._showMessage('Couldn\'t plot ' + name + ': ' + (e && e.message ? e.message : 'unreadable'));
            return;
        }
        text = null;
        this._data = data;
        this._name = name;
        this._layout = FlightPlotsData.loadLayout();
        const t = data.times;
        this._bounds = { min: t[0], max: t[t.length - 1] };
        this._range = { min: this._bounds.min, max: this._bounds.max };
        this._readoutT = null;
        this._titleEl.textContent = name.replace(/\.csv$/, '') + '  '
            + FlightPlotsData.formatZulu(this._bounds.min).slice(0, 5) + '–'
            + FlightPlotsData.formatZulu(this._bounds.max).slice(0, 5) + 'Z';
        this._readoutEl.textContent = this._idleReadout();
        this._showView('plot');
        this._renderAll();
    }

    hide() {
        if (!this._el.classList.contains('visible')) return;   // not open: leave the map controls to whoever hid them
        this._token++;
        this._listToken++;                     // the cache pipeline stops before its next file
        this._closeMaintenance();
        this._list.clear();
        this._list.setProgress(null);
        this._records = [];                    // the stored records come back from IndexedDB on the next show()
        this._model = null;
        this._modelInfo = null;
        this._closePicker();
        this._destroyCharts();
        this._data = null;
        this._bounds = null;
        this._range = null;
        this._readoutT = null;
        this._name = null;
        this._chartsEl.textContent = '';
        this._el.classList.remove('visible');
        // Another page that hides the map controls may still be open (e.g. the logbook behind PLOT ENGINE DATA).
        const other = [...document.querySelectorAll(FlightPlots.CONTROL_HIDING_PAGES)].some(e => e !== this._el);
        if (!other) this._setMapControlsVisible(true);
    }

    /**
     * Text of one flight file from the flights server. Throws on a bad name, an HTTP error or a
     * timeout; an Error with code 'too-big' when the Content-Length or the text exceeds MAX_BYTES
     * (the body is cancelled unread when the length is known). Shared by open() and the cache.
     */
    async _fetchText(name) {
        if (typeof name !== 'string' || !FlightPlots.NAME_RE.test(name)) throw new Error('bad name');
        const tooBig = () => { const e = new Error('too large'); e.code = 'too-big'; return e; };
        const resp = await fetch(FlightPlots.BASE_URL + encodeURIComponent(name),
            { signal: AbortSignal.timeout(FlightPlots.FETCH_TIMEOUT_MS) });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const len = Number(resp.headers && resp.headers.get && resp.headers.get('Content-Length'));
        if (len > FlightPlotsData.MAX_BYTES) {
            try { if (resp.body && resp.body.cancel) resp.body.cancel(); } catch { /* ignore */ }
            throw tooBig();
        }
        const text = await resp.text();
        if (typeof text !== 'string') throw new Error('not text');
        if (text.length > FlightPlotsData.MAX_BYTES) throw tooBig();
        return text;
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
        const el = this._el = this._el_('div', 'logbook-page fp-page');
        const header = this._el_('div', 'logbook-header');
        this._titleEl = this._el_('span', 'logbook-title fp-title', 'Flight data');
        // Plot controls live in the title bar (compact layout for landscape, Dana 2026-12-10).
        this._toolsEl = this._el_('div', 'fp-tools');
        this._toolsEl.append(
            this._button('logbook-btn fp-back', 'Back', () => this._backToList()),
            this._button('logbook-btn fp-zoom-in', '+', () => this._zoomButton(0.5)),
            this._button('logbook-btn fp-zoom-out', '–', () => this._zoomButton(2)),
            this._button('logbook-btn fp-reset', 'Reset', () => this._reset()));
        const actions = this._el_('div', 'logbook-header-actions');
        this._addChartBtn = this._button('logbook-btn fp-add-chart', '+ Add chart', () => this._addChart());
        // wireIsolatedTap cancels the browser's click after the touch: the page is gone by then, and the
        // click would land on the page underneath (the logbook's own ✕ sits at the same spot and closes on click).
        const close = this._el_('button', 'btn-close logbook-close fp-close', '✕');
        close.type = 'button';
        wireIsolatedTap(close, () => this.hide());
        this._listEl = this._el_('div', 'fp-list');
        this._list = new FlightPlotsList(this._listEl, {
            onOpen: (name) => this.open(name),
            onMaintenance: () => this._openMaintenance(),
        });
        actions.append(this._list.maintenanceButton, this._addChartBtn, close);
        header.append(this._toolsEl, this._titleEl, actions);

        this._msgEl = this._el_('div', 'fp-msg-view');
        this._msgTextEl = this._el_('div', 'logbook-empty fp-message');
        this._msgBackEl = this._button('logbook-btn fp-back', 'Back', () => this._backToList());
        this._msgEl.append(this._msgTextEl, this._msgBackEl);

        this._plotEl = this._el_('div', 'fp-plot');
        this._readoutEl = this._el_('div', 'fp-readout');
        this._chartsEl = this._el_('div', 'fp-charts');
        this._plotEl.append(this._readoutEl, this._chartsEl);
        this._wireGestures(this._chartsEl);

        el.append(header, this._listEl, this._msgEl, this._plotEl);
        document.body.appendChild(el);
        this._showView('list');
    }

    _showView(view) {
        this._listEl.style.display = view === 'list' ? '' : 'none';
        this._msgEl.style.display = view === 'message' ? '' : 'none';
        this._plotEl.style.display = view === 'plot' ? '' : 'none';
        this._toolsEl.style.display = view === 'plot' ? '' : 'none';
        this._addChartBtn.style.display = view === 'plot' ? '' : 'none';
        this._list.maintenanceButton.style.display = view === 'list' ? '' : 'none';
        if (view !== 'plot') this._titleEl.textContent = 'Flight data';
    }

    _showMessage(text, withBack = true) {
        this._msgTextEl.textContent = text;
        this._msgBackEl.style.display = withBack ? '' : 'none';
        this._showView('message');
    }

    _backToList() {
        this._token++;
        this._closePicker();
        this._destroyCharts();
        this._data = null;
        this._chartsEl.textContent = '';
        this._showView('list');
        return this._loadList();
    }

    // ========== List ==========
    // Ruling 3: render at once from the listing and the stored records, then sync (with progress),
    // then fit the normal, then recount the marks, re-rendering after each stage. Every stage stops
    // when hide() or open() bumps _listToken; only one pipeline runs at a time.

    _recordingName() {
        const rec = window.app && window.app.flightRecorder;
        return rec && rec.recording ? rec.fileName : null;
    }

    /** Listing entries the list may show: recordings only, no traffic logs, not the file being recorded. */
    _eligible(items) {
        const skip = this._recordingName();
        return items.filter((it) => it && typeof it.name === 'string' && FlightPlots.RECORDING_RE.test(it.name)
            && !FlightPlots.TRAFFIC_RE.test(it.name) && it.name !== skip);
    }

    _maintSeed() {
        return (typeof CockpitConfig !== 'undefined' && CockpitConfig.aircraft) ? CockpitConfig.aircraft('maintenance_log') : undefined;
    }

    _renderList() {
        this._list.render(this._listing || [], this._records, this._modelInfo, this._maintenance);
    }

    async _loadList() {
        const tok = ++this._listToken;
        const live = () => tok === this._listToken;
        this._maintenance = FlightMaintenanceLog.load(this._maintSeed());
        if (this._listing) this._renderList();
        else this._list.setMessage('Loading…');
        let items;
        try {
            const resp = await fetch(FlightPlots.BASE_URL + 'list', { signal: AbortSignal.timeout(FlightPlots.FETCH_TIMEOUT_MS) });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            items = await resp.json();
            if (!Array.isArray(items)) throw new Error('bad list');
        } catch {
            if (live()) this._list.setMessage('Couldn\'t load the flight list');
            return;                                      // never sync without a listing: it would empty the cache
        }
        if (!live()) return;
        this._listing = this._eligible(items);
        this._listed = new Map(this._listing.map((it) => [it.name, it.size_bytes]));
        this._renderList();
        while (this._syncing) {                          // one pipeline at a time: let a cancelled one finish
            try { await this._syncing; } catch { /* its own failure */ }
            if (!live()) return;
        }
        const run = this._runCache(items, live);
        this._syncing = run;
        try { await run; } finally { if (this._syncing === run) this._syncing = null; }
    }

    async _runCache(items, live) {
        const store = await this._openStore();
        if (!live()) return;
        if (!store) {
            this._records = [];
            this._model = null;
            this._modelInfo = { model: null, airborne: 0, reason: 'nocache' };
            this._renderList();
            return;
        }
        try {
            this._records = await store.getAll();
            if (!live()) return;
            this._renderList();
            const records = await this._cache.sync(items, {
                skipName: this._recordingName(),
                onProgress: (done, total) => { if (live()) this._list.setProgress(done, total); },
                isCancelled: () => !live(),
            });
            if (!live()) return;
            this._list.setProgress(null);
            this._records = records;
            const info = FlightNormalCache.model(records);
            this._model = info.model;
            this._modelInfo = info;
            this._renderList();                          // marks of an older model show greyed
            await this._cache.recount(records, info.model, EngineLimits.limits(), () => !live());
            if (!live()) return;
            this._renderList();
        } catch {
            // The store failed mid-way (closed by another version, quota, …): drop it and carry on without it.
            this._dropStore();
            if (!live()) return;
            this._list.setProgress(null);
            this._model = null;
            this._modelInfo = { model: null, airborne: 0, reason: 'nocache' };
            this._renderList();
        }
    }

    _openStore() {
        if (!this._storeReady) {
            this._storeReady = this._tryOpenStore().then((store) => {
                if (!store) this._storeReady = null;     // try again on the next show()
                return store;
            });
        }
        return this._storeReady;
    }

    _withTimeout(promise, what) {
        let t;
        const timeout = new Promise((_, reject) => {
            t = setTimeout(() => reject(new Error(what + ' timed out')), FlightPlots.STORE_TIMEOUT_MS);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
    }

    /**
     * Ruling 2: a VersionError (an older APK installed over a newer one) deletes the database and
     * tries once more; any other failure, or a second one, runs without the cache (null).
     */
    async _tryOpenStore() {
        if (typeof FlightNormalStore === 'undefined') return null;
        const attempt = async () => {
            const store = new FlightNormalStore();
            await this._withTimeout(store.open(), 'IndexedDB open');
            return store;
        };
        let store = null;
        try {
            store = await attempt();
        } catch (e) {
            if (!(e && e.name === 'VersionError')) return null;
            try {
                await this._withTimeout(new Promise((resolve, reject) => {
                    const req = indexedDB.deleteDatabase(FlightNormalStore.DB_NAME);
                    req.onsuccess = () => resolve();
                    req.onerror = () => reject(req.error || new Error('IndexedDB delete failed'));
                }), 'IndexedDB delete');
                store = await attempt();
            } catch {
                return null;
            }
        }
        this._store = store;
        this._cache = new FlightNormalCache(store, (n) => this._fetchText(n));
        return store;
    }

    _dropStore() {
        try { if (this._store) this._store.close(); } catch { /* already closed */ }
        this._store = null;
        this._cache = null;
        this._storeReady = null;
    }

    // ========== Maintenance log ==========

    _openMaintenance() {
        this._closeMaintenance();
        const view = this._maintEl = this._el_('div', 'fp-maint-view');
        const head = this._el_('div', 'fp-maint-head');
        head.append(this._el_('span', 'fp-maint-title', 'Maintenance log'),
            this._button('fp-maint-done', 'Done', () => this._closeMaintenance()));
        const body = this._el_('div', 'fp-maint-body');
        view.append(head, body);
        this._el.appendChild(view);
        this._maintEditor = new FlightMaintenanceEditor(body, {
            seed: this._maintSeed(),
            onChange: (list) => { this._maintenance = list; this._renderList(); },
        });
        this._maintEditor.open();
    }

    _closeMaintenance() {
        if (this._maintEditor) this._maintEditor.close();
        this._maintEditor = null;
        if (this._maintEl) this._maintEl.remove();
        this._maintEl = null;
    }

    // ========== Charts ==========

    _displayLayout() {
        return FlightPlotsData.forFile(this._layout, this._data.plottable);
    }

    _destroyCharts() {
        for (const c of this._charts) { try { c.destroy(); } catch { /* already gone */ } }
        this._charts = [];
        this._blocks = [];
    }

    /** Destroy and rebuild every chart block (chart count changed or file opened). */
    _renderAll() {
        this._destroyCharts();
        this._chartsEl.textContent = '';
        const n = this._layout.length;
        for (let i = 0; i < n; i++) {
            const block = this._buildBlock(i);
            this._blocks.push(block);
            this._chartsEl.appendChild(block);
        }
        for (let i = 0; i < n; i++) this._makeChart(i);
        this._syncControls();
    }

    /** Rebuild one chart block in place after its readings changed. */
    _renderChart(i) {
        const old = this._charts[i];
        if (old) { try { old.destroy(); } catch { /* ignore */ } }
        const block = this._buildBlock(i);
        this._chartsEl.replaceChild(block, this._blocks[i]);
        this._blocks[i] = block;
        this._charts[i] = null;
        this._makeChart(i);
        this._syncControls();
        this._refreshPicker();
        this._refreshReadout();
    }

    _syncControls() {
        this._addChartBtn.hidden = this._layout.length >= FlightPlotsData.MAX_CHARTS;
        for (const b of this._blocks) b.querySelector('.fp-remove-chart').hidden = this._layout.length <= 1;
    }

    _buildBlock(i) {
        const shown = this._displayLayout()[i];
        const block = this._el_('div', 'fp-block');
        const head = this._el_('div', 'fp-block-head');
        for (const side of ['left', 'right']) {
            const axis = this._el_('div', 'fp-axis fp-axis-' + side);
            axis.appendChild(this._el_('span', 'fp-axis-label', side === 'left' ? 'Left:' : 'Right:'));
            const yAxis = side === 'left' ? 'yLeft' : 'yRight';
            let other = 0;   // non-cylinder readings before this one on the axis (FlightPlotsData.color)
            for (const name of shown[side]) {
                const colour = FlightPlotsData.color(name, yAxis, FlightPlotsData.isCylinder(name) ? 0 : other++);
                // The chips are the chart's legend. Every line is solid (dashes looked jittery on
                // noisy data, Dana 2026-12-13); the "Right:" group tells which axis a reading uses.
                const chip = this._button('fp-chip', name, () => this._removeReading(i, side, name));
                // Inline hex on purpose: the chip must match its Chart.js line, and Chart.js can't
                // read CSS variables (CLAUDE.md Chart.js colours). The colours are fixed, not file data.
                chip.style.borderColor = colour;
                axis.appendChild(chip);
            }
            axis.appendChild(this._button('fp-add fp-add-' + side, '+', () => this._openPicker(i, side)));
            head.appendChild(axis);
        }
        head.appendChild(this._button('fp-remove-chart', '✕', () => this._removeChart(i)));
        const wrap = this._el_('div', 'fp-canvas-wrap');
        const canvas = this._el_('canvas', 'fp-canvas');
        wrap.appendChild(canvas);
        block.append(head, wrap);
        canvas.style.touchAction = 'none';   // the browser must not scroll or zoom the page under a chart gesture
        return block;
    }

    /** Points for one reading over the current range; fpLines refreshes them before every update. */
    _points(name, min, max, width) {
        return FlightPlotsData.linePoints(this._data.times, this._data.columns[name], min, max, width);
    }

    _datasets(names, axisId) {
        const width = this._chartsEl.clientWidth || 1000;
        let other = 0;
        return names.map(name => {
            const colour = FlightPlotsData.color(name, axisId, FlightPlotsData.isCylinder(name) ? 0 : other++);
            return {
                label: name, fpName: name, data: this._points(name, this._range.min, this._range.max, width), borderColor: colour, borderWidth: 2,
                pointRadius: 0, pointHoverRadius: 0, yAxisID: axisId, borderDash: []
            };
        });
    }

    _makeChart(i) {
        const shown = this._displayLayout()[i];
        const canvas = this._blocks[i].querySelector('canvas');
        const self = this;
        const readoutPlugin = {
            id: 'fpReadout',
            afterDraw(chart) {
                const t = self._readoutT;
                if (t == null || !chart.scales || !chart.scales.x || !chart.chartArea) return;
                const x = chart.scales.x.getPixelForValue(t);
                const a = chart.chartArea;
                if (!(x >= a.left && x <= a.right)) return;
                const ctx = chart.ctx;
                ctx.save();
                ctx.strokeStyle = FlightPlots.READOUT_LINE_COLOR;
                ctx.lineWidth = 2;
                ctx.beginPath(); ctx.moveTo(x, a.top); ctx.lineTo(x, a.bottom); ctx.stroke();
                ctx.restore();
            }
        };
        // Gap-aware min-max points for the visible range, at about one bucket per pixel. Runs on
        // every update (zoom, pan, resize), replacing Chart.js's decimation (see linePoints).
        const linesPlugin = {
            id: 'fpLines',
            beforeUpdate(chart) {
                if (!self._data) return;
                const x = chart.options.scales.x;
                for (const ds of chart.data.datasets) {
                    if (typeof ds.fpName === 'string') ds.data = self._points(ds.fpName, x.min, x.max, chart.width || 1000);
                }
            }
        };
        const fixWidth = (scale) => { scale.width = FlightPlots.Y_AXIS_WIDTH; };
        // Each y axis spans its readings over the whole flight. The visible points are always a
        // subset, so suggestedMin/Max fix the scale through zoom and pan, while Chart.js still
        // rounds it out to tidy tick values (Dana 2026-12-13: zooming must not re-fit the y axis).
        const yRange = (names) => {
            const e = FlightPlotsData.extent(this._data.columns, names);
            return e ? { suggestedMin: e.min, suggestedMax: e.max } : {};
        };
        this._charts[i] = new Chart(canvas, {
            type: 'line',
            data: { datasets: [...this._datasets(shown.left, 'yLeft'), ...this._datasets(shown.right, 'yRight')] },
            options: {
                animation: false, parsing: false, normalized: true, spanGaps: false,
                events: [],   // no Chart.js hover work per touch: FlyTab's pointer handlers do all input
                responsive: true, maintainAspectRatio: false,
                interaction: { mode: 'nearest', intersect: false },
                plugins: { tooltip: { enabled: false }, legend: { display: false } },   // the coloured chips above the chart are its legend
                scales: {
                    x: { type: 'linear', min: this._range.min, max: this._range.max,
                        afterBuildTicks: (scale) => {
                            scale.ticks = FlightPlotsData.timeTicks(scale.min, scale.max).map(value => ({ value }));
                        },
                        ticks: {
                            display: i === this._layout.length - 1,   // one shared time axis: labels under the bottom chart only
                            font: FlightPlots.AXIS_FONT, color: FlightPlots.TEXT_COLOR,
                            callback: (v, i, ticks) => FlightPlotsData.tickLabel(v,
                                ticks && ticks.length > 1 ? ticks[1].value - ticks[0].value : 1000)
                        } },
                    yLeft: { position: 'left', display: shown.left.length > 0, afterFit: fixWidth, ...yRange(shown.left),
                        ticks: { font: FlightPlots.AXIS_FONT, color: FlightPlots.TEXT_COLOR } },
                    yRight: { position: 'right', display: shown.right.length > 0, grid: { drawOnChartArea: false }, afterFit: fixWidth, ...yRange(shown.right),
                        ticks: { font: FlightPlots.AXIS_FONT, color: FlightPlots.TEXT_COLOR } }
                }
            },
            plugins: [linesPlugin, readoutPlugin]
        });
    }

    // ========== Layout edits ==========
    // Edits apply to the user's saved layout (this._layout), which can name readings the open
    // file lacks; those stay saved. Only names present in the file are shown (forFile).

    _save() { FlightPlotsData.saveLayout(this._layout); }

    _removeReading(i, side, name) {
        this._layout[i][side] = this._layout[i][side].filter(n => n !== name);
        this._save();
        this._renderChart(i);
    }

    _addReading(i, side, name) {
        const axis = this._layout[i][side];
        if (axis.includes(name)) return;
        axis.push(name);
        this._save();
        this._renderChart(i);
    }

    _addChart() {
        if (this._layout.length >= FlightPlotsData.MAX_CHARTS) return;
        this._layout.push({ left: [], right: [] });
        this._save();
        this._renderAll();
        this._refreshReadout();
    }

    _removeChart(i) {
        if (this._layout.length <= 1) return;
        this._layout.splice(i, 1);
        this._save();
        this._closePicker();
        this._renderAll();
        this._refreshReadout();
    }

    /** Readout text before a tap; names rows parseCsv left out for being out of time order. */
    _idleReadout() {
        const n = this._data ? this._data.dropped : 0;
        return 'Tap a chart to read values'
            + (n > 0 ? '  \u00b7  ' + n + (n === 1 ? ' row' : ' rows') + ' out of time order not shown' : '');
    }

    _refreshReadout() {
        if (this._readoutT != null) this._setReadout(this._readoutT);
    }

    // ========== Picker ==========

    _openPicker(i, side) {
        this._closePicker();
        this._picker = { i, side };
        const ov = this._pickerEl = this._el_('div', 'fp-picker');
        const head = this._el_('div', 'fp-picker-head');
        head.appendChild(this._el_('span', 'fp-picker-title', 'Chart ' + (i + 1) + ' – ' + (side === 'left' ? 'left' : 'right') + ' axis'));
        head.appendChild(this._button('logbook-btn fp-picker-done', 'Done', () => this._closePicker()));
        const body = this._el_('div', 'fp-picker-body');
        const groups = new Map();
        for (const name of this._data.plottable) {
            if (!FlightPlotsData.isSavableName(name)) continue;   // a longer name would make the layout unsavable
            const g = FlightPlotsData.group(name);
            if (!groups.has(g)) groups.set(g, []);
            groups.get(g).push(name);
        }
        const order = [...FlightPlots.GROUP_ORDER, ...[...groups.keys()].filter(g => !FlightPlots.GROUP_ORDER.includes(g))];
        for (const g of order) {
            if (!groups.has(g)) continue;
            body.appendChild(this._el_('div', 'fp-picker-group', g));
            for (const name of groups.get(g)) {
                body.appendChild(this._button('fp-picker-row', name, () => { if (this._picker && this._data) this._addReading(this._picker.i, this._picker.side, name); }));
            }
        }
        ov.append(head, body);
        this._el.appendChild(ov);
        this._refreshPicker();
    }

    _refreshPicker() {
        if (!this._pickerEl || !this._picker) return;
        const axis = (this._layout[this._picker.i] || { left: [], right: [] })[this._picker.side];
        for (const r of this._pickerEl.querySelectorAll('.fp-picker-row')) {
            r.classList.toggle('fp-picked', axis.includes(r.textContent));
        }
    }

    _closePicker() {
        if (this._pickerEl) this._pickerEl.remove();
        this._pickerEl = null;
        this._picker = null;
    }

    // ========== Shared range, readout, gestures ==========

    _setRange(r) {
        if (!this._data) return;
        this._range = FlightPlotsData.clamp(r, this._bounds);
        for (const c of this._charts) {
            if (!c) continue;
            c.options.scales.x.min = this._range.min;
            c.options.scales.x.max = this._range.max;
            c.update('none');
        }
    }

    _zoomButton(factor) {
        if (!this._data) return;
        const centre = (this._range.min + this._range.max) / 2;
        this._setRange(FlightPlotsData.zoom(this._range, factor, centre, this._bounds));
    }

    _reset() {
        if (!this._data) return;
        this._readoutT = null;
        this._readoutEl.textContent = this._idleReadout();
        this._setRange(this._bounds);
    }

    /** Move the readout line to the sample nearest ms on every chart and list every shown reading. */
    _setReadout(ms) {
        if (!this._data || !Number.isFinite(ms)) return;
        const { times, columns } = this._data;
        const idx = FlightPlotsData.indexAt(times, ms);
        if (idx < 0) return;
        this._readoutT = times[idx];
        const names = [];
        for (const c of this._displayLayout()) for (const n of [...c.left, ...c.right]) if (!names.includes(n)) names.push(n);
        let text = FlightPlotsData.formatZulu(times[idx]) + 'Z';
        for (const n of names) text += '  ' + n + ' ' + FlightPlotsData.formatValue(columns[n][idx]);
        this._readoutEl.textContent = text;
        for (const c of this._charts) if (c) c.update('none');
    }

    /**
     * Zoom, pan and tap for every chart, wired once on the charts container. Fingers are tracked
     * across all charts, so a pinch with one finger on each of two stacked charts zooms instead
     * of acting as two drags. The x axes line up (fixed y-axis width), so any chart's x scale
     * converts a finger's position; the first finger's chart is used.
     */
    _wireGestures(container) {
        const ptrs = new Map();   // pointerId -> { x, y, canvas }
        let g = null;
        const chartOf = (canvas) => {
            const i = this._blocks.indexOf(canvas && canvas.closest('.fp-block'));
            return i >= 0 ? this._charts[i] : null;
        };
        const leftOf = (canvas) => canvas.getBoundingClientRect().left;
        container.addEventListener('pointerdown', (e) => {
            const canvas = e.target && e.target.closest ? e.target.closest('canvas.fp-canvas') : null;
            if (!canvas) return;   // chips, buttons: their own taps
            ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY, canvas });
            try { canvas.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
            if (ptrs.size === 1) g = { canvas, startX: e.clientX, startY: e.clientY, lastX: e.clientX, panning: false, multi: false, lastDist: 0 };
            else if (g) {
                g.multi = true;
                const [a, b] = [...ptrs.values()];
                g.lastDist = Math.max(1, Math.abs(a.x - b.x));
            }
        });
        container.addEventListener('pointermove', (e) => {
            const p = ptrs.get(e.pointerId);
            if (!p || !g || !this._data) return;
            const chart = chartOf(g.canvas);
            if (!chart || !chart.scales || !chart.scales.x) return;
            p.x = e.clientX; p.y = e.clientY;
            const sx = chart.scales.x;
            const left = leftOf(g.canvas);
            if (ptrs.size >= 2) {
                const [a, b] = [...ptrs.values()];
                const d = Math.max(1, Math.abs(a.x - b.x));
                const centre = sx.getValueForPixel((a.x + b.x) / 2 - left);
                if (g.lastDist > 0 && Number.isFinite(centre)) {
                    this._setRange(FlightPlotsData.zoom(this._range, g.lastDist / d, centre, this._bounds));
                }
                g.lastDist = d;
                return;
            }
            if (!g.panning && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) > FlightPlots.TAP_SLOP_PX) g.panning = true;
            if (g.panning) {
                const delta = sx.getValueForPixel(g.lastX - left) - sx.getValueForPixel(e.clientX - left);
                g.lastX = e.clientX;
                if (Number.isFinite(delta)) this._setRange(FlightPlotsData.pan(this._range, delta, this._bounds));
            }
        });
        const end = (e, cancelled) => {
            const p = ptrs.get(e.pointerId);
            if (!p) return;
            ptrs.delete(e.pointerId);
            try { p.canvas.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
            if (ptrs.size === 0) {
                const tap = g && !cancelled && !g.panning && !g.multi;
                g = null;
                const chart = chartOf(p.canvas);
                const a = chart && chart.chartArea;
                const r = p.canvas.getBoundingClientRect();
                const x = e.clientX - r.left, y = e.clientY - r.top;
                const inside = a && x >= a.left && x <= a.right && y >= a.top && y <= a.bottom;
                if (tap && inside && chart.scales && chart.scales.x) this._setReadout(chart.scales.x.getValueForPixel(x));
            } else if (g) {
                const rest = [...ptrs.values()][0];
                g.canvas = rest.canvas;
                g.startX = g.lastX = rest.x; g.startY = rest.y; g.panning = false; g.multi = true;
            }
        };
        container.addEventListener('pointerup', (e) => end(e, false));
        container.addEventListener('pointercancel', (e) => end(e, true));
    }
}
