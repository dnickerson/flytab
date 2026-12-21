/**
 * FlyTab — Flight Data page.
 * List view (FlightPlotsList): a trend of each flight's cruise CHT/EGT against the engine's
 * learned normal over a sortable table of recorded flights. The page owns the per-recording cache
 * (FlightNormalStore/FlightNormalCache), fits the normal and recounts the marks, and hands each
 * stage's result to the list.
 * Plot view: a title bar (route, date, times, duration; − | + | Whole flight; Edit charts), the
 * overview strip (FlightPlotsOverview: phases, altitude, attention marks, the zoom frame) and up to
 * 4 stacked Chart.js lanes that share one time axis (synced zoom / pan / cursor). Each lane header
 * holds the chart's name, its legend keys (which read the values at the cursor) and, on charts
 * with CHTs or EGTs, Actual | vs normal. Edit charts swaps the keys for the editing controls.
 * Attention marks are shaded across every lane.
 * Nothing loads until the page is opened; hide() stops the cache work, destroys every chart and
 * drops the data. File names and contents are untrusted: everything file-derived is set with
 * textContent.
 */
class FlightPlots {
    static BASE_URL = 'http://localhost:9090/flights/';
    static NAME_RE = /^[A-Za-z0-9_-]+\.csv$/;
    /** Aliases: the patterns live on FlightPlotsData (loaded first) so FlightNormalCache shares them. */
    static RECORDING_RE = FlightPlotsData.RECORDING_RE;
    static NOT_RECORDING_RE = FlightPlotsData.NOT_RECORDING_RE;
    static GROUP_ORDER = ['Engine temps', 'Engine', 'Pressures', 'Electrical', 'Fuel', 'GPS', 'ML', 'Other'];
    static TAP_SLOP_PX = 10;
    /** Fixed y-axis width (px) on both sides of every lane, so the stacked time axes line up. */
    static Y_AXIS_WIDTH = 58;
    /** Chart.js can't read CSS variables: the .fp-page custom properties as hex (the style test checks). */
    static COLORS = { ink: '#15181d', ink2: '#434b57', muted: '#5f6875', grid: '#edf0f3', amber: '#f2a600' };
    /** Axis ticks: 12/500 (spec "The look"). */
    static TICK_FONT = { family: 'Roboto, sans-serif', size: 12, weight: 500 };
    static LINE_WIDTH = 1.75;
    /** Attention shading: amber at 13 % opacity. */
    static SHADE_ALPHA = 0.13;
    /** vs normal gap band labels (R20): ticks' size and weight, inset from the band's left edge. */
    static BAND_FONT = '500 12px Roboto, sans-serif';
    static BAND_PAD_PX = 6;
    /** Chart label for a recorded event code (FlightRecorder.EVENT_CODES). */
    static EVENT_LABELS = { runup_start: 'RUN-UP', runup_end: 'RUN-UP END', mag_L: 'L', mag_R: 'R', mag_BOTH: 'BOTH' };
    /** A cell can hold several codes joined with '|' (marks tapped within one row): each is mapped, joined with ' · '; unknown text is cut to 12 characters. */
    static eventLabel(text) {
        return String(text).split('|').map((part) => {
            const s = part.trim();
            return Object.prototype.hasOwnProperty.call(FlightPlots.EVENT_LABELS, s) ? FlightPlots.EVENT_LABELS[s] : s.slice(0, 12).trimEnd();
        }).filter(Boolean).join(' · ');
    }
    /** Actual lines are a trailing average over this window unless smoothing is 'raw'. */
    static SMOOTH_MS = 30000;
    /** A vs normal axis with no residual at all (or a flat one) spans ±this many °F around 0. */
    static FLAT_NORMAL_SPAN = 10;
    /** Visible pages that hide the Leaflet controls while open (each restores them itself on close). */
    static CONTROL_HIDING_PAGES = '.logbook-page.visible, .config-editor-page.visible, .data-status-page.visible, .checklist-page.visible';
    static FETCH_TIMEOUT_MS = 15000;
    /** IndexedDB open/delete can hang (CLAUDE.md "IDB transaction hang"): give up and run without the cache. */
    static STORE_TIMEOUT_MS = 10000;
    static REASON_NO_GPS = 'No GPS position in this recording';
    static REASON_BLOCKED = 'Not available during a flight';
    static REASON_ENGINE = 'Not available with the engine running';
    static REASON_SAVING = 'Saving the last flight \u2014 try again in a moment';
    /** CockpitMap.debriefBlocked() codes; any other truthy code reads as REASON_BLOCKED. */
    static BLOCK_REASONS = { engine: FlightPlots.REASON_ENGINE, saving: FlightPlots.REASON_SAVING };
    static PINCH_MIN_PX = 40;                         // horizontal finger gap below this counts as this

    constructor() {
        this._layout = FlightPlotsData.loadLayout();   // the user's layout; what gets saved
        this._data = null;                             // { times, columns, plottable }
        this._bounds = null;
        this._range = null;
        this._charts = [];
        this._blocks = [];
        this._keyEls = [];                             // per lane: [{ name, side, val, unit, key }] legend key elements
        this._readoutT = null;                         // the cursor's time; null before the first tap
        this._marks = [];                              // attention marks of the open flight (shading)
        this._events = [];                             // [{ t, text }] run-up / magneto events of the open flight
        this._resid = null;                            // { model, data, cols }: vs normal series of the open flight
        this._smooth = null;                           // { data, half, cols }: 30 s averages of the open flight
        this._chartsModel = null;                      // the model the lanes were drawn with
        this._editing = false;                         // Edit charts mode
        this._smoothing = FlightPlotsData.loadSmoothing();
        this._name = null;
        this._listed = new Map();                      // name -> size_bytes from the last listing
        this._listing = null;                          // listed entries (eligible names only)
        this._listError = null;                        // "Couldn't load the flight list" until a listing loads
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
        this._overview = null;                         // FlightPlotsOverview of the open flight
        this._marksDone = Promise.resolve();           // the open flight's mark computation (tests await it)
        this._replay = null;                           // FlightReplay, made on the first Map tap
        this._awayEls = [];                            // pages hidden (.debrief-away) while the map replay shows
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
        this._endReplay();
        this._makeVisible();
        this._token++;                         // drop a pending open()
        this._closePicker();
        this._destroyCharts();
        this._dropOverview();
        this._dropFlightData();
        this._chartsEl.textContent = '';
        this._showView('list');
        return this._loadList();
    }

    async open(name) {
        this._endReplay();
        this._makeVisible();
        const tok = ++this._token;
        this._listToken++;                     // stop the list's cache work: this file is wanted now
        this._closeMaintenance();
        this._closePicker();
        this._destroyCharts();
        this._dropOverview();
        this._dropFlightData();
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
        const textLength = text.length;
        text = null;
        this._data = data;
        this._name = name;
        this._layout = FlightPlotsData.loadLayout();
        this._smoothing = FlightPlotsData.loadSmoothing();
        const t = data.times;
        this._bounds = { min: t[0], max: t[t.length - 1] };
        this._range = { min: this._bounds.min, max: this._bounds.max };
        this._readoutT = null;
        this._showView('plot');
        this._refreshViewSwitch();
        this._setTitle(name, this._bounds);
        this._setNote(data.dropped);
        this._buildOverview(data);
        this._renderAll();
        // Marks come after the first draw (ruling 1): the strip shows phases and altitude at once.
        const size = Number.isFinite(this._listed.get(name)) ? this._listed.get(name) : textLength;
        this._marksDone = this._loadMarks(tok, name, size, data);
    }

    hide() {
        this._endReplay();
        if (!this._el.classList.contains('visible')) return;   // not open: leave the map controls to whoever hid them
        this._token++;
        this._listToken++;                     // the cache pipeline stops before its next file
        this._closeMaintenance();
        this._list.clear();
        this._list.setProgress(null);
        this._records = [];                    // the stored records come back from IndexedDB on the next show()
        this._model = null;
        this._modelInfo = null;
        this._closeStoreWhenIdle();            // the connection closes with the page; show() reopens it (cheap)
        this._closePicker();
        this._destroyCharts();
        this._dropOverview();
        this._dropFlightData();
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
        // Plot view title bar (mockup flight.png): ‹ Flights, the route, its date, times and
        // duration as spaced groups, − | + | Whole flight, Edit charts, ✕. In Edit charts mode
        // Raw | 30 s average and + Add chart appear, and Edit charts reads Done.
        this._flightsBtn = this._button('fp-flights', '\u2039 Flights', () => this._backToList());
        const titleWrap = this._el_('div', 'fp-titlebar-title');
        this._titleEl = this._el_('span', 'logbook-title fp-title', 'Flight data');
        this._metaEl = this._el_('div', 'fp-meta');
        titleWrap.append(this._titleEl, this._metaEl);
        this._toolsEl = this._el_('div', 'fp-tools');   // shown with a plot only
        const seg = this._el_('div', 'fp-zoom-seg');
        const zoomOut = this._button('fp-zoom-out', '\u2212', () => this._zoomButton(2));
        const zoomIn = this._button('fp-zoom-in', '+', () => this._zoomButton(0.5));
        zoomOut.setAttribute('aria-label', 'Zoom out');
        zoomIn.setAttribute('aria-label', 'Zoom in');
        seg.append(zoomOut, zoomIn, this._button('fp-whole', 'Whole flight', () => this._reset()));
        this._smoothEl = this._el_('div', 'fp-smooth');
        this._smoothEl.setAttribute('aria-label', 'Lines');
        this._smoothRawBtn = this._button('fp-smooth-raw', 'Raw', () => this._setSmoothing('raw'));
        this._smoothAvgBtn = this._button('fp-smooth-avg', '30 s average', () => this._setSmoothing('smooth'));
        this._smoothEl.append(this._smoothRawBtn, this._smoothAvgBtn);
        this._addChartBtn = this._button('fp-add-chart', '+ Add chart', () => this._addChart());
        this._editBtn = this._button('fp-edit-charts', 'Edit charts', () => this._setEditing(!this._editing));
        this._editBtn.setAttribute('aria-pressed', 'false');
        this._toolsEl.append(seg, this._smoothEl, this._addChartBtn, this._editBtn);
        // Map | Engine: the same flight on the live map (replay) or as engine plots. Plot view only.
        this._viewSegEl = this._el_('div', 'fp-view-seg');
        this._viewSegEl.setAttribute('aria-label', 'View');
        this._viewMapBtn = this._button('fp-view-map', 'Map', () => this._openMap());
        this._viewEngineBtn = this._button('fp-view-engine', 'Engine', () => {});   // already on the engine view
        this._viewEngineBtn.setAttribute('aria-pressed', 'true');
        this._viewMapBtn.setAttribute('aria-pressed', 'false');
        this._viewSegEl.append(this._viewMapBtn, this._viewEngineBtn);
        this._reasonEl = this._el_('div', 'fp-view-reason');   // why Map is unavailable, under the title bar
        this._reasonEl.style.display = 'none';
        const actions = this._el_('div', 'logbook-header-actions');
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
        actions.append(this._list.maintenanceButton, close);
        header.append(this._flightsBtn, titleWrap, this._viewSegEl, this._toolsEl, actions);

        this._msgEl = this._el_('div', 'fp-msg-view');
        this._msgTextEl = this._el_('div', 'logbook-empty fp-message');
        this._msgBackEl = this._button('logbook-btn fp-back', 'Back', () => this._backToList());
        this._msgEl.append(this._msgTextEl, this._msgBackEl);

        this._plotEl = this._el_('div', 'fp-plot');
        this._noteEl = this._el_('div', 'fp-note');            // rows left out, under the title bar
        this._overviewEl = this._el_('div', 'fp-over-slot');   // FlightPlotsOverview goes here
        this._chartsEl = this._el_('div', 'fp-charts');        // the lanes; their keys are the readout
        this._plotEl.append(this._noteEl, this._overviewEl, this._chartsEl);
        this._setNote(0);
        this._wireGestures(this._chartsEl);

        el.append(header, this._reasonEl, this._listEl, this._msgEl, this._plotEl);
        document.body.appendChild(el);
        this._showView('list');
    }

    // ========== Map / Engine switch (flight replay) ==========

    _cockpitMap() { return (window.app && window.app.cockpitMap) || null; }

    /** Why Map cannot open now, or null: no GPS in the recording, or an aircraft in flight (re-checked per tap). */
    _mapUnavailableReason() {
        if (!this._data || typeof FlightReplayData === 'undefined' || !FlightReplayData.hasPosition(this._data)) {
            return FlightPlots.REASON_NO_GPS;
        }
        const cm = this._cockpitMap();
        if (!cm || typeof FlightReplay === 'undefined') return FlightPlots.REASON_BLOCKED;
        try {
            const code = cm.debriefBlocked();
            if (!code) return null;
            return FlightPlots.BLOCK_REASONS[code] || FlightPlots.REASON_BLOCKED;
        } catch { return FlightPlots.REASON_BLOCKED; }
    }

    _setViewReason(why) {
        this._viewMapBtn.setAttribute('aria-disabled', why ? 'true' : 'false');
        this._viewMapBtn.classList.toggle('fp-off', !!why);
        this._viewMapBtn.title = why || '';
        this._reasonEl.textContent = why || '';
        this._reasonEl.style.display = why ? '' : 'none';
    }

    _refreshViewSwitch() { this._setViewReason(this._mapUnavailableReason()); }

    _restoreAway() {
        for (const e of this._awayEls) e.classList.remove('debrief-away');
        this._awayEls = [];
        this._el.classList.remove('debrief-away');
    }

    _openMap() {
        if (!this._data) return;
        const why = this._mapUnavailableReason();
        this._setViewReason(why);
        if (why) return;
        const cm = this._cockpitMap();
        this._awayEls = [...document.querySelectorAll('.logbook-page.visible')].filter(e => e !== this._el);
        for (const e of this._awayEls) e.classList.add('debrief-away');
        this._el.classList.add('debrief-away');
        this._setMapControlsVisible(true);
        try {
            if (this._replay && this._replay.suspended && this._replay.resume(this._readoutT)) return;
            if (!this._replay) this._replay = new FlightReplay(cm);
            const started = this._replay.start({
                data: this._data, momentMs: this._readoutT, name: this._name,
                onEngine: (ms) => this._showEngine(ms),
                onAbort: () => this._abortToMap(),
            });
            if (started) return;
        } catch (e) {
            try { if (typeof DiagLog !== 'undefined') DiagLog.log('debrief', 'openMap failed: ' + (e && e.message ? e.message : e)); } catch (_) {}
        }
        this._restoreAway();
        this._setMapControlsVisible(false);
        this._setViewReason(FlightPlots.REASON_BLOCKED);
    }

    /** Back from the map: the replay stays on the map, paused with its bar hidden (Map resumes it). */
    _showEngine(ms) {
        try { if (this._replay) this._replay.suspend(); } catch (_) {}
        this._restoreAway();
        this._setMapControlsVisible(false);
        if (!this._data) return;
        this._setReadout(ms);
        const t = this._readoutT;
        if (this._range && Number.isFinite(t) && (t < this._range.min || t > this._range.max)) {
            const w = this._range.max - this._range.min;
            this._setRange({ min: t - w / 2, max: t + w / 2 });
        }
        this._refreshViewSwitch();
    }

    /**
     * The map ended the replay by itself (engine started, aircraft moving, recording started): back to
     * the map for flight. Closes only what the replay owns: Flight Data, the pages it set aside (the
     * logbook or flight upload page behind PLOT ENGINE DATA, which hide() would bring back over the
     * map) and the airport panel (it may show the recorded METAR). Pages the pilot opened during the
     * replay without the tab bar (plates, fuel, IFR clearance) stay open. Every step runs even if one throws.
     */
    _abortToMap() {
        const log = (what, e) => {
            try { if (typeof DiagLog !== 'undefined') DiagLog.log('debrief', `abort to map: ${what} failed: ${e && e.message ? e.message : e}`); } catch (_) {}
        };
        const away = this._awayEls.slice();          // hide() empties it
        try { this.hide(); } catch (e) {
            log('hide', e);
            try { this._restoreAway(); } catch (e2) { log('restore', e2); }
            try { this._el.classList.remove('visible'); } catch (e2) { log('close', e2); }
            try { this._setMapControlsVisible(true); } catch (e2) { log('controls', e2); }
        }
        const app = window.app;
        for (const comp of [app?.logbook, app?.flightUpload]) {
            try { if (comp?._el && away.includes(comp._el)) comp.hide(); } catch (e) { log('set-aside page', e); }
        }
        try { app?.airportPopup?.close?.(); } catch (e) { log('airport panel', e); }
        try { app?.tabBar?._setActiveTab?.('map'); } catch (e) { log('tab', e); }
    }

    /** Idempotent: stop the replay (removes layer and bar, ends the map hold) and bring the hidden pages back. */
    _endReplay() {
        try { if (this._replay) this._replay.stop(); } catch (_) {}
        this._restoreAway();
    }

    _showView(view) {
        this._listEl.style.display = view === 'list' ? '' : 'none';
        this._msgEl.style.display = view === 'message' ? '' : 'none';
        this._plotEl.style.display = view === 'plot' ? '' : 'none';
        this._toolsEl.style.display = view === 'plot' ? '' : 'none';
        this._viewSegEl.style.display = view === 'plot' ? '' : 'none';
        if (view !== 'plot') this._setViewReason(null);
        this._flightsBtn.style.display = view === 'plot' ? '' : 'none';
        this._list.maintenanceButton.style.display = view === 'list' ? '' : 'none';
        if (view !== 'plot') {
            this._titleEl.textContent = 'Flight data';
            this._metaEl.textContent = '';
            this._setEditing(false);
        }
    }

    /**
     * Title bar for the open flight: the route ("KLKR → KORL") large, then the date ("22 Oct 2026"),
     * "14:02–16:31Z" and the duration ("2:29") as separate groups. A name without a route has its
     * date as the title (the first sample's date when the name has none either). textContent only.
     */
    _setTitle(name, bounds) {
        const p = FlightPlotsData.parseName(name);
        const dayMs = p.date ? Date.parse(p.date) : bounds.min;
        const d = new Date(dayMs);
        const date = d.getUTCDate() + ' ' + FlightPlotsList.MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
        const times = FlightPlotsData.formatZulu(bounds.min).slice(0, 5) + '\u2013'
            + FlightPlotsData.formatZulu(bounds.max).slice(0, 5) + 'Z';
        const meta = [];
        this._titleEl.textContent = '';
        if (p.from) {
            this._titleEl.append(document.createTextNode(p.from + ' '), this._el_('span', 'fp-title-arrow', '\u2192'),
                document.createTextNode(' ' + p.to));
            if (p.part != null) meta.push(this._el_('span', 'fp-meta-part', 'part ' + p.part));
            meta.push(this._el_('span', 'fp-meta-date', date));
        } else {
            this._titleEl.textContent = date;
        }
        meta.push(this._el_('span', 'fp-meta-times', times),
            this._el_('span', 'fp-meta-dur', FlightPlotsList.formatDuration(bounds.max - bounds.min)));
        this._metaEl.textContent = '';
        this._metaEl.append(...meta);
    }

    /** The line under the title bar naming rows parseCsv left out for being out of time order. */
    _setNote(n) {
        const text = n > 0 ? n + (n === 1 ? ' row' : ' rows') + ' out of time order not shown' : '';
        this._noteEl.textContent = text;
        this._noteEl.style.display = text ? '' : 'none';
    }

    /**
     * Edit charts mode: every lane header shows the editing controls (✕ per reading, + per axis,
     * remove chart) instead of its keys, and the title bar shows Raw | 30 s average and + Add chart.
     * The button reads Done and stays pressed (aria-pressed) until the mode is left.
     */
    _setEditing(on) {
        this._editing = !!on;
        this._el.classList.toggle('fp-editing', this._editing);
        this._editBtn.textContent = this._editing ? 'Done' : 'Edit charts';
        this._editBtn.setAttribute('aria-pressed', String(this._editing));
        if (!this._editing) this._closePicker();
        if (this._data) for (let i = 0; i < this._blocks.length; i++) this._fillHead(i);
        this._syncControls();
        this._updateKeys();
    }

    _setSmoothing(v) {
        if (v !== 'smooth' && v !== 'raw') return;
        FlightPlotsData.saveSmoothing(v);
        if (v === this._smoothing) { this._syncControls(); return; }
        this._smoothing = v;
        if (this._data) this._renderAll();
        else this._syncControls();
    }

    _showMessage(text, withBack = true) {
        this._msgTextEl.textContent = text;
        this._msgBackEl.style.display = withBack ? '' : 'none';
        this._showView('message');
    }

    _backToList() {
        this._endReplay();
        this._token++;
        this._closePicker();
        this._destroyCharts();
        this._dropOverview();
        this._dropFlightData();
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

    /** Listing entries the list may show: recordings only, no traffic logs or Savvy exports, not the file being recorded. */
    _eligible(items) {
        const skip = this._recordingName();
        return items.filter((it) => it && typeof it.name === 'string' && FlightPlots.RECORDING_RE.test(it.name)
            && !FlightPlots.NOT_RECORDING_RE.test(it.name) && it.name !== skip);
    }

    _maintSeed() {
        return (typeof CockpitConfig !== 'undefined' && CockpitConfig.aircraft) ? CockpitConfig.aircraft('maintenance_log') : undefined;
    }

    /** A failed listing keeps its message over the table (a maintenance save must not replace it). */
    _renderList() {
        this._list.render(this._listing || [], this._records, this._modelInfo, this._maintenance);
        if (this._listError) this._list.setMessage(this._listError);
    }

    async _loadList() {
        const tok = ++this._listToken;
        const live = () => tok === this._listToken;
        this._maintenance = FlightMaintenanceLog.load(this._maintSeed());
        this._listError = null;
        if (this._listing) this._renderList();
        else this._list.setMessage('Loading…');
        let items;
        try {
            const resp = await fetch(FlightPlots.BASE_URL + 'list', { signal: AbortSignal.timeout(FlightPlots.FETCH_TIMEOUT_MS) });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            items = await resp.json();
            if (!Array.isArray(items)) throw new Error('bad list');
        } catch {
            if (live()) {
                this._listError = 'Couldn\'t load the flight list';
                this._list.setMessage(this._listError);
            }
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
            // Only this run's store: hide() may already have dropped it and a later show() opened another.
            if (this._store === store) this._dropStore();
            if (!live()) return;
            this._list.setProgress(null);
            this._model = null;
            this._modelInfo = { model: null, airborne: 0, reason: 'nocache' };
            this._renderList();
        }
    }

    _openStore() {
        if (!this._storeReady) {
            const ready = this._storeReady = this._tryOpenStore().then((store) => {
                if (this._storeReady !== ready) {          // dropped (hide) while opening: don't keep it
                    try { if (store) store.close(); } catch { /* already closed */ }
                    return null;
                }
                if (!store) { this._storeReady = null; return null; }   // try again on the next show()
                this._store = store;
                this._cache = new FlightNormalCache(store, (n) => this._fetchText(n));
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
        return store;
    }

    /**
     * hide(): close the IndexedDB connection. A cache run still going (it stops before its next
     * file) keeps it until it ends, so the file it is summarising is still stored; then it closes
     * unless the page was shown again meanwhile.
     */
    _closeStoreWhenIdle() {
        const run = this._syncing;
        if (!run) { this._dropStore(); return; }
        run.catch(() => {}).then(() => {
            if (!this._el.classList.contains('visible')) this._dropStore();
        });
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

    // ========== Overview strip and marks ==========

    /** Strip inputs from the parsed file: altitude_ft, ml_phase and event (ruling 2); no marks yet. */
    _stripData(data, marks) {
        const alt = data.columns.altitude_ft;
        return {
            times: data.times,
            alt: alt instanceof Float64Array ? alt : null,
            phases: data.text ? data.text.ml_phase : [],
            events: this._events,
            marks,
        };
    }

    _buildOverview(data) {
        this._dropOverview();
        this._events = FlightAttention.events(data.times, data.text ? data.text.event : []);
        if (typeof FlightPlotsOverview === 'undefined') return;
        this._overview = new FlightPlotsOverview(this._overviewEl, { onRange: (r) => this._setRange(r) });
        this._overview.setData(this._stripData(data, []));
        this._overview.setRange(this._range);
    }

    _dropOverview() {
        if (this._overview) this._overview.destroy();
        this._overview = null;
    }

    /**
     * Ruling 1: marks for the open flight, added to the strip after its first draw. The model is
     * the page's; when the list hasn't loaded one (opened from the logbook), it is read from the
     * store (getAll + FlightNormalCache.model: no sync, no recount). The series is the cached
     * record's when a valid record of the same size is cached, else summarized from the parsed
     * file. No model or no store: limit marks only. Dropped when another open/hide/back bumps tok.
     */
    async _loadMarks(tok, name, size, data) {
        const live = () => tok === this._token && this._overview && this._data === data;
        // Let the first draw reach the screen before the (synchronous) fit and mark work.
        await new Promise((r) => {
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(r, 0));
            else setTimeout(r, 0);
        });
        if (!live()) return;
        if (!this._modelInfo) {
            const store = await this._openStore();
            if (!live()) return;
            if (store) {
                try {
                    const records = await store.getAll();
                    if (!live()) return;
                    const info = FlightNormalCache.model(records);
                    if (!live()) return;
                    if (!this._modelInfo) {                     // the list may have fitted one meanwhile
                        this._records = records;
                        this._model = info.model;
                        this._modelInfo = info;
                    }
                } catch {
                    if (!live()) return;                         // run without the cache: limit marks only
                }
            }
        }
        // The model came after the first draw: CHT/EGT lanes switch to their default (vs normal).
        if (this._model !== this._chartsModel) this._renderAll();
        let marks;
        try {
            const rec = this._records.find((r) => r && r.name === name);
            const cached = rec && !rec.error && rec.series && rec.size === size && FlightNormalCache._valid(rec);
            const series = cached ? rec.series : FlightNormal.summarize(data).series;
            if (!live()) return;
            marks = FlightAttention.marks(this._model, series, EngineLimits.limits());
        } catch {
            return;                                              // the strip keeps phases and altitude
        }
        if (!live()) return;
        this._marks = marks;
        this._overview.setData(this._stripData(data, marks));
        this._overview.setRange(this._range);
        for (const c of this._charts) if (c) c.update('none');   // the lanes shade the marks
    }

    // ========== Charts ==========

    _displayLayout() {
        return FlightPlotsData.forFile(this._layout, this._data.plottable);
    }

    /** Forget the open flight's data and everything derived from it. */
    _dropFlightData() {
        this._data = null;
        this._marks = [];
        this._events = [];
        this._resid = null;
        this._smooth = null;
        this._chartsModel = null;
    }

    _destroyCharts() {
        if (this._forgetPointers) this._forgetPointers();   // a stale finger would make every drag a pinch
        for (const c of this._charts) { try { c.destroy(); } catch { /* already gone */ } }
        this._charts = [];
        this._blocks = [];
        this._keyEls = [];
    }

    /** True when the shown chart holds a CHT or EGT (a reading the normal predicts). */
    static _holdsOutput(shown) {
        return [...shown.left, ...shown.right].some((n) => FlightNormal.OUTPUTS.includes(n));
    }

    /**
     * Chart i's mode: the stored mode; otherwise 'normal' when a model exists and the chart holds a
     * CHT or EGT; otherwise 'actual'. Always 'actual' with no model, no CHT/EGT, or no vs normal series.
     */
    _chartMode(i) {
        const c = this._layout[i];
        if (!c || !this._data || !this._model) return 'actual';
        if (!FlightPlots._holdsOutput(this._displayLayout()[i])) return 'actual';
        if (!this._residuals()) return 'actual';
        return c.mode || 'normal';
    }

    /**
     * The open flight's vs normal series: per CHT/EGT, residual60 at every row (the raw reading
     * minus what the normal expects, both averaged over the trailing 60 s); NaN where the row
     * doesn't qualify (taxi, run-up, below 70 kt or 1800 RPM, a short window, a missing input).
     * Cached per model and file; null with no model or if it can't be worked out.
     */
    _residuals() {
        const model = this._model, data = this._data;
        if (!model || !data) return null;
        const r = this._resid;
        if (r && r.model === model && r.data === data) return r.cols;
        let cols = null, reasonRows = null;
        try {
            const rows = FlightNormal.rows(data);
            const wm = FlightNormal.windowMeans(rows, 60000);
            cols = Object.create(null);
            FlightNormal.OUTPUTS.forEach((name, out) => {
                const a = new Float64Array(rows.n);
                for (let i = 0; i < rows.n; i++) a[i] = FlightNormal.residual60(model, wm, i, out);
                cols[name] = a;
            });
            // what FlightNormal.noNormalReason reads, without the feature matrices
            reasonRows = { n: rows.n, t: rows.t, rpm: rows.rpm, spd: rows.spd, why: rows.why };
        } catch {
            cols = null;
        }
        this._resid = { model, data, cols, rows: reasonRows, stretches: new Map() };
        return cols;
    }

    /**
     * The readings chart i draws, { left, right }: everything shown, except that in vs normal a
     * chart of one cylinder group plus other readings draws its cylinders only (ruling R20).
     */
    _drawn(i) {
        const shown = this._displayLayout()[i];
        if (this._chartMode(i) !== 'normal' || !FlightPlotsData.cylinderGroup(shown)) return shown;
        const cyl = FlightPlotsData.isCylinder;
        return { left: shown.left.filter(cyl), right: shown.right.filter(cyl) };
    }

    /** Display names of chart i's readings that vs normal hides (_drawn), in layout order. */
    _hiddenInNormal(i) {
        const shown = this._displayLayout()[i];
        if (this._chartMode(i) !== 'normal' || !FlightPlotsData.cylinderGroup(shown)) return [];
        return [...shown.left, ...shown.right].filter((n) => !FlightPlotsData.isCylinder(n)).map(FlightPlotsData.displayName);
    }

    /**
     * Chart i's vs normal gaps to explain, [{ startMs, endMs, reason }] (FlightNormal.noNormalStretches):
     * rows where one of its drawn CHT/EGT lines has no normal. Cached per flight, model and set of lines.
     */
    _noNormalStretches(i) {
        const cols = this._residuals();
        const r = this._resid;
        if (!cols || !r || !r.rows) return [];
        const drawn = this._drawn(i);
        const names = [...drawn.left, ...drawn.right].filter((n) => FlightNormal.OUTPUTS.includes(n));
        if (!names.length) return [];
        const key = names.join('\n');
        let st = r.stretches.get(key);
        if (!st) {
            const none = new Uint8Array(r.rows.n);
            for (let k = 0; k < none.length; k++) none[k] = names.some((n) => !Number.isFinite(cols[n][k])) ? 1 : 0;
            st = FlightNormal.noNormalStretches(r.rows, none);
            r.stretches.set(key, st);
        }
        return st;
    }

    /**
     * text, or its longest start of at least minChars characters plus "…", that measures at most
     * maxW px on ctx; '' when not even that fits (a band label is cut, never overdrawn).
     */
    static fitLabel(ctx, text, maxW, minChars = 3) {
        if (ctx.measureText(text).width <= maxW) return text;
        for (let n = text.length - 1; n >= minChars; n--) {
            const t = text.slice(0, n).trimEnd() + '\u2026';
            if (ctx.measureText(t).width <= maxW) return t;
        }
        return '';
    }

    /** The series a lane draws for one reading: vs normal, the raw column, or its 30 s average. */
    _lineCol(name, normal) {
        if (normal) {
            const r = this._residuals();
            if (r && r[name]) return r[name];
        }
        const col = this._data.columns[name];
        if (this._smoothing === 'raw') return col;
        if (!this._smooth || this._smooth.data !== this._data) {
            const times = this._data.times;
            this._smooth = { data: this._data, cols: new Map(),
                half: FlightPlotsData.halfWindowCount(FlightPlotsData.rowStepMs(times), FlightPlots.SMOOTH_MS) };
        }
        let out = this._smooth.cols.get(name);
        if (!out) {
            out = FlightPlotsData.trailingMean(this._data.times, col, FlightPlots.SMOOTH_MS, this._smooth.half);
            this._smooth.cols.set(name, out);
        }
        return out;
    }

    /** Destroy and rebuild every lane (chart count, model or smoothing changed, or file opened). */
    _renderAll() {
        this._destroyCharts();
        this._chartsEl.textContent = '';
        this._chartsModel = this._model;
        const n = this._layout.length;
        for (let i = 0; i < n; i++) {
            const block = this._buildBlock(i);
            this._blocks.push(block);
            this._chartsEl.appendChild(block);
        }
        for (let i = 0; i < n; i++) this._fillHead(i);
        for (let i = 0; i < n; i++) this._makeChart(i);
        this._syncControls();
        this._updateKeys();
    }

    /** Rebuild one lane in place after its readings or mode changed. */
    _renderChart(i) {
        const old = this._charts[i];
        if (old) { try { old.destroy(); } catch { /* ignore */ } }
        const block = this._buildBlock(i);
        this._chartsEl.replaceChild(block, this._blocks[i]);
        this._blocks[i] = block;
        this._charts[i] = null;
        this._fillHead(i);
        this._makeChart(i);
        this._syncControls();
        this._refreshPicker();
        this._updateKeys();
    }

    _syncControls() {
        this._addChartBtn.hidden = !this._editing || this._layout.length >= FlightPlotsData.MAX_CHARTS;
        this._smoothEl.hidden = !this._editing;
        this._smoothRawBtn.classList.toggle('fp-on', this._smoothing === 'raw');
        this._smoothAvgBtn.classList.toggle('fp-on', this._smoothing !== 'raw');
        this._smoothRawBtn.setAttribute('aria-pressed', String(this._smoothing === 'raw'));
        this._smoothAvgBtn.setAttribute('aria-pressed', String(this._smoothing !== 'raw'));
        for (const b of this._blocks) {
            const rm = b.querySelector('.fp-remove-chart');
            if (rm) rm.hidden = this._layout.length <= 1;
        }
    }

    _buildBlock() {
        const block = this._el_('div', 'fp-block');
        const head = this._el_('div', 'fp-lane-head');
        const wrap = this._el_('div', 'fp-canvas-wrap');
        const canvas = this._el_('canvas', 'fp-canvas');
        wrap.appendChild(canvas);
        block.append(head, wrap);
        canvas.style.touchAction = 'none';   // the browser must not scroll or zoom the page under a chart gesture
        return block;
    }

    /** Line colour of every shown reading: { left: [..], right: [..] } (FlightPlotsData.color). */
    static _colours(shown) {
        const out = {};
        for (const side of ['left', 'right']) {
            const axis = side === 'left' ? 'yLeft' : 'yRight';
            let other = 0;   // non-cylinder readings before this one on the axis
            out[side] = shown[side].map((n) => FlightPlotsData.color(n, axis, FlightPlotsData.isCylinder(n) ? 0 : other++));
        }
        return out;
    }

    /**
     * Lane i's header: its name, then its legend keys (or, in Edit charts mode, ✕ per reading,
     * + per axis and remove chart), then Actual | vs normal on a chart holding a CHT or EGT
     * (disabled with no model or when its residuals can't be worked out). Every name is set with textContent.
     */
    _fillHead(i) {
        const head = this._blocks[i].querySelector('.fp-lane-head');
        head.textContent = '';
        const shown = this._displayLayout()[i];
        const colours = FlightPlots._colours(shown);
        const name = FlightPlotsData.chartName(shown);
        const D = FlightPlotsData.displayName;
        const nameEl = this._el_('div', 'fp-lane-name');
        const unit = / °F$/.exec(name);
        if (unit) nameEl.append(document.createTextNode(name.slice(0, unit.index)), this._el_('span', 'fp-lane-unit', unit[0]));
        else nameEl.textContent = name || 'No readings';
        head.appendChild(nameEl);
        this._keyEls[i] = [];
        if (this._editing) {
            for (const side of ['left', 'right']) {
                const axis = this._el_('div', 'fp-axis fp-axis-' + side);
                axis.appendChild(this._el_('span', 'fp-axis-label', side === 'left' ? 'Left:' : 'Right:'));
                shown[side].forEach((n, k) => {
                    const chip = this._button('fp-chip', D(n), () => this._removeReading(i, side, n));
                    chip.setAttribute('aria-label', 'Remove ' + D(n));
                    // Inline hex on purpose: the chip matches its Chart.js line, and Chart.js can't
                    // read CSS variables. The colours are fixed constants, not file data.
                    chip.style.borderColor = colours[side][k];
                    axis.appendChild(chip);
                });
                const add = this._button('fp-add fp-add-' + side, '+', () => this._openPicker(i, side));
                add.setAttribute('aria-label', 'Add a reading on the ' + side + ' axis');
                axis.appendChild(add);
                head.appendChild(axis);
            }
        } else {
            // "Cyl 1" only where the lane name says which temperature it is (one cylinder group).
            const cyl = !!FlightPlotsData.cylinderGroup(shown);
            const drawn = this._drawn(i);
            const keys = this._el_('div', 'fp-lkeys');
            for (const side of ['left', 'right']) {
                shown[side].forEach((n, k) => {
                    if (!drawn[side].includes(n)) return;   // hidden in vs normal (R20): named in the note
                    const key = this._el_('span', 'fp-lkey');
                    const sw = this._el_('i', 'fp-lkey-sw');
                    sw.style.background = colours[side][k];   // fixed constant, as on the chip
                    // One text run, so the key reads "Name value unit" plus ", right" (R20).
                    const text = this._el_('span', 'fp-lkey-text');
                    const val = this._el_('b', 'fp-lkey-val');
                    const u = this._el_('small', 'fp-lkey-unit');
                    const label = cyl && FlightPlotsData.isCylinder(n) ? 'Cyl ' + n.slice(4) : D(n);
                    text.append(this._el_('span', 'fp-lkey-name', label), val, u,
                        this._el_('small', 'fp-lkey-side', side === 'right' ? ', right' : ''));
                    key.append(sw, text);
                    keys.appendChild(key);
                    this._keyEls[i].push({ name: n, side, val, unit: u, key });
                });
            }
            head.appendChild(keys);
            const hidden = this._hiddenInNormal(i);
            if (hidden.length) head.appendChild(this._el_('div', 'fp-lane-note', hidden.join(', ') + ' hidden in vs normal'));
        }
        if (FlightPlots._holdsOutput(shown)) {
            const mode = this._chartMode(i);
            // vs normal needs the residuals, not only a model (they can fail to compute)
            const canNormal = !!this._model && !!this._residuals();
            const seg = this._el_('div', 'fp-mode');
            const mk = (m, text) => {
                const b = this._button('fp-mode-' + m, text, () => this._setMode(i, m));
                b.classList.toggle('fp-on', mode === m);
                b.setAttribute('aria-pressed', String(mode === m));
                b.disabled = !canNormal;
                return b;
            };
            seg.append(mk('actual', 'Actual'), mk('normal', 'vs normal'));
            if (!this._model) seg.title = 'No normal learned yet';
            head.appendChild(seg);
        }
        if (this._editing) {
            const rm = this._button('fp-remove-chart', '✕', () => this._removeChart(i));
            rm.setAttribute('aria-label', 'Remove chart');
            head.appendChild(rm);
        }
    }

    /**
     * Keys at the cursor: the recorded value (never the averaged one) and its unit, or in vs normal
     * the difference ("+14°", "no normal here" where the row doesn't qualify). Every key reads
     * "Name value unit", and a right-axis one ends ", right" (R20); before the first tap, "Name" /
     * "Name, right".
     */
    _updateKeys() {
        if (!this._data) return;
        const { times, columns } = this._data;
        const idx = this._readoutT == null ? -1 : FlightPlotsData.indexAt(times, this._readoutT);
        this._keyEls.forEach((keys, i) => {
            if (!keys || !keys.length) return;
            const resid = this._chartMode(i) === 'normal' ? this._residuals() : null;
            for (const k of keys) {
                let value = '', unit = '', none = false;
                if (idx >= 0) {
                    if (resid && resid[k.name]) {
                        const r = resid[k.name][idx];
                        none = !Number.isFinite(r);
                        value = none ? 'no normal here' : FlightPlotsData.signedDeg(r);
                    } else {
                        ({ value, unit } = FlightPlotsData.keyValue(k.name, columns[k.name][idx]));
                    }
                }
                k.val.textContent = value ? ' ' + value : '';
                k.unit.textContent = unit ? ' ' + unit : '';
                k.key.classList.toggle('fp-lkey-none', none);
            }
        });
    }

    /** Points for one series over the current range; fpLines refreshes them before every update. */
    _points(col, min, max, width) {
        return FlightPlotsData.linePoints(this._data.times, col, min, max, width);
    }

    _datasets(names, axisId, colours, normal) {
        const width = this._chartsEl.clientWidth || 1000;
        return names.map((name, k) => {
            const col = this._lineCol(name, normal && FlightNormal.OUTPUTS.includes(name));
            return {
                label: name, fpName: name, fpCol: col, data: this._points(col, this._range.min, this._range.max, width),
                borderColor: colours[k], borderWidth: FlightPlots.LINE_WIDTH,
                pointRadius: 0, pointHoverRadius: 0, yAxisID: axisId, borderDash: []
            };
        });
    }

    _makeChart(i) {
        const shown = this._drawn(i);   // in vs normal a one-group chart draws its cylinders only (R20)
        const canvas = this._blocks[i].querySelector('canvas');
        const self = this;
        const C = FlightPlots.COLORS, W = FlightPlots.Y_AXIS_WIDTH;
        const normal = this._chartMode(i) === 'normal';
        const resid = normal ? this._residuals() : null;
        const bands = resid ? this._noNormalStretches(i) : [];
        const isNormal = (n) => !!resid && FlightNormal.OUTPUTS.includes(n);
        const zeroAxes = [];
        if (shown.left.some(isNormal)) zeroAxes.push('yLeft');
        if (shown.right.some(isNormal)) zeroAxes.push('yRight');
        // The cursor: a vertical line at the tapped time on every lane.
        const cursorPlugin = {
            id: 'fpCursor',
            afterDatasetsDraw(chart) {
                const t = self._readoutT;
                if (t == null || !chart.scales || !chart.scales.x || !chart.chartArea) return;
                const x = chart.scales.x.getPixelForValue(t);
                const a = chart.chartArea;
                if (!(x >= a.left && x <= a.right)) return;
                const ctx = chart.ctx;
                ctx.save();
                ctx.strokeStyle = C.ink;
                ctx.lineWidth = 1.5;
                ctx.beginPath(); ctx.moveTo(x, a.top); ctx.lineTo(x, a.bottom); ctx.stroke();
                ctx.restore();
            }
        };
        // Run-up and magneto marks: a thin dashed vertical line per event in the visible range on
        // every lane, labelled at the top of the top lane only (a later label that would overlap
        // the previous one is skipped; its line stays). Drawn under the cursor.
        const eventsPlugin = {
            id: 'fpEvents',
            afterDatasetsDraw(chart) {
                const evs = self._events;
                const a = chart.chartArea, x = chart.scales && chart.scales.x;
                if (!evs || !evs.length || !a || !x) return;
                const ctx = chart.ctx;
                ctx.save();
                ctx.strokeStyle = C.ink2;
                ctx.lineWidth = 1.5;
                if (ctx.setLineDash) ctx.setLineDash([5, 4]);
                let lastRight = -Infinity;
                const labelled = [];
                for (const ev of evs) {
                    if (!(ev.t >= x.min && ev.t <= x.max)) continue;
                    const px = x.getPixelForValue(ev.t);
                    if (!(px >= a.left && px <= a.right)) continue;
                    ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
                    labelled.push({ px, text: FlightPlots.eventLabel(ev.text) });
                }
                if (i === 0 && labelled.length) {
                    if (ctx.setLineDash) ctx.setLineDash([]);
                    ctx.font = FlightPlots.BAND_FONT;
                    ctx.fillStyle = C.ink2;
                    ctx.textBaseline = 'top';
                    const bandSpans = [];   // pixel spans of the vs normal bands in view (their reason sits at a.top + 4)
                    for (const b of bands) {
                        if (!(b.endMs >= x.min && b.startMs <= x.max)) continue;
                        bandSpans.push([Math.max(a.left, x.getPixelForValue(b.startMs)), Math.min(a.right, x.getPixelForValue(b.endMs))]);
                    }
                    for (const l of labelled) {
                        const w = ctx.measureText ? ctx.measureText(l.text).width : l.text.length * 7;
                        const rightAlign = l.px + 3 + w > a.right;
                        const left = rightAlign ? l.px - 3 - w : l.px + 3;
                        const right = left + w;
                        if (left < lastRight + 4) continue;   // would overlap the previous label
                        const onBand = bandSpans.some(([xa, xb]) => right > xa && left < xb);
                        ctx.textAlign = rightAlign ? 'right' : 'left';
                        ctx.fillText(l.text, rightAlign ? l.px - 3 : l.px + 3, a.top + (onBand ? 20 : 2));   // recorded text, canvas text
                        lastRight = right;
                    }
                }
                ctx.restore();
            }
        };
        // Under the lines: in vs normal each stretch without a normal as a grey band with its
        // reason (R20), then each attention mark's span in amber at 13 %, then the zero line of
        // a vs normal axis.
        const shadePlugin = {
            id: 'fpShade',
            beforeDatasetsDraw(chart) {
                const a = chart.chartArea, x = chart.scales && chart.scales.x;
                if (!a || !x) return;
                const ctx = chart.ctx;
                ctx.save();
                for (const b of bands) {
                    if (!(b.endMs >= x.min && b.startMs <= x.max)) continue;
                    const xa = Math.max(a.left, x.getPixelForValue(b.startMs));
                    const xb = Math.min(a.right, x.getPixelForValue(b.endMs));
                    if (!(xb > xa)) continue;
                    ctx.fillStyle = C.grid;
                    ctx.fillRect(xa, a.top, xb - xa, a.bottom - a.top);
                    ctx.font = FlightPlots.BAND_FONT;
                    const P = FlightPlots.BAND_PAD_PX;
                    const label = FlightPlots.fitLabel(ctx, b.reason, xb - xa - 2 * P);
                    if (!label) continue;
                    ctx.fillStyle = C.ink2;
                    ctx.textAlign = 'left';
                    ctx.textBaseline = 'top';
                    ctx.fillText(label, xa + P, a.top + 4);   // a fixed reason string, canvas text
                }
                if (self._marks.length) {
                    // One rectangle per mark in range, filled once as a single path: where marks
                    // overlap the amber stays 13 % instead of stacking darker.
                    ctx.beginPath();
                    let any = false;
                    for (const m of self._marks) {
                        if (!(m.endMs >= x.min && m.startMs <= x.max)) continue;
                        const xa = Math.max(a.left, x.getPixelForValue(m.startMs));
                        const xb = Math.min(a.right, x.getPixelForValue(m.endMs));
                        if (!(xb > xa)) continue;
                        ctx.rect(xa, a.top, xb - xa, a.bottom - a.top);
                        any = true;
                    }
                    if (any) {
                        ctx.fillStyle = C.amber;
                        ctx.globalAlpha = FlightPlots.SHADE_ALPHA;
                        ctx.fill();
                        ctx.globalAlpha = 1;
                    }
                }
                for (const id of zeroAxes) {
                    const s = chart.scales[id];
                    const y = s && s.getPixelForValue(0);
                    if (!(y >= a.top && y <= a.bottom)) continue;
                    ctx.strokeStyle = C.ink;
                    ctx.lineWidth = 1;
                    ctx.beginPath(); ctx.moveTo(a.left, y); ctx.lineTo(a.right, y); ctx.stroke();
                }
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
                    if (ds.fpCol) ds.data = self._points(ds.fpCol, x.min, x.max, chart.width || 1000);
                }
            }
        };
        const fixWidth = (scale) => { scale.width = W; };
        // Each y axis spans its series over the whole flight. The visible points are always a
        // subset, so suggestedMin/Max fix the scale through zoom and pan, while Chart.js still
        // rounds it out to tidy tick values (Dana 2026-12-13: zooming must not re-fit the y axis).
        // Actual readings use the recorded columns (the 30 s average stays inside them); a vs
        // normal axis uses the residual series and always includes 0.
        const yRange = (names) => {
            const cols = Object.create(null);   // keys are untrusted header text
            for (const n of names) cols[n] = isNormal(n) ? resid[n] : this._data.columns[n];
            let e = FlightPlotsData.extent(cols, names);
            if (names.some(isNormal)) {
                e = e ? { min: Math.min(0, e.min), max: Math.max(0, e.max) } : { min: 0, max: 0 };
                if (e.min === e.max) e = { min: e.min - FlightPlots.FLAT_NORMAL_SPAN, max: e.max + FlightPlots.FLAT_NORMAL_SPAN };
            }
            return e ? { suggestedMin: e.min, suggestedMax: e.max } : {};
        };
        const colours = FlightPlots._colours(shown);
        const tick = (color) => ({ font: FlightPlots.TICK_FONT, color, padding: 8 });
        this._charts[i] = new Chart(canvas, {
            type: 'line',
            data: { datasets: [...this._datasets(shown.left, 'yLeft', colours.left, normal),
                ...this._datasets(shown.right, 'yRight', colours.right, normal)] },
            options: {
                animation: false, parsing: false, normalized: true, spanGaps: false,
                events: [],   // no Chart.js hover work per touch: FlyTab's pointer handlers do all input
                responsive: true, maintainAspectRatio: false,
                interaction: { mode: 'nearest', intersect: false },
                plugins: { tooltip: { enabled: false }, legend: { display: false } },   // the lane header's keys are the legend
                // A hidden y axis still keeps its 58 px (Chart.js calls afterFit after fit() even when
                // display is false), so every lane's plot area lines up without extra padding.
                layout: { padding: { top: 4 } },
                scales: {
                    x: { type: 'linear', min: this._range.min, max: this._range.max,
                        border: { display: false }, grid: { color: C.grid, drawTicks: false },
                        afterBuildTicks: (scale) => {
                            scale.ticks = FlightPlotsData.timeTicks(scale.min, scale.max).map(value => ({ value }));
                        },
                        ticks: {
                            ...tick(C.ink2),
                            display: i === this._layout.length - 1,   // one shared time axis: labels under the bottom lane only
                            callback: (v, k, ticks) => FlightPlotsData.tickLabel(v,
                                ticks && ticks.length > 1 ? ticks[1].value - ticks[0].value : 1000)
                        } },
                    yLeft: { position: 'left', display: shown.left.length > 0, afterFit: fixWidth, ...yRange(shown.left),
                        border: { display: false }, grid: { color: C.grid, drawTicks: false },
                        ticks: { ...tick(C.ink2), maxTicksLimit: 5 } },
                    yRight: { position: 'right', display: shown.right.length > 0, afterFit: fixWidth, ...yRange(shown.right),
                        border: { display: false },
                        grid: { color: C.grid, drawTicks: false, drawOnChartArea: shown.left.length === 0 },
                        ticks: { ...tick(C.muted), maxTicksLimit: 5 } }
                }
            },
            plugins: [linesPlugin, shadePlugin, eventsPlugin, cursorPlugin]
        });
    }

    /** Switch chart i between Actual and vs normal (only with a model); saved with the layout. */
    _setMode(i, mode) {
        if (!this._model || !this._data || !FlightPlotsData.MODES.includes(mode) || !this._layout[i]) return;
        this._layout[i].mode = mode;
        this._save();
        this._renderChart(i);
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
    }

    _removeChart(i) {
        if (this._layout.length <= 1) return;
        this._layout.splice(i, 1);
        this._save();
        this._closePicker();
        this._renderAll();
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
                const row = this._button('fp-picker-row', FlightPlotsData.displayName(name),
                    () => { if (this._picker && this._data) this._addReading(this._picker.i, this._picker.side, name); });
                row.fpName = name;   // the column name: what the layout stores (R20)
                body.appendChild(row);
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
            r.classList.toggle('fp-picked', axis.includes(r.fpName));
        }
    }

    _closePicker() {
        if (this._pickerEl) this._pickerEl.remove();
        this._pickerEl = null;
        this._picker = null;
    }

    // ========== Shared range, cursor, gestures ==========

    _setRange(r) {
        if (!this._data) return;
        this._range = FlightPlotsData.clamp(r, this._bounds);
        for (const c of this._charts) {
            if (!c) continue;
            c.options.scales.x.min = this._range.min;
            c.options.scales.x.max = this._range.max;
            c.update('none');
        }
        if (this._overview) this._overview.setRange(this._range);
    }

    _zoomButton(factor) {
        if (!this._data) return;
        const centre = (this._range.min + this._range.max) / 2;
        this._setRange(FlightPlotsData.zoom(this._range, factor, centre, this._bounds));
    }

    /** Whole flight: the full range, and the cursor is cleared (keys show names only). */
    _reset() {
        if (!this._data) return;
        this._readoutT = null;
        this._updateKeys();
        this._setRange(this._bounds);
    }

    /** Place the cursor on the sample nearest ms: a line on every lane, and every key reads it. */
    _setReadout(ms) {
        if (!this._data || !Number.isFinite(ms)) return;
        const idx = FlightPlotsData.indexAt(this._data.times, ms);
        if (idx < 0) return;
        this._readoutT = this._data.times[idx];
        this._updateKeys();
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
                g.lastDist = Math.max(FlightPlots.PINCH_MIN_PX, Math.abs(a.x - b.x));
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
                // Floor the horizontal gap: fingers stacked one above the other (one on each of two
                // lanes) would otherwise turn a few px of jitter into a several-fold zoom jump.
                const d = Math.max(FlightPlots.PINCH_MIN_PX, Math.abs(a.x - b.x));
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
        // Capture lost without a pointerup (it still reaches us while the canvas is in the page).
        container.addEventListener('lostpointercapture', (e) => end(e, true));
        // A replaced canvas never sends its pointerup here: _destroyCharts forgets every finger.
        this._forgetPointers = () => { ptrs.clear(); g = null; };
    }
}
