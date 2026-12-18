/**
 * FlyTab — Logbook
 * Auto-generates logbook entries when flight recording stops.
 * Manual entry creation and editing via form overlay.
 * Stores entries in IndexedDB (local), syncs to flywhere.app when online.
 */

class Logbook {
    // 'flypi'/'flypi-flights' are legacy names from the deprecated FlyPi/iPad
    // predecessor product (see CLAUDE.md) — see the matching note in
    // web/shared/trip-store.js, which independently hardcodes these same
    // three literals and must stay in exact sync with any change here.
    static IDB_STORE = 'flypi_logbook';
    static IDB_NAME = 'flypi-flights';
    static IDB_VERSION = 5;
    static IDB_ML_STORE = 'flypi_ml_logs';
    // Server pull: rows per request (the server returns at most 1,000 whatever is asked) and a
    // bound on requests per pull (50 x 1,000 rows) so a misbehaving server cannot loop it.
    static PULL_PAGE_SIZE = 1000;
    static PULL_MAX_PAGES = 50;

    /**
     * @param {NasrDB} nasrDb - NasrDB instance for airport lookups
     */
    constructor(nasrDb) {
        this._nasrDb = nasrDb;
        this._syncQueue = [];
        this._syncInProgress = false;
        this._visible = false;
        // MainActivity's 'flytab:screen' { onScreen }: document.visibilityState is
        // always 'visible' since KeepAliveWebView.
        this._onScreen = true;
        window.addEventListener('flytab:screen', (e) => { this._onScreen = e?.onScreen !== false; });

        // Config
        const cfg = CockpitConfig.get('logbook');
        this._autoCreate = cfg.autoCreate !== false;
        this._defaultConditions = cfg.defaultConditions || 'VFR';
        this._trackHobbs = cfg.trackHobbs !== false;
        this._hobbsSource = cfg.hobbsSource || 'engine_hours';

        // Build overlay DOM
        this._buildDOM();

        // Listen for FlightSync stop events (capture_v5 recording stopped)
        if (this._autoCreate) {
            window.addEventListener('flightsync:stopped', (e) => {
                this._onCaptureStopped(e.detail);
            });
        }
    }

    // ========== Overlay UI ==========

    show() {
        console.warn('[Logbook] show() called');
        this._el.classList.add('visible');
        this._visible = true;
        this._setMapControlsVisible(false);
        // Fetch from server in background, then render.
        // Guard: if a sync is already in progress, skip the fetch to avoid two
        // concurrent reconciliation passes writing against the same IDB store.
        if (this._syncInProgress) {
            this._showActiveTab();
        } else {
            this._fetchFromServer().finally(() => this._showActiveTab());
        }
    }

    hide() {
        this._el.classList.remove('visible');
        this._visible = false;
        this._setMapControlsVisible(true);
    }

    toggle() {
        this._visible ? this.hide() : this.show();
    }

    _setMapControlsVisible(visible) {
        document.querySelectorAll('.leaflet-control-container')
            .forEach(c => c.style.display = visible ? '' : 'none');
    }

    _buildDOM() {
        this._el = document.createElement('div');
        this._el.className = 'logbook-page';
        this._el.innerHTML = `
            <div class="logbook-header">
                <span class="logbook-title">Pilot Logbook</span>
                <div class="logbook-header-actions">
                    <button class="logbook-btn logbook-add-btn">+ NEW</button>
                    <button class="logbook-btn logbook-sync-btn">SYNC</button>
                    <button class="btn-close logbook-close">\u2715</button>
                </div>
            </div>
            <div class="logbook-tabs">
                <button class="logbook-tab active" data-tab="flights">Flights</button>
                <button class="logbook-tab" data-tab="currency">Currency</button>
                <button class="logbook-tab" data-tab="oil">Oil</button>
                <button class="logbook-tab" data-tab="ml">ML</button>
            </div>
            <div class="logbook-body"></div>
        `;
        this._body = this._el.querySelector('.logbook-body');
        this._activeTab = 'flights';

        const closeBtn = this._el.querySelector('.logbook-close');
        closeBtn.addEventListener('click', () => this.hide());
        closeBtn.addEventListener('touchend', (e) => { e.preventDefault(); this.hide(); });

        const addBtn = this._el.querySelector('.logbook-add-btn');
        wireTap(addBtn, () => {
            if (this._activeTab === 'oil') this._showOilForm(null);
            else if (this._activeTab !== 'ml') this._showForm(null);
        });

        const syncBtn = this._el.querySelector('.logbook-sync-btn');
        wireTap(syncBtn, () => {
            syncBtn.textContent = '...';
            this.syncWhenOnline().finally(() => {
                syncBtn.textContent = 'SYNC';
                this._showActiveTab();
            });
        });

        // Tab switching
        this._el.querySelectorAll('.logbook-tab').forEach(tab => {
            wireTap(tab, () => {
                this._el.querySelectorAll('.logbook-tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                this._activeTab = tab.dataset.tab;
                // Update + NEW button label
                const addBtn = this._el.querySelector('.logbook-add-btn');
                if (this._activeTab === 'oil') addBtn.textContent = '+ OIL';
                else if (this._activeTab === 'currency' || this._activeTab === 'ml') addBtn.style.display = 'none';
                else { addBtn.textContent = '+ NEW'; addBtn.style.display = ''; }
                if (this._activeTab !== 'currency' && this._activeTab !== 'ml') addBtn.style.display = '';
                this._showActiveTab();
            });
        });

        document.body.appendChild(this._el);
    }

    _showActiveTab() {
        if (this._activeTab === 'flights') this._renderList();
        else if (this._activeTab === 'currency') this._renderCurrency();
        else if (this._activeTab === 'oil') this._renderOil();
        else if (this._activeTab === 'ml') this._renderML();
    }

    // ========== Entry List ==========

    async _renderList() {
        const entries = await this.getEntries({ limit: 50 });

        if (entries.length === 0) {
            this._body.innerHTML = `
                <div class="logbook-empty">
                    No flights recorded yet.<br>
                    Entries are created automatically when a flight recording stops,<br>
                    or tap <b>+ NEW</b> to add a manual entry.
                </div>`;
            return;
        }

        // Summary row
        const totalHrs = entries.reduce((s, e) => s + (e.flight_time_hours || e.total_time || 0), 0);
        const totalLdg = entries.reduce((s, e) => s + (e.day_landings_full_stop || 0) + (e.night_landings_full_stop || 0), 0);
        const unsyncedCount = entries.filter(e => !e.synced && !e.draft).length;
        const draftCount = entries.filter(e => e.draft).length;

        let html = `<div class="logbook-summary">
            <span>${entries.length} flights</span>
            <span>${totalHrs.toFixed(1)} hrs</span>
            <span>${totalLdg} landings</span>
            ${draftCount > 0 ? `<span class="logbook-draft-count">${draftCount} draft</span>` : ''}
            ${unsyncedCount > 0 ? `<span class="logbook-unsynced">${unsyncedCount} unsynced</span>` : ''}
        </div>`;

        html += entries.map(e => {
            const dep = e.departure_icao || e.from_airport || '????';
            const dest = e.destination_icao || e.to_airport || '????';
            const hrs = e.flight_time_hours || e.total_time || 0;
            const tail = e.aircraft_tail || e.aircraft_id || '';
            const cond = e.conditions || '';
            const ldg = (e.day_landings_full_stop || 0) + (e.night_landings_full_stop || 0);
            const isDraft = !!e.draft;
            const sourceLabel = isDraft ? 'DRAFT' : (e.source === 'flypi' ? 'AUTO' : '');
            const syncDot = e.synced ? '' : '<span class="logbook-unsync-dot"></span>';

            return `<div class="logbook-entry ${isDraft ? 'logbook-draft' : ''}" data-id="${e.id}">
                <span class="logbook-date">${e.date}</span>${syncDot}
                <span class="logbook-route">${dep}\u2192${dest}</span>
                <span class="logbook-detail">${hrs}h</span>
                ${ldg > 0 ? `<span class="logbook-detail">${ldg}ldg</span>` : ''}
                ${cond ? `<span class="logbook-detail">${cond}</span>` : ''}
                ${sourceLabel ? `<span class="logbook-source ${isDraft ? 'logbook-source-draft' : ''}">${sourceLabel}</span>` : ''}
                <span class="logbook-entry-spacer"></span>
                <button class="logbook-btn logbook-edit-btn" data-id="${e.id}">${isDraft ? 'REVIEW' : 'EDIT'}</button>
                <button class="logbook-btn logbook-delete-btn" data-id="${e.id}">DEL</button>
            </div>`;
        }).join('');

        this._body.innerHTML = html;

        // Wire edit buttons
        this._body.querySelectorAll('.logbook-edit-btn').forEach(btn => {
            wireTap(btn, () => {
                const entry = entries.find(e => e.id === btn.dataset.id);
                if (entry) this._showForm(entry);
            });
        });

        // Wire delete buttons — two-tap confirm
        this._body.querySelectorAll('.logbook-delete-btn').forEach(btn => {
            let confirmPending = false;
            let confirmTimer = null;
            wireTap(btn, async () => {
                if (confirmPending) {
                    // Second tap — delete
                    clearTimeout(confirmTimer);
                    const entry = entries.find(e => e.id === btn.dataset.id);
                    if (entry) {
                        await this.deleteEntry(entry.id);
                        this._renderList();
                    }
                } else {
                    // First tap — show confirm
                    confirmPending = true;
                    btn.textContent = '?';
                    btn.style.background = 'var(--status-danger)';
                    btn.style.color = 'var(--text-on-dark)';
                    // Reset after 3 seconds if not confirmed
                    confirmTimer = setTimeout(() => {
                        confirmPending = false;
                        btn.textContent = 'DEL';
                        btn.style.background = '';
                        btn.style.color = '';
                    }, 3000);
                }
            });
        });
    }

    // ========== Entry Form (New + Edit) ==========

    _showForm(entry) {
        // Remove existing form overlay
        document.getElementById('logbookForm')?.remove();

        const isEdit = !!entry;
        const e = entry || {};
        // A new entry defaults to the pilot's local date (not UTC, which is tomorrow on a US evening).
        const today = IfrCurrency.localToday();

        const overlay = document.createElement('div');
        overlay.id = 'logbookForm';
        overlay.className = 'logbook-form-overlay';

        overlay.innerHTML = `
            <div class="logbook-form-header">
                <span>${isEdit ? 'Edit Flight' : 'New Flight'}</span>
                <button class="btn-close logbook-form-cancel">\u2715</button>
            </div>
            <div class="logbook-form-body">
                <div class="lb-form-section">Flight Info</div>
                <div class="lb-form-row">
                    <label>Date<input type="date" name="date" value="${e.date || today}"></label>
                    <label>Conditions
                        <select name="conditions">
                            <option value="VFR" ${(e.conditions || this._defaultConditions) === 'VFR' ? 'selected' : ''}>VFR</option>
                            <option value="IFR" ${e.conditions === 'IFR' ? 'selected' : ''}>IFR</option>
                            <option value="SVFR" ${e.conditions === 'SVFR' ? 'selected' : ''}>SVFR</option>
                        </select>
                    </label>
                </div>
                <div class="lb-form-row">
                    <label>From<input type="text" name="from_airport" value="${e.departure_icao || e.from_airport || ''}" placeholder="KLKR" maxlength="10" autocapitalize="characters"></label>
                    <label>To<input type="text" name="to_airport" value="${e.destination_icao || e.to_airport || ''}" placeholder="KUZA" maxlength="10" autocapitalize="characters"></label>
                </div>
                <div class="lb-form-row">
                    <label>Route<input type="text" name="route" value="${this._escHtml(e.route || '')}" placeholder="DCT"></label>
                </div>
                <div class="lb-form-row">
                    <label>Aircraft<input type="text" name="aircraft_id" value="${e.aircraft_tail || e.aircraft_id || CockpitConfig.aircraft('tail') || ''}" maxlength="10" autocapitalize="characters"></label>
                </div>

                <div class="lb-form-section">Times</div>
                <div class="lb-form-row lb-form-4col">
                    <label>Out<input type="text" name="time_out" value="${e.time_out || ''}" placeholder="HH:MM"></label>
                    <label>Off<input type="text" name="time_off" value="${e.time_off || ''}" placeholder="HH:MM"></label>
                    <label>On<input type="text" name="time_on" value="${e.time_on || ''}" placeholder="HH:MM"></label>
                    <label>In<input type="text" name="time_in" value="${e.time_in || ''}" placeholder="HH:MM"></label>
                </div>

                <div class="lb-form-section">Hours</div>
                <div class="lb-form-row lb-form-3col">
                    <label>Total<input type="number" name="total_time" value="${e.flight_time_hours || e.total_time || ''}" step="0.1" min="0"></label>
                    <label>PIC<input type="number" name="pic" value="${e.pic || ''}" step="0.1" min="0"></label>
                    <label>XC<input type="number" name="cross_country" value="${e.cross_country || ''}" step="0.1" min="0"></label>
                </div>
                <div class="lb-form-row lb-form-3col">
                    <label>Night<input type="number" name="night" value="${e.night || ''}" step="0.1" min="0"></label>
                    <label>Act Inst<input type="number" name="actual_instrument" value="${e.actual_instrument || ''}" step="0.1" min="0"></label>
                    <label>Sim Inst<input type="number" name="simulated_instrument" value="${e.simulated_instrument || ''}" step="0.1" min="0"></label>
                </div>
                <div class="lb-form-row lb-form-3col">
                    <label>Solo<input type="number" name="solo" value="${e.solo || ''}" step="0.1" min="0"></label>
                    <label>Dual Rcvd<input type="number" name="dual_received" value="${e.dual_received || ''}" step="0.1" min="0"></label>
                    <label>Dual Given<input type="number" name="dual_given" value="${e.dual_given || ''}" step="0.1" min="0"></label>
                </div>

                <div class="lb-form-section">Landings &amp; Approaches</div>
                <div class="lb-form-row lb-form-4col">
                    <label>Day T/O<input type="number" name="day_takeoffs" value="${e.day_takeoffs || ''}" min="0"></label>
                    <label>Day Ldg<input type="number" name="day_landings_full_stop" value="${e.day_landings_full_stop || ''}" min="0"></label>
                    <label>Night T/O<input type="number" name="night_takeoffs" value="${e.night_takeoffs || ''}" min="0"></label>
                    <label>Night Ldg<input type="number" name="night_landings_full_stop" value="${e.night_landings_full_stop || ''}" min="0"></label>
                </div>
                <div class="lb-form-row lb-form-3col">
                    <label>Holds<input type="number" name="holds" value="${e.holds || ''}" min="0"></label>
                    <label>Appr 1<input type="text" name="approach_1" value="${this._escHtml(e.approach_1 || '')}" placeholder="ILS 19"></label>
                    <label>Appr 2<input type="text" name="approach_2" value="${this._escHtml(e.approach_2 || '')}" placeholder="RNAV 1"></label>
                </div>

                <div class="lb-form-section">Hobbs / Tach</div>
                <div class="lb-form-row lb-form-4col">
                    <label>Hobbs Out<input type="number" name="hobbs_start" value="${e.hobbs_start || ''}" step="0.1" min="0"></label>
                    <label>Hobbs In<input type="number" name="hobbs_end" value="${e.hobbs_end || ''}" step="0.1" min="0"></label>
                    <label>Tach Out<input type="number" name="tach_start" value="${e.tach_start || ''}" step="0.1" min="0"></label>
                    <label>Tach In<input type="number" name="tach_end" value="${e.tach_end || ''}" step="0.1" min="0"></label>
                </div>

                <div class="lb-form-section">People &amp; Notes</div>
                <div class="lb-form-row">
                    <label>Instructor<input type="text" name="instructor_name" value="${this._escHtml(e.instructor_name || '')}"></label>
                    <label>Passengers<input type="text" name="person_1" value="${this._escHtml(e.person_1 || '')}"></label>
                </div>
                <div class="lb-form-row">
                    <label>Notes<textarea name="notes" rows="2">${this._escHtml(e.notes || e.pilot_comments || '')}</textarea></label>
                </div>

                <div class="lb-form-actions">
                    <button class="logbook-btn logbook-form-save">SAVE</button>
                    <button class="logbook-btn logbook-form-cancel-btn">CANCEL</button>
                </div>
            </div>
        `;

        this._el.appendChild(overlay);

        // PLOT ENGINE DATA: only when editing an entry whose csvFilename is a plain file name
        // (csvFilename is untrusted: built with textContent, never markup)
        if (isEdit && typeof e.csvFilename === 'string' && /^[A-Za-z0-9_-]+\.csv$/.test(e.csvFilename)) {
            const plotBtn = document.createElement('button');
            plotBtn.className = 'logbook-btn logbook-form-plot';
            plotBtn.textContent = 'PLOT ENGINE DATA';
            const csvName = e.csvFilename;
            wireTap(plotBtn, () => window.app?.flightPlots?.open(csvName));
            overlay.querySelector('.lb-form-actions').appendChild(plotBtn);
        }

        // Wire cancel
        const cancelBtns = overlay.querySelectorAll('.logbook-form-cancel, .logbook-form-cancel-btn');
        cancelBtns.forEach(btn => {
            wireTap(btn, () => overlay.remove());
        });

        // Wire save
        const saveBtn = overlay.querySelector('.logbook-form-save');
        wireTap(saveBtn, async () => {
            saveBtn.textContent = '...';
            saveBtn.disabled = true;
            try {
                await this._saveFormData(overlay, entry);
                overlay.remove();
                this._renderList();
            } catch (err) {
                console.error('[Logbook] Save failed:', err);
                saveBtn.textContent = 'SAVE';
                saveBtn.disabled = false;
            }
        });

        // Auto-uppercase airport fields
        overlay.querySelectorAll('input[autocapitalize="characters"]').forEach(inp => {
            inp.addEventListener('input', () => { inp.value = inp.value.toUpperCase(); });
        });
    }

    async _saveFormData(overlay, existingEntry) {
        const form = overlay.querySelector('.logbook-form-body');
        const getValue = (name) => {
            const el = form.querySelector(`[name="${name}"]`);
            if (!el) return undefined;
            const v = el.value.trim();
            return v === '' ? undefined : v;
        };
        const getNum = (name) => {
            const v = getValue(name);
            if (v === undefined) return undefined;
            const n = parseFloat(v);
            return isNaN(n) ? undefined : n;
        };
        const getInt = (name) => {
            const v = getValue(name);
            if (v === undefined) return undefined;
            const n = parseInt(v, 10);
            return isNaN(n) ? undefined : n;
        };

        const fields = {
            date: getValue('date'),
            from_airport: getValue('from_airport'),
            to_airport: getValue('to_airport'),
            departure_icao: getValue('from_airport'),
            destination_icao: getValue('to_airport'),
            route: getValue('route'),
            aircraft_id: getValue('aircraft_id'),
            aircraft_tail: getValue('aircraft_id'),
            conditions: getValue('conditions'),
            time_out: getValue('time_out'),
            time_off: getValue('time_off'),
            time_on: getValue('time_on'),
            time_in: getValue('time_in'),
            total_time: getNum('total_time'),
            flight_time_hours: getNum('total_time'),
            pic: getNum('pic'),
            cross_country: getNum('cross_country'),
            night: getNum('night'),
            actual_instrument: getNum('actual_instrument'),
            simulated_instrument: getNum('simulated_instrument'),
            solo: getNum('solo'),
            dual_received: getNum('dual_received'),
            dual_given: getNum('dual_given'),
            day_takeoffs: getInt('day_takeoffs'),
            day_landings_full_stop: getInt('day_landings_full_stop'),
            night_takeoffs: getInt('night_takeoffs'),
            night_landings_full_stop: getInt('night_landings_full_stop'),
            holds: getInt('holds'),
            approach_1: getValue('approach_1'),
            approach_2: getValue('approach_2'),
            hobbs_start: getNum('hobbs_start'),
            hobbs_end: getNum('hobbs_end'),
            tach_start: getNum('tach_start'),
            tach_end: getNum('tach_end'),
            instructor_name: getValue('instructor_name'),
            person_1: getValue('person_1'),
            notes: getValue('notes'),
            pilot_comments: getValue('notes'),
        };

        // Remove undefined fields
        for (const k of Object.keys(fields)) {
            if (fields[k] === undefined) delete fields[k];
        }

        if (existingEntry) {
            // Edit existing — clear draft flag (pilot has reviewed)
            fields.draft = false;
            await this.updateEntry(existingEntry.id, fields);
            console.log(`[Logbook] Entry updated: ${existingEntry.id}`);
        } else {
            // New manual entry
            const manualId = crypto.randomUUID ? crypto.randomUUID() : `lb-${Date.now()}`;
            const entry = {
                id: manualId,
                session_id: manualId,  // dedup key
                ...fields,
                source: 'manual',
                created_at: new Date().toISOString(),
                synced: false,
            };

            // Look up airport names
            if (entry.from_airport) {
                try {
                    const apt = await this._nasrDb.getAirport(entry.from_airport);
                    if (apt) entry.departure_name = apt.name;
                } catch { /* */ }
            }
            if (entry.to_airport) {
                try {
                    const apt = await this._nasrDb.getAirport(entry.to_airport);
                    if (apt) entry.destination_name = apt.name;
                } catch { /* */ }
            }

            await this._saveEntry(entry);
            console.log(`[Logbook] Manual entry created: ${entry.from_airport} -> ${entry.to_airport}`);
        }

        // Queue sync
        if (this._autoSync()) this.syncWhenOnline();
    }

    // ========== Auto-create from Flight Recording ==========

    /**
     * 'YYYYMMDD_DEP-DEST.csv' (or '..._DEP-DEST_2.csv', a second same-route flight
     * that day -- FlightRecorder never overwrites) -> { date, dep, dest }, or null.
     * ICAO/FAA ids are letters and digits only; the _N suffix is not part of dest.
     */
    static parseFlightFilename(name) {
        const m = String(name || '').match(/^(\d{8})_([A-Za-z0-9]+)-([A-Za-z0-9]+)(?:_\d+)?(?:\.csv)?$/i);
        if (!m) return null;
        const d = m[1];
        return { date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, dep: m[2], dest: m[3] };
    }

    async createEntry(csvFilename, flightDetail = {}) {
        // Prefer dep/dest from the recorder event (already resolved via NASR spatial lookup).
        // Fall back to filename parsing for manually-created entries.
        let depIcao = flightDetail.depIcao || 'UNKN';
        let destIcao = flightDetail.destIcao || 'UNKN';
        // The pilot's local date of the start (7:30 pm Central on Jan 31 is Jan 31, though 01:30Z is
        // Feb 1). The out time stays Zulu and the recording's file name keeps the UTC date.
        const start = flightDetail.startTime ? new Date(flightDetail.startTime) : null;
        const startOk = start !== null && Number.isFinite(start.getTime());
        let dateStr = startOk ? IfrCurrency.localToday(start) : IfrCurrency.localToday();

        if ((depIcao === 'UNKN' || destIcao === 'UNKN') && csvFilename) {
            const parsed = Logbook.parseFlightFilename(csvFilename);
            if (parsed) {
                // The file name's date is the UTC date of the start: only when there is no start time.
                if (!startOk) dateStr = parsed.date;
                if (depIcao === 'UNKN') depIcao = parsed.dep;
                if (destIcao === 'UNKN') destIcao = parsed.dest;
            }
        }

        // Final fallback: read departure/destination from the active route the pilot built.
        // This is the most reliable source — always set when the pilot plans a flight —
        // and doesn't require Stratux, NASR, or the local file server to all be working.
        if (depIcao === 'UNKN' || destIcao === 'UNKN') {
            try {
                const activePlan = JSON.parse(localStorage.getItem('flypi_active_plan') || 'null');
                const fp = activePlan?.flight_plan;
                if (fp) {
                    if (depIcao === 'UNKN' && fp.departure) depIcao = fp.departure;
                    if (destIcao === 'UNKN' && fp.destination) destIcao = fp.destination;
                }
            } catch { /* ignore */ }
        }

        let depName = depIcao, destName = destIcao;
        try {
            const dep = await this._nasrDb.getAirport(depIcao);
            if (dep) depName = dep.name;
        } catch { /* */ }
        try {
            const dest = await this._nasrDb.getAirport(destIcao);
            if (dest) destName = dest.name;
        } catch { /* */ }

        const route = await this._getRouteString();

        // Duration from recorder event (authoritative). No fallback to enginePanel.
        const flightTimeHours = flightDetail.durationHours || 0;

        // From the recorder when it has them: they include the part of a flight
        // from before a restart, and a recording closed out at the next launch has
        // no ML log in this session at all (#188).
        // A closed-out recording: only the counts its run saved -- the live log is
        // this session's, possibly the next flight's (review 2026-10-29).
        const closedOut = flightDetail.closedOut === true;
        const mlSummary = (flightDetail.mlCounts && typeof EngineMLBridge !== 'undefined')
            ? EngineMLBridge.summaryFromCounts(flightDetail.mlCounts)
            : (closedOut ? null : (window.engineML?.getFlightSummary() || null));

        const entryId = crypto.randomUUID ? crypto.randomUUID() : `lb-${Date.now()}`;
        const entry = {
            id: entryId,
            session_id: entryId,  // stable dedup key — server uses this to prevent re-inserts on retry
            date: dateStr,
            departure_icao: depIcao,
            departure_name: depName,
            destination_icao: destIcao,
            destination_name: destName,
            from_airport: depIcao,
            to_airport: destIcao,
            time_out: flightDetail.startTime ? flightDetail.startTime.slice(11, 16) + 'Z' : '',
            time_in: flightDetail.endTime ? flightDetail.endTime.slice(11, 16) + 'Z' : '',
            // `date` is the pilot's local date (IfrCurrency.recordedUtcStart); before v13.57 it was UTC.
            date_basis: 'local',
            route: route,
            flight_time_hours: flightTimeHours,
            total_time: flightTimeHours,
            conditions: this._defaultConditions,
            aircraft_tail: CockpitConfig.aircraft('tail') || 'N00000',
            aircraft_id: CockpitConfig.aircraft('tail') || 'N00000',
            aircraft_type: CockpitConfig.aircraft('type') || 'Unknown',
            point_count: flightDetail.rowCount || 0,
            source: 'flypi',
            draft: true,    // Draft until pilot reviews and edits
            created_at: new Date().toISOString(),
            synced: false,
            csvFilename: csvFilename,
            notes: '',
            custom_fields: mlSummary ? { engineml_summary: mlSummary } : {},
        };

        if (this._trackHobbs) {
            const prevHobbs = await this._getLastHobbs();
            entry.hobbs_start = prevHobbs;
            entry.hobbs_end = Math.round((prevHobbs + flightTimeHours) * 100) / 100;
        }

        await this._saveEntry(entry);
        console.log(`[Logbook] Auto entry (draft): ${depIcao} -> ${destIcao}, ${flightTimeHours}h`);

        if (!closedOut) {
            // Save full ML ring buffer linked to this entry
            this._saveMLLog(entry.id).catch(() => {});

            // getFullLog() above already copied the ring buffer synchronously, so it's
            // safe to clear now — otherwise the ML tab's "Current Session (Live)" card
            // keeps showing this finished flight as in-progress until the next one starts.
            window.engineML?.clearLog();
        }
        // closedOut: its per-second ML log is rebuilt from the CSV (_rebuildMissingMLSummaries).

        // Don't auto-sync drafts — pilot must review first
        return entry;
    }

    async _saveMLLog(entryId) {
        const log = window.engineML?.getFullLog();
        if (!log?.length) return;
        try {
            const db = await this._openIdb();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(Logbook.IDB_ML_STORE, 'readwrite');
                tx.objectStore(Logbook.IDB_ML_STORE).put({
                    id: entryId,
                    captured_at: new Date().toISOString(),
                    samples: log,
                });
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => { db.close(); reject(tx.error); };
            });
            console.log(`[Logbook] ML log saved — ${log.length} samples for entry ${entryId}`);
        } catch (err) {
            console.warn('[Logbook] ML log save failed:', err);
        }
    }

    // ========== ML summaries rebuilt from flight CSVs (#188) ==========

    // From v11.15 (2026-10-14) a recording still open when FlyTab closed was
    // closed out at the next launch without its Engine ML summary or per-second
    // log, and a resumed one kept only the part after the restart. The flight CSV
    // has the same data in its ml_* columns. What is rebuilt is kept in the ML
    // log store (IDB_ML_STORE record: samples, summary), never in the logbook
    // entry: editing entries would mean syncing them.
    static ML_REBUILD_FROM = '2026-10-14';
    // Entries already looked at (complete, no ML data in the CSV, or done): not read again
    static ML_REBUILD_TRIED_KEY = 'flytab_ml_rebuild_tried';

    /**
     * { counts, summary, samples } from a flight CSV's ml_* columns, or null if
     * it has none. Each EDM second once (the recorder can write a second twice),
     * as engineML logs it. counts: EngineMLBridge.getFlightCounts() fields;
     * samples: engineML's log format { t, ph, sc, an, lt }, t from the first row.
     */
    static mlFromCsv(text) {
        if (typeof text !== 'string' || typeof EngineMLBridge === 'undefined') return null;
        const lines = text.split(/\r?\n/);
        const header = lines[0].split(',');
        const col = (name) => header.indexOf(name);
        const iTime = col('Zulu_Time'), iDate = col('date');
        const iPh = col('ml_phase'), iSc = col('ml_score'), iAn = col('ml_anomaly'), iLt = col('ml_latency_ms');
        if (iPh < 0 || iSc < 0 || iAn < 0) return null;

        const seen = new Set();
        const samples = [];
        const phases = {};
        let anomalies = 0, latSum = 0, latN = 0, t0 = null, prevMs = null;
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];
            if (!line || line === lines[0]) continue;          // blank, or the header written again
            const f = line.split(',');
            if (f.length !== header.length) continue;
            let ms = iTime >= 0 && iDate >= 0 ? Logbook._csvRowMs(f[iDate], f[iTime]) : null;
            if (ms != null) {
                const key = f[iDate] + ' ' + f[iTime];
                if (seen.has(key)) continue;
                seen.add(key);
                // Tablet date + EDM Zulu time: a wrong date across 00:00Z is a ±24 h jump
                if (prevMs != null && ms < prevMs - 43200000) ms += 86400000;
                else if (prevMs != null && ms > prevMs + 43200000) ms -= 86400000;
                prevMs = ms;
                if (t0 == null) t0 = ms;
            }
            const ph = f[iPh];
            if (!/^[a-z_]{1,32}$/.test(ph)) continue;           // ML not running yet
            const sc = parseFloat(f[iSc]);
            const lt = parseFloat(f[iLt]);
            const s = {
                t: ms != null ? Math.round((ms - t0) / 1000) : (samples.length ? samples[samples.length - 1].t + 1 : 0),
                ph,
                sc: Number.isFinite(sc) ? Math.round(sc * 1000) / 1000 : null,
                an: f[iAn] === '1' ? 1 : 0,
            };
            if (iLt >= 0 && Number.isFinite(lt)) s.lt = lt;
            samples.push(s);
            phases[ph] = (phases[ph] || 0) + 1;
            if (s.an) anomalies++;
            if (s.lt != null) { latSum += s.lt; latN++; }
        }
        if (!samples.length) return null;
        const counts = {
            samples: samples.length,
            duration_s: Math.max(0, samples[samples.length - 1].t),
            anomaly_count: anomalies,
            latency_sum_ms: latSum,
            latency_n: latN,
            phases,
            advisory_count: null,                               // not in the CSV
        };
        const summary = EngineMLBridge.summaryFromCounts(counts);
        if (!summary) return null;
        summary.source = 'csv';
        return { counts, summary, samples };
    }

    /** ms for a CSV row's date ('2026-10-22') + Zulu_Time ('1:16:27 PM'), or null. */
    static _csvRowMs(date, time) {
        const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
        const t = /^(\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(time || '');
        if (!d || !t) return null;
        const h = (+t[1] % 12) + (t[4] === 'PM' ? 12 : 0);
        return Date.UTC(+d[1], +d[2] - 1, +d[3], h, +t[2], +t[3]);
    }

    /** Entries since ML_REBUILD_FROM with a valid CSV name. */
    static _mlRebuildCandidates(entries) {
        return (entries || []).filter((e) => e && !e.deleted_at
            && typeof e.date === 'string' && e.date >= Logbook.ML_REBUILD_FROM
            && typeof e.csvFilename === 'string' && /^[A-Za-z0-9_-]+\.csv$/.test(e.csvFilename));
    }

    /** id -> summary rebuilt from the CSV, for entries without one of their own. */
    async _rebuiltMLSummaries(entries) {
        const out = new Map();
        const ids = Logbook._mlRebuildCandidates(entries)
            .filter((e) => !e.custom_fields?.engineml_summary).map((e) => e.id);
        if (!ids.length) return out;
        try {
            for (const [id, rec] of await this._getMLRecords(ids)) {
                const s = rec?.summary;
                if (s && Number.isFinite(s.samples) && s.samples > 0) out.set(id, s);
            }
        } catch (err) {
            console.warn('[Logbook] Rebuilt ML summaries not read:', err);
        }
        return out;
    }

    /** id -> IDB_ML_STORE record (missing ids left out). One read transaction. */
    async _getMLRecords(ids) {
        const db = await this._openIdb();
        return new Promise((resolve, reject) => {
            const out = new Map();
            const tx = db.transaction(Logbook.IDB_ML_STORE, 'readonly');
            const store = tx.objectStore(Logbook.IDB_ML_STORE);
            for (const id of ids) {
                const req = store.get(id);
                req.onsuccess = () => { if (req.result) out.set(id, req.result); };
            }
            tx.oncomplete = () => { db.close(); resolve(out); };
            tx.onerror = () => { db.close(); reject(tx.error); };
            tx.onabort = () => { db.close(); reject(tx.error || new Error('IDB transaction aborted')); };
        });
    }

    /**
     * For entries since ML_REBUILD_FROM: a missing summary, or a missing or
     * partial per-second log (fewer samples than the summary counts), is rebuilt
     * from the flight CSV. Resolves the number of summaries added. One run at a time.
     */
    _rebuildMissingMLSummaries(entries) {
        if (typeof EngineMLBridge === 'undefined') return Promise.resolve(0);
        if (this._mlRebuildRun) return this._mlRebuildRun;
        this._mlRebuildRun = (async () => {
            let tried;
            try { tried = new Set(JSON.parse(localStorage.getItem(Logbook.ML_REBUILD_TRIED_KEY) || '[]')); }
            catch { tried = new Set(); }
            const todo = Logbook._mlRebuildCandidates(entries).filter((e) => !tried.has(e.id));
            if (!todo.length) return 0;
            const records = await this._getMLRecords(todo.map((e) => e.id));
            let added = 0, triedChanged = false;
            for (const e of todo) {
                const rec = records.get(e.id);
                const own = e.custom_fields?.engineml_summary;
                const needSummary = !own && !rec?.summary;
                const want = own?.samples ?? rec?.summary?.samples ?? 0;
                const needLog = !rec?.samples?.length || rec.samples.length < want;
                if (!needSummary && !needLog) { tried.add(e.id); triedChanged = true; continue; }
                let text;
                try {
                    const resp = await fetch(`http://localhost:9090/flights/${e.csvFilename}`, {
                        cache: 'no-store',
                        signal: AbortSignal.timeout(15000),
                    });
                    // Not there (renamed, or not copied back yet) or file server trouble:
                    // look again next time; a missing file is answered at once
                    if (!resp.ok) continue;
                    text = await resp.text();
                } catch { continue; }
                const ml = Logbook.mlFromCsv(text);
                if (ml) {
                    try {
                        if (await this._mergeMLRecord(e.id, ml, needSummary)) {
                            added++;
                            if (typeof DiagLog !== 'undefined') DiagLog.log('logbook', `ML summary rebuilt from ${e.csvFilename} (${ml.summary.samples} samples) for entry ${e.id}`);
                        }
                    } catch (err) {
                        console.warn('[Logbook] ML rebuild not saved:', err);
                        continue;                               // next time
                    }
                }
                tried.add(e.id); triedChanged = true;
            }
            if (triedChanged) {
                try { localStorage.setItem(Logbook.ML_REBUILD_TRIED_KEY, JSON.stringify([...tried].slice(-500))); }
                catch { /* storage full: looked at again next time */ }
            }
            return added;
        })().finally(() => { this._mlRebuildRun = null; });
        return this._mlRebuildRun;
    }

    /**
     * Adds the CSV's summary (if `withSummary` and the record has none) and its
     * per-second log (if longer than the record's) to an entry's ML record.
     * Resolves true if a summary was added.
     */
    async _mergeMLRecord(id, ml, withSummary) {
        const db = await this._openIdb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(Logbook.IDB_ML_STORE, 'readwrite');
            const store = tx.objectStore(Logbook.IDB_ML_STORE);
            let addedSummary = false;
            const req = store.get(id);
            req.onsuccess = () => {
                const cur = req.result || null;
                const next = { ...(cur || {}), id, captured_at: cur?.captured_at || new Date().toISOString() };
                let changed = false;
                if (withSummary && !cur?.summary) { next.summary = ml.summary; addedSummary = changed = true; }
                if (!(cur?.samples?.length >= ml.samples.length)) {
                    next.samples = ml.samples;
                    next.samples_source = 'csv';
                    changed = true;
                }
                if (changed) store.put(next);
            };
            tx.oncomplete = () => { db.close(); resolve(addedSummary); };
            tx.onerror = () => { db.close(); reject(tx.error); };
            tx.onabort = () => { db.close(); reject(tx.error || new Error('IDB transaction aborted')); };
        });
    }

    // ========== Data Access ==========

    /**
     * Newest first: by date (created_at when there is none), then by out time.
     * Recorded entries store "18:09Z", ForeFlight imports "21:26"; an entry
     * with no out time goes last in its day, newest created first. Sorting on
     * the date alone left a day's entries in IndexedDB order (10/27/2026: the
     * two legs between the KTBR run-ups), and _getLastHobbs read whichever of
     * a day's entries happened to come first.
     */
    static compareNewestFirst(a, b) {
        return Logbook._compareSortKeys(Logbook._sortKey(a), Logbook._sortKey(b));
    }

    /** A copy of the list, newest first (compareNewestFirst), working out each entry's key once. */
    static sortNewestFirst(list) {
        return list.map((e, i) => ({ e, i, k: Logbook._sortKey(e) }))
            .sort((x, y) => Logbook._compareSortKeys(x.k, y.k) || x.i - y.i)
            .map((x) => x.e);
    }

    static _compareSortKeys(a, b) {
        const desc = (x, y) => (x < y ? 1 : x > y ? -1 : 0);
        return desc(a.day, b.day) || desc(a.time, b.time) || desc(a.created, b.created);
    }

    static _sortKey(e) {
        const created = e.created_at || '';
        // A flight recorded on this tablet goes by its real start (UTC), whether its date is stored as
        // the UTC date (before v13.57) or the local one: an evening flight past 00:00Z stays above that
        // afternoon's flight. That keeps the order, and the Hobbs carried into a new entry, as before.
        const r = IfrCurrency.recordedUtcStart(e);
        if (r) return { day: r.utc.slice(0, 10), time: r.utc.slice(11), created };
        // An entry with no date goes by created_at's day (and its time when it has no out time), not by
        // the whole timestamp, which would sort it above every dated entry that day.
        // The Out field is free text: "18:09Z", "21:26", or typed "1809".
        const m = String(e.time_out ?? '').match(/^(\d{1,2}):?(\d{2})/)
            || (!e.date && String(created).match(/T(\d{2}):(\d{2})/));
        return {
            day: e.date || String(created).slice(0, 10),
            time: m ? m[1].padStart(2, '0') + ':' + m[2] : '',
            created,
        };
    }

    async getEntries({ limit = 0, includeTombstones = false } = {}) {
        try {
            const db = await this._openIdb();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(Logbook.IDB_STORE, 'readonly');
                const req = tx.objectStore(Logbook.IDB_STORE).getAll();
                req.onsuccess = () => {
                    let entries = Logbook.sortNewestFirst((req.result || [])
                        .filter(e => includeTombstones || !e.deleted_at));
                    if (limit > 0) entries = entries.slice(0, limit);
                    db.close();
                    resolve(entries);
                };
                req.onerror = () => { db.close(); reject(req.error); };
            });
        } catch (err) {
            console.error('[Logbook] Failed to load entries:', err);
            return [];
        }
    }

    async updateEntry(id, fields) {
        try {
            const db = await this._openIdb();
            const tx = db.transaction(Logbook.IDB_STORE, 'readwrite');
            const store = tx.objectStore(Logbook.IDB_STORE);

            return new Promise((resolve, reject) => {
                tx.onabort = () => { db.close(); reject(tx.error || new Error('IDB transaction aborted')); };
                const getReq = store.get(id);
                getReq.onsuccess = () => {
                    const entry = getReq.result;
                    if (!entry) {
                        db.close();
                        reject(new Error(`Logbook entry ${id} not found`));
                        return;
                    }

                    Object.assign(entry, {
                        updated_at: new Date().toISOString(),
                        synced: false,
                    }, fields);

                    const putReq = store.put(entry);
                    putReq.onsuccess = () => { db.close(); resolve(entry); };
                    putReq.onerror = () => { db.close(); reject(putReq.error); };
                };
                getReq.onerror = () => { db.close(); reject(getReq.error); };
            });
        } catch (err) {
            console.error('[Logbook] Failed to update entry:', err);
            throw err;
        }
    }

    // Hard-delete from IDB only — used internally during sync and reconcile.
    async _deleteEntry(id) {
        try {
            const db = await this._openIdb();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(Logbook.IDB_STORE, 'readwrite');
                tx.objectStore(Logbook.IDB_STORE).delete(id);
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => { db.close(); reject(tx.error); };
            });
        } catch (err) {
            console.error('[Logbook] Failed to delete entry from IDB:', err);
        }
    }

    // User-initiated delete: tombstone locally then push tombstone to server.
    async deleteEntry(id) {
        // Mark tombstone in IDB so it syncs as a deletion
        const db = await this._openIdb();
        const entry = await new Promise((resolve, reject) => {
            const tx = db.transaction(Logbook.IDB_STORE, 'readonly');
            const req = tx.objectStore(Logbook.IDB_STORE).get(id);
            req.onsuccess = () => { db.close(); resolve(req.result); };
            req.onerror = () => { db.close(); reject(req.error); };
        });

        if (!entry) return;

        entry.deleted_at = new Date().toISOString();
        entry.synced = false;
        await this._saveEntry(entry);

        // Push tombstone immediately if online; syncWhenOnline handles it if not
        if (navigator.onLine) {
            await this.syncWhenOnline();
        }
    }

    // ========== Sync ==========

    async syncWhenOnline() {
        if (this._syncInProgress) return;
        if (!navigator.onLine) {
            window.addEventListener('online', () => this.syncWhenOnline(), { once: true });
            return;
        }

        this._syncInProgress = true;

        try {
            // Pull first — get latest server state before pushing
            await this._fetchFromServer();

            // Push: upsert all unsynced entries (creates, edits, tombstones all treated the same)
            const entries = await this.getEntries({ includeTombstones: true });
            const unsynced = entries.filter(e => !e.synced);

            if (unsynced.length === 0) return;

            const workerBase = Settings.workerBase;
            const resp = await fetch(`${workerBase}/flights/logbook`, {
                method: 'POST',
                headers: Settings.apiHeaders,
                body: JSON.stringify({ entries: unsynced }),
                signal: AbortSignal.timeout(15000),
            });

            if (resp.ok) {
                const result = await resp.json();
                const seqMap = result.seq_map || {};

                for (const entry of unsynced) {
                    if (entry.deleted_at) {
                        // Tombstone confirmed on server — hard-delete from IDB
                        await this._deleteEntry(entry.id);
                    } else {
                        // Update seq from server response, mark synced
                        if (seqMap[entry.id]) entry.seq = seqMap[entry.id];
                        entry.synced = true;
                        await this._saveEntry(entry);
                    }
                }

                // Advance cursor to highest seq from push response
                const maxSeq = Math.max(0, ...Object.values(seqMap).map(Number));
                if (maxSeq > 0) {
                    const stored = Number(localStorage.getItem('flypi_logbook_seq') || 0);
                    if (maxSeq > stored) localStorage.setItem('flypi_logbook_seq', String(maxSeq));
                }

                console.log(`[Logbook] Pushed ${unsynced.length} entries`);
            } else {
                console.warn(`[Logbook] Push failed (${resp.status})`);
            }
        } catch (err) {
            console.warn('[Logbook] Sync error:', err.message);
            window.addEventListener('online', () => this.syncWhenOnline(), { once: true });
        } finally {
            this._syncInProgress = false;
        }
    }

    // ========== CSV Export ==========

    async exportCSV() {
        const entries = await this.getEntries();
        if (entries.length === 0) return '';

        const header = [
            'Date', 'From', 'To', 'Route', 'Aircraft',
            'Total Time', 'PIC', 'XC', 'Night', 'Act Inst', 'Sim Inst',
            'Solo', 'Dual Rcvd', 'Dual Given',
            'Day TO', 'Day Ldg', 'Night TO', 'Night Ldg',
            'Hobbs Start', 'Hobbs End', 'Conditions', 'Notes',
        ].join(',');

        const rows = entries.map(e => [
            e.date,
            e.departure_icao || e.from_airport,
            e.destination_icao || e.to_airport,
            this._csvEscape(e.route),
            e.aircraft_tail || e.aircraft_id,
            e.flight_time_hours || e.total_time || 0,
            e.pic || 0, e.cross_country || 0, e.night || 0,
            e.actual_instrument || 0, e.simulated_instrument || 0,
            e.solo || 0, e.dual_received || 0, e.dual_given || 0,
            e.day_takeoffs || 0, e.day_landings_full_stop || 0,
            e.night_takeoffs || 0, e.night_landings_full_stop || 0,
            e.hobbs_start || '', e.hobbs_end || '',
            e.conditions,
            this._csvEscape(e.notes || ''),
        ].join(','));

        return header + '\n' + rows.join('\n') + '\n';
    }

    // ========== Server Fetch ==========

    /**
     * Pull server changes since the stored cursor, a page at a time. The server returns at most
     * 1,000 rows per request whatever `limit` asks (PostgREST caps it), oldest seq first: one
     * request stopped at 2026-01-30 of 1,212 rows (11-07), and the full-pull reconciliation below
     * then deleted every newer local entry. Pages are fetched by `since` = the last page's max_seq
     * until a page comes back empty; the cursor is saved after each page. Local entries are only
     * removed on a full pull (cursor 0) that reached that empty page.
     */
    _fetchFromServer() {
        // One pull at a time: the open-time pull and syncWhenOnline (SYNC, auto-sync) both call
        // this, and a pull is now several requests. A second call joins the pull in flight.
        if (this._pullInFlight) return this._pullInFlight;
        this._pullInFlight = this._pullFromServer().finally(() => { this._pullInFlight = null; });
        return this._pullInFlight;
    }

    async _pullFromServer() {
        if (!navigator.onLine) return;
        const workerBase = Settings.workerBase;
        const startSince = Number(localStorage.getItem('flypi_logbook_seq') || 0);
        const isFullPull = startSince === 0;
        let since = startSince;
        try {
            // Load all local entries once for the reconciliation pass
            const localAll = await this.getEntries({ includeTombstones: true });
            const localById = new Map(localAll.map(e => [e.id, e]));

            let merged = 0, updated = 0, removed = 0, pages = 0;
            const serverIdsSeen = new Set();
            let complete = false;       // true only when a page came back empty: everything was seen

            for (; pages < Logbook.PULL_MAX_PAGES; pages++) {
                const resp = await fetch(`${workerBase}/flights/logbook?since=${since}&limit=${Logbook.PULL_PAGE_SIZE}`, {
                    headers: Settings.apiHeaders,
                    signal: AbortSignal.timeout(8000),
                });
                if (!resp.ok) break;
                const { entries, max_seq } = await resp.json();
                if (!Array.isArray(entries)) break;
                if (entries.length === 0) { complete = true; break; }

                for (const serverEntry of entries) {
                    serverIdsSeen.add(serverEntry.id);

                    if (serverEntry.deleted_at) {
                        // Tombstone — remove from local IDB
                        if (localById.has(serverEntry.id)) {
                            await this._deleteEntry(serverEntry.id);
                            localById.delete(serverEntry.id);
                            removed++;
                        }
                        continue;
                    }

                    // Augment field aliases for FlyTab compatibility
                    serverEntry.departure_icao = serverEntry.departure_icao || serverEntry.from_airport;
                    serverEntry.destination_icao = serverEntry.destination_icao || serverEntry.to_airport;
                    serverEntry.aircraft_tail = serverEntry.aircraft_tail || serverEntry.aircraft_id;
                    serverEntry.flight_time_hours = serverEntry.flight_time_hours || serverEntry.total_time;
                    serverEntry.synced = true;
                    serverEntry.created_at = serverEntry.created_at || new Date().toISOString();

                    const local = localById.get(serverEntry.id);
                    if (local && !local.synced) {
                        // Local has pending edits — push will handle conflict
                        continue;
                    }
                    // localById follows every save/delete: a row saved on one page and tombstoned on a
                    // later page of the same pull (deleted on another device meanwhile) must be found.
                    if (local) {
                        const saved = { ...local, ...serverEntry };
                        await this._saveEntry(saved);
                        localById.set(saved.id, saved);
                        updated++;
                    } else {
                        await this._saveEntry(serverEntry);
                        localById.set(serverEntry.id, serverEntry);
                        merged++;
                    }
                }

                // Next page from this page's max_seq; a page that does not move the cursor forward
                // (a server bug) ends the pull as incomplete instead of looping.
                const next = Number(max_seq);
                if (!(next > since)) break;
                since = next;
                localStorage.setItem('flypi_logbook_seq', String(since));
            }

            // Full-pull reconciliation: remove synced local entries the server no longer has.
            // This catches hard-deleted rows (no tombstone) that would otherwise stay in IDB forever.
            // Only safe on a full pull (cursor 0) that saw EVERY page — incremental pulls only see
            // recent changes, and a pull cut short (failed page, page limit, no progress) has not
            // seen the rest. Guard: if the server returned zero entries on a full pull, trust nothing
            // and skip the reconciliation entirely — an empty response most likely indicates an auth
            // error, server bug, or network truncation, not that the pilot has no flights.
            if (isFullPull && complete && serverIdsSeen.size > 0) {
                for (const local of localAll) {
                    if (local.synced && !local.deleted_at && !serverIdsSeen.has(local.id)) {
                        await this._deleteEntry(local.id);
                        removed++;
                    }
                }
            }

            console.log(`[Logbook] Pull (since=${startSince}, ${pages + (complete ? 1 : 0)} page(s)${complete ? '' : ', incomplete'}): +${merged} new, ${updated} updated, ${removed} removed`);
        } catch (err) {
            console.warn('[Logbook] Server fetch failed:', err.message);
        }
    }

    // ========== Currency Tab ==========

    async _renderCurrency() {
        this._body.innerHTML = '<div class="logbook-empty">Loading currency...</div>';
        const workerBase = Settings.workerBase;

        // Compute locally first (fast), then overlay with server data
        const entries = await this.getEntries();
        const now = Date.now();
        const d90 = new Date(now - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

        const recent = entries.filter(e => (e.date || '') >= d90);
        const dayLdg = recent.reduce((s, e) => s + (e.day_landings_full_stop || 0), 0);
        const nightLdg = recent.reduce((s, e) => s + (e.night_landings_full_stop || 0), 0);
        const totalHrs = entries.reduce((s, e) => s + (e.flight_time_hours || e.total_time || 0), 0);

        // IFR currency and flight review go by calendar months of the pilot's local date. A recorded flight
        // is stored with its UTC date and a Zulu out time (createEntry): 7 pm Central on Jan 31 is
        // 2025-02-01 / 01:00Z, which must count in January, not February (IfrCurrency.localFlightDate).
        const today = IfrCurrency.localToday();
        const pilotEntries = entries.map(e => {
            const d = IfrCurrency.localFlightDate(e);
            return d === e.date ? e : { ...e, date: d };
        });

        // Last flight review: the newest entry whose flight_review is really set (ForeFlight imports carry
        // "FALSE"; placeholders such as "N/A" are not a review) and whose date can be read; an undated or
        // malformed row does not hide an older review. Newest by local date: the order can change.
        const bfrEntry = [...pilotEntries]
            .filter(e => IfrCurrency.isFlagSet(e.flight_review) && IfrCurrency.monthIndex(e.date) !== null)
            .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0];
        const lastBfr = bfrEntry ? String(bfrEntry.date).slice(0, 10) : null;

        // IFR currency (14 CFR 61.57(c)/(d)) by calendar months — see web/shared/ifr-currency.js
        const ifr = IfrCurrency.compute(pilotEntries, today);
        const lastIpc = ifr.lastIpcDate;
        const ifrCurrent = ifr.status === 'current';
        // An IPC that sets the currency date satisfies the approach and hold requirements too.
        const ipcResets = ifrCurrent && ifr.limitedBy === 'ipc';
        const recent6m = pilotEntries.filter(e => (e.date || '') >= ifr.lookbackStart && (e.date || '') <= today);
        const actInst6m = recent6m.reduce((s, e) => s + (parseFloat(e.actual_instrument) || 0), 0);
        const simInst6m = recent6m.reduce((s, e) => s + (parseFloat(e.simulated_instrument) || 0), 0);

        let currency = null;
        // Try server for certificate/medical data
        try {
            if (navigator.onLine) {
                const resp = await fetch(`${workerBase}/flights/currency`, {
                    headers: Settings.apiHeaders,
                    signal: AbortSignal.timeout(5000),
                });
                if (resp.ok) {
                    const data = await resp.json();
                    currency = data.currency;
                }
            }
        } catch { /* offline — use local only */ }

        // 14 CFR 61.56(c): a review counts since the beginning of the 24th calendar month before the month
        // you fly, so it is good through the last day of the 24th month after the review month. Compared as
        // YYYY-MM-DD strings (the last day itself is still current), never through Date.
        const bfrExpiry = lastBfr ? IfrCurrency.endOfCalendarMonthsAfter(lastBfr, 24) : null;
        const bfrCurrent = bfrExpiry ? today <= bfrExpiry : false;

        const statusBadge = (ok) => ok
            ? '<span class="lb-currency-ok">CURRENT</span>'
            : '<span class="lb-currency-expired">EXPIRED</span>';

        let html = '<div class="lb-currency-section">';
        html += '<h3 class="lb-section-title">Landing Currency (90 days)</h3>';
        html += `<div class="lb-currency-row">
            <span>Day Landings (90d)</span>
            <span>${dayLdg} of 3 ${statusBadge(dayLdg >= 3)}</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Night Landings (90d)</span>
            <span>${nightLdg} of 3 ${statusBadge(nightLdg >= 3)}</span>
        </div>`;
        html += '</div>';

        html += '<div class="lb-currency-section">';
        html += '<h3 class="lb-section-title">IFR Currency (6 calendar months)</h3>';
        // 61.57(d): after more than six calendar months without currency, approaches and holds flown
        // since do not count until an IPC, so their counts must not read CURRENT.
        const taskBadge = (ok) => ifr.status === 'lapsed'
            ? '<span class="lb-currency-expired">NEEDS IPC</span>'
            : statusBadge(ok);
        html += `<div class="lb-currency-row">
            <span>Approaches (since ${ifr.lookbackStart})</span>
            <span>${ifr.approachesInLookback} of 6 ${taskBadge(ifr.approachesInLookback >= 6 || ipcResets)}</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Holds (since ${ifr.lookbackStart})</span>
            <span>${ifr.holdsInLookback} of 1 ${taskBadge(ifr.holdsInLookback >= 1 || ipcResets)}</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Actual Instrument (6mo)</span>
            <span>${actInst6m.toFixed(1)}h</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Sim Instrument (6mo)</span>
            <span>${simInst6m.toFixed(1)}h</span>
        </div>`;
        if (ifrCurrent) {
            const daysLeft = IfrCurrency.daysBetween(today, ifr.currentThrough);
            html += `<div class="lb-currency-row">
                <span>IFR Current Through</span>
                <span>${ifr.currentThrough} (${daysLeft}d) ${statusBadge(true)}</span>
            </div>`;
        } else {
            // Grace is NOT current: no IFR as PIC until the tasks are flown again (61.57(c)).
            const label = ifr.status === 'grace'
                ? '<span class="lb-currency-expired">NOT CURRENT</span> <span class="lb-currency-grace">GRACE PERIOD</span>'
                : ifr.status === 'lapsed' ? '<span class="lb-currency-expired">IPC REQUIRED</span>'
                : '<span class="lb-currency-expired">NOT ESTABLISHED</span>';
            html += `<div class="lb-currency-row">
                <span>IFR Status</span>
                <span>${label}</span>
            </div>`;
        }
        if (lastIpc) {
            html += `<div class="lb-currency-row">
                <span>Last IPC</span><span>${lastIpc}</span>
            </div>`;
        }
        if (ifr.status === 'grace') {
            html += `<div class="lb-currency-row">
                <span>Lapsed After</span><span>${ifr.currentThrough}</span>
            </div>`;
            html += `<div class="lb-currency-row">
                <span>Regain Without IPC By</span>
                <span>${ifr.graceThrough}</span>
            </div>`;
        }
        html += '</div>';

        html += '<div class="lb-currency-section">';
        html += '<h3 class="lb-section-title">Flight Review</h3>';
        html += `<div class="lb-currency-row">
            <span>Last BFR</span>
            <span>${lastBfr || 'None'} ${bfrExpiry ? statusBadge(bfrCurrent) : ''}</span>
        </div>`;
        if (bfrExpiry) {
            html += `<div class="lb-currency-row">
                <span>BFR Expires</span><span>${bfrExpiry}</span>
            </div>`;
        }
        html += '</div>';

        if (currency) {
            html += '<div class="lb-currency-section">';
            html += '<h3 class="lb-section-title">Medical &amp; Certificate</h3>';
            if (currency.medical_class) {
                const medExp = currency.medical_expiry_date;
                const medCurrent = medExp ? new Date(medExp) > new Date() : false;
                html += `<div class="lb-currency-row">
                    <span>Medical (${currency.medical_class})</span>
                    <span>${medExp || '?'} ${statusBadge(medCurrent)}</span>
                </div>`;
            }
            if (currency.certificate_type) {
                html += `<div class="lb-currency-row">
                    <span>Certificate</span><span>${currency.certificate_type}</span>
                </div>`;
            }
            if (currency.ratings?.length) {
                html += `<div class="lb-currency-row">
                    <span>Ratings</span><span>${currency.ratings.join(', ')}</span>
                </div>`;
            }
            html += '</div>';
        }

        const d12mTotals = new Date(now - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const last12m = entries.filter(e => (e.date || '') >= d12mTotals);
        const hrs12m = last12m.reduce((s, e) => s + (parseFloat(e.flight_time_hours || e.total_time) || 0), 0);
        const ldg12m = last12m.reduce((s, e) => s + (e.day_landings_full_stop || 0) + (e.night_landings_full_stop || 0), 0);
        const nightHrs12m = last12m.reduce((s, e) => s + (parseFloat(e.night) || 0), 0);
        const xcHrs12m = last12m.reduce((s, e) => s + (parseFloat(e.cross_country) || 0), 0);
        const instHrs12m = last12m.reduce((s, e) => s + (parseFloat(e.actual_instrument) || 0) + (parseFloat(e.simulated_instrument) || 0), 0);

        html += '<div class="lb-currency-section">';
        html += '<h3 class="lb-section-title">Last 12 Months</h3>';
        html += `<div class="lb-currency-row">
            <span>Flights</span><span>${last12m.length}</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Total Time</span><span>${hrs12m.toFixed(1)} hrs</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Landings</span><span>${ldg12m}</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Night</span><span>${nightHrs12m.toFixed(1)} hrs</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Cross Country</span><span>${xcHrs12m.toFixed(1)} hrs</span>
        </div>`;
        html += `<div class="lb-currency-row">
            <span>Instrument</span><span>${instHrs12m.toFixed(1)} hrs</span>
        </div>`;
        html += '</div>';

        this._body.innerHTML = html;
    }

    // ========== Oil Tab ==========
    //
    // flypi_oil_events is the tablet's whole oil log: the server's events (marked
    // _synced) plus ones not sent yet, so the tab works offline and in flight.
    // Before 2026-11 the tablet could not reach /flights/oil at all (its CORS
    // answer did not allow x-api-key): the tab showed only events entered on this
    // tablet, and they never reached flywhere.app.

    static OIL_KEY = 'flypi_oil_events';
    // Ids of synced events deleted on the tablet, still to delete on the server
    static OIL_DELETES_KEY = 'flytab_oil_pending_deletes';
    // ms of the last successful download from the server
    static OIL_SYNCED_AT_KEY = 'flytab_oil_synced_at';
    // A copy of flypi_oil_events as it was before this tablet's first sync
    static OIL_BACKUP_KEY = 'flytab_oil_events_before_sync';

    static _readJsonArray(key) {
        try {
            const v = JSON.parse(localStorage.getItem(key) || '[]');
            return Array.isArray(v) ? v : [];
        } catch { return []; }
    }

    /** The same entry typed twice (tablet and flywhere.app): every field the pilot enters is equal. */
    static _oilSame(a, b) {
        const norm = (v) => {
            if (v == null || v === '') return null;
            if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
            return v;
        };
        return ['event_type', 'date', 'aircraft_id', 'tach_time', 'oil_quarts', 'oil_brand', 'oil_filter_changed', 'notes']
            .every((k) => norm(a[k]) === norm(b[k]));
    }

    /** Ids in the copy saved before the first sync (OIL_BACKUP_KEY): entries made before it. */
    static _oilLegacyIds() {
        try {
            const bk = JSON.parse(localStorage.getItem(Logbook.OIL_BACKUP_KEY) || 'null');
            const events = JSON.parse(bk?.events || '[]');
            return Array.isArray(events) ? events.map((e) => e && e.id).filter(Boolean) : [];
        } catch { return []; }
    }

    /** The fields the server stores, without the tablet's _ markers. */
    static _oilPayload(e) {
        return Object.fromEntries(Object.entries(e).filter(([k]) => !k.startsWith('_')));
    }

    /**
     * The new local copy from the local one and the server's list. Nothing on
     * the tablet is ever dropped because the server's list lacks it: an empty or
     * cut-short answer (a server fault, more than 200 events, another owner)
     * must not wipe the tablet's oil log. So an entry deleted on flywhere.app
     * stays here until it is deleted here (DEL). The server's copy replaces the
     * tablet's for events it has (same id); an unsent edit (_update) is kept
     * over it. `legacy`: ids of entries made before this tablet's first sync
     * (the server never had their ids): one identical field for field to a
     * server entry was typed on both, and the server's copy is it. Entries
     * saved since are matched by id only (the server keeps their UUID), so two
     * identical entries of one day (a quart at each stop) stay two.
     * `deleted`: ids deleted on the tablet and not yet on the server.
     */
    static mergeOil(local, server, { deleted = [], legacy = [] } = {}) {
        const old = new Set(legacy);
        const gone = new Set(deleted);
        const edits = new Map(local.filter((l) => l && l._update).map((l) => [l.id, l]));
        const ids = new Set(server.map((e) => e.id));
        const out = server.filter((e) => !gone.has(e.id))
            .map((e) => edits.get(e.id) || { ...e, _synced: true });
        // A server entry stands for one tablet entry at most: the one with its id,
        // else one old entry identical to it (two identical old entries and one
        // web copy: the second is kept, and sent)
        const used = new Set(local.filter((l) => l && ids.has(l.id)).map((l) => l.id));
        for (const l of local) {
            if (!l || gone.has(l.id) || ids.has(l.id)) continue;
            if (!l._synced && !l._update && old.has(l.id)) {
                const twin = server.find((e) => !used.has(e.id) && !gone.has(e.id) && Logbook._oilSame(l, e));
                if (twin) { used.add(twin.id); continue; }
            }
            out.push(l);
        }
        return out;
    }

    /**
     * Sends deletions and new events, then downloads the server's list into the
     * local copy. Resolves { ok, error }: error 'offline', or what failed. One
     * run at a time.
     */
    _syncOil() {
        if (this._oilSyncRun) return this._oilSyncRun;
        this._oilSyncRun = (async () => {
            // Once, before any sync writes to it: the oil log as it was (also when
            // empty: its ids are the entries made before this version, _oilLegacyIds)
            if (localStorage.getItem(Logbook.OIL_BACKUP_KEY) == null) {
                localStorage.setItem(Logbook.OIL_BACKUP_KEY, JSON.stringify({
                    at: new Date().toISOString(), events: localStorage.getItem(Logbook.OIL_KEY) }));
            }
            // A saved log this code can't read is left exactly as it is: every
            // write below would replace it with what it could read ([])
            const raw = localStorage.getItem(Logbook.OIL_KEY);
            if (raw != null) {
                let parsed;
                try { parsed = JSON.parse(raw); } catch { parsed = null; }
                if (!Array.isArray(parsed)) return { ok: false, error: 'saved oil log unreadable — not synced' };
            }
            if (!navigator.onLine) return { ok: false, error: 'offline' };
            // N00000 is CockpitConfig's fallback, not an aircraft: nothing to sync
            const tail = CockpitConfig.aircraft('tail');
            if (!tail || tail === 'N00000') return { ok: false, error: 'no aircraft tail set' };
            const base = Settings.workerBase;
            const call = async (url, opts = {}) => {
                const resp = await fetch(url, { ...opts, headers: Settings.apiHeaders, signal: AbortSignal.timeout(8000) });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                return resp.json();
            };
            let error = null;

            // Deletions made on the tablet
            for (const id of Logbook._readJsonArray(Logbook.OIL_DELETES_KEY)) {
                try {
                    await call(`${base}/flights/oil?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
                    const left = Logbook._readJsonArray(Logbook.OIL_DELETES_KEY).filter((d) => d !== id);
                    localStorage.setItem(Logbook.OIL_DELETES_KEY, JSON.stringify(left));
                } catch (err) { error = error || err.message; }
            }

            // The server's list first: an entry from before the first sync that was
            // also typed on flywhere.app takes the server's copy instead of being sent again
            try {
                const data = await call(`${base}/flights/oil?aircraft_id=${encodeURIComponent(tail)}`);
                const server = Array.isArray(data?.events) ? data.events : [];
                const merged = Logbook.mergeOil(Logbook._readJsonArray(Logbook.OIL_KEY), server, {
                    deleted: Logbook._readJsonArray(Logbook.OIL_DELETES_KEY),
                    legacy: Logbook._oilLegacyIds(),
                });
                localStorage.setItem(Logbook.OIL_KEY, JSON.stringify(merged));
                localStorage.setItem(Logbook.OIL_SYNCED_AT_KEY, String(Date.now()));
            } catch (err) {
                // Without the list, sending could duplicate an entry: next time
                return { ok: false, error: error || err.message };
            }

            // Then events not on the server yet (new on the tablet, or edited: _update)
            for (const e of Logbook._readJsonArray(Logbook.OIL_KEY).filter((x) => x && !x._synced)) {
                try {
                    const data = await call(`${base}/flights/oil`, {
                        method: e._update ? 'PUT' : 'POST',
                        body: JSON.stringify(Logbook._oilPayload(e)),
                    });
                    if (data?.event) {
                        // The pilot may have saved or deleted meanwhile: work on a fresh read
                        const fresh = Logbook._readJsonArray(Logbook.OIL_KEY)
                            .map((x) => (x.id === e.id ? { ...data.event, _synced: true } : x));
                        localStorage.setItem(Logbook.OIL_KEY, JSON.stringify(fresh));
                    }
                } catch (err) { error = error || err.message; }
            }

            return { ok: !error, error };
        })().catch((err) => ({ ok: false, error: err?.message || String(err) }))
            .finally(() => { this._oilSyncRun = null; });
        return this._oilSyncRun;
    }

    /** Draws the saved oil log at once, then syncs and draws again if still on the Oil tab. */
    async _renderOil() {
        this._paintOil();
        this._oilStatus = await this._syncOil();
        if (this._oilResync) {                  // saved while that sync ran
            this._oilResync = false;
            this._oilStatus = await this._syncOil();
        }
        if (this._activeTab === 'oil') this._paintOil();
    }

    /** One line on where the shown log comes from, or '' when it is up to date. */
    _oilStatusLine(events) {
        const parts = [];
        const st = this._oilStatus;
        if (st && !st.ok) {
            const at = Number(localStorage.getItem(Logbook.OIL_SYNCED_AT_KEY)) || 0;
            const when = at ? `last updated ${new Date(at).toLocaleString()}` : 'never updated from flywhere.app';
            parts.push(st.error === 'offline'
                ? `Offline — oil log saved on this tablet (${when})`
                : `Not updated from flywhere.app (${st.error}) — oil log saved on this tablet (${when})`);
        }
        const unsent = events.filter((e) => !e._synced).length;
        if (unsent) parts.push(`${unsent} not sent to flywhere.app yet`);
        return parts.join(' · ');
    }

    _paintOil() {
        const events = Logbook._readJsonArray(Logbook.OIL_KEY).filter(Boolean);
        events.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        const status = this._oilStatusLine(events);
        const statusHtml = status ? `<div class="lb-oil-status">${this._escHtml(status)}</div>` : '';

        if (events.length === 0) {
            this._body.innerHTML = `${statusHtml}<div class="logbook-empty">
                No oil events recorded.<br>Tap <b>+ OIL</b> to log an oil change or addition.
            </div>`;
            return;
        }

        // Find last change and compute tach since change
        const lastChange = events.find(e => e.event_type === 'change');
        const addsSinceChange = lastChange
            ? events.filter(e => e.event_type === 'add' && (e.date || '') > (lastChange.date || ''))
            : [];
        // Number(): the server's NUMERIC may come back as text
        const qtAdded = addsSinceChange.reduce((s, e) => s + (Number(e.oil_quarts) || 0), 0);
        const esc = (v) => this._escHtml(v == null ? '' : String(v));

        let html = statusHtml;
        if (lastChange) {
            html += `<div class="lb-oil-summary">
                <div class="lb-oil-summary-title">Since Last Oil Change</div>
                <div class="lb-currency-row"><span>Date</span><span>${esc(lastChange.date)}</span></div>
                ${lastChange.tach_time ? `<div class="lb-currency-row"><span>Tach Time</span><span>${esc(lastChange.tach_time)}</span></div>` : ''}
                <div class="lb-currency-row"><span>Oil Added Since</span><span>${qtAdded.toFixed(1)} qt</span></div>
                ${lastChange.oil_filter_changed ? '<div class="lb-currency-row"><span>Filter</span><span>Changed</span></div>' : ''}
            </div>`;
        }

        html += '<div class="lb-oil-history">';
        html += events.map(e => {
            const label = e.event_type === 'change' ? 'OIL CHANGE' : 'OIL ADDED';
            const qty = e.oil_quarts ? `${esc(e.oil_quarts)} qt` : '';
            const tach = e.tach_time ? `Tach: ${esc(e.tach_time)}` : '';
            const filter = e.oil_filter_changed ? ' + filter' : '';
            const brand = esc(e.oil_brand || '');
            const notes = e.notes || '';

            return `<div class="logbook-entry" data-id="${esc(e.id)}">
                <div class="logbook-entry-header">
                    <span class="logbook-date">${esc(e.date)}</span>
                    <span class="logbook-route">${label}</span>
                </div>
                <div class="logbook-entry-details">
                    ${qty ? `<span>${qty}${filter}</span>` : ''}
                    ${tach ? `<span>${tach}</span>` : ''}
                    ${brand ? `<span>${brand}</span>` : ''}
                </div>
                ${notes ? `<div class="logbook-entry-details"><span>${this._escHtml(notes)}</span></div>` : ''}
                <div class="logbook-entry-actions">
                    <button class="logbook-btn logbook-delete-btn" data-id="${esc(e.id)}">DEL</button>
                </div>
            </div>`;
        }).join('');
        html += '</div>';

        this._body.innerHTML = html;

        // Wire delete buttons — two-tap confirm
        this._body.querySelectorAll('.logbook-delete-btn').forEach(btn => {
            let confirmPending = false;
            let confirmTimer = null;
            wireTap(btn, async () => {
                if (confirmPending) {
                    clearTimeout(confirmTimer);
                    await this._deleteOilEvent(btn.dataset.id);
                    this._renderOil();
                } else {
                    confirmPending = true;
                    btn.textContent = '?';
                    btn.style.background = 'var(--status-danger)';
                    btn.style.color = 'var(--text-on-dark)';
                    confirmTimer = setTimeout(() => {
                        confirmPending = false;
                        btn.textContent = 'DEL';
                        btn.style.background = '';
                        btn.style.color = '';
                    }, 3000);
                }
            });
        });
    }

    /** `background`: the re-render after a rebuild (no spinner, no new rebuild). */
    async _renderML({ background = false } = {}) {
        if (!background) this._body.innerHTML = '<div class="logbook-empty">Loading ML logs...</div>';

        // Get all logbook entries that have an ML summary: their own, or one
        // rebuilt from the flight CSV (#188), kept with the ML log
        const entries = await this.getEntries();
        const rebuilt = await this._rebuiltMLSummaries(entries);
        const summaryOf = (e) => e.custom_fields?.engineml_summary || rebuilt.get(e.id) || null;
        const withML = entries.filter(summaryOf);

        // In the background (the file server can be slow): rebuild what's missing,
        // then show it if the ML tab is still open
        if (!background) {
            this._rebuildMissingMLSummaries(entries).then((n) => {
                if (n > 0 && this._activeTab === 'ml') this._renderML({ background: true });
            }).catch(() => {});
        }
        // The pilot may have switched tabs during the awaits above
        if (this._activeTab !== 'ml') return;

        // Also check if there is a live (in-memory) log not yet attached to an entry
        const liveLog = window.engineML?.getFullLog() || [];
        const liveSummary = window.engineML?.getFlightSummary() || null;

        if (!withML.length && !liveSummary) {
            this._body.innerHTML = `<div class="logbook-empty">
                No Engine ML data recorded yet.<br>
                ML summaries are captured automatically when a flight recording stops.
            </div>`;
            return;
        }

        const phasePct = (dist, phase) => (dist?.[phase] ?? 0) + '%';
        const phaseBar = (dist) => {
            if (!dist) return '';
            const phases = [
                { key: 'startup',  color: 'var(--text-muted)',     label: 'SU' },
                { key: 'warmup',   color: 'var(--text-muted)',     label: 'WM' },
                { key: 'taxi_out', color: 'var(--status-caution)', label: 'TX' },
                { key: 'runup',    color: 'var(--accent)',         label: 'RU' },
                { key: 'takeoff',  color: 'var(--status-ok)',      label: 'TO' },
                { key: 'climb',    color: 'var(--status-ok)',      label: 'CL' },
                { key: 'cruise',   color: 'var(--status-ok)',      label: 'CR' },
                { key: 'descent',  color: 'var(--status-caution)', label: 'DS' },
                { key: 'approach', color: 'var(--accent)',         label: 'AP' },
                { key: 'landing',  color: 'var(--accent)',         label: 'LN' },
                { key: 'taxi_in',  color: 'var(--status-caution)', label: 'TI' },
                { key: 'shutdown', color: 'var(--text-muted)',     label: 'SD' },
            ];
            const segments = phases.filter(p => dist[p.key] > 0).map(p =>
                `<div style="flex:${dist[p.key]};background:${p.color};min-width:2px;height:100%" title="${p.label} ${dist[p.key]}%"></div>`
            ).join('');
            const labels = phases.filter(p => dist[p.key] > 0).map(p =>
                `<span style="color:${p.color}">${p.label}${dist[p.key]}%</span>`
            ).join(' ');
            return `<div style="display:flex;height:8px;border-radius:4px;overflow:hidden;margin:6px 0">${segments}</div>
                    <div style="font-size:11px;display:flex;gap:6px;flex-wrap:wrap">${labels}</div>`;
        };

        const renderCard = (summary, label, entryId) => {
            const anomalyColor = summary.anomaly_pct > 10 ? 'var(--status-danger)' : 'var(--status-ok)';
            return `<div class="logbook-entry lb-ml-card" data-entry-id="${entryId || ''}">
                <div class="logbook-entry-header">
                    <span class="logbook-date">${label}</span>
                    <span class="logbook-route">${summary.samples.toLocaleString()} samples · ${Math.round(summary.duration_s / 60)} min</span>
                </div>
                <div class="logbook-entry-details">
                    <span style="color:${anomalyColor}">Anomaly: ${summary.anomaly_count} (${summary.anomaly_pct}%)</span>
                    ${summary.avg_latency_ms != null ? `<span>Avg latency: ${summary.avg_latency_ms}ms</span>` : ''}
                </div>
                ${phaseBar(summary.phase_dist)}
                ${entryId ? `<div class="logbook-entry-actions">
                    <button class="logbook-btn lb-ml-export-btn" data-entry-id="${entryId}">EXPORT CSV</button>
                </div>` : ''}
            </div>`;
        };

        let html = '';

        // Live session (in memory, not yet on an entry)
        if (liveSummary) {
            html += `<div class="lb-oil-summary" style="margin-bottom:8px">
                <div class="lb-oil-summary-title">Current Session (Live)</div>
            </div>`;
            html += renderCard(liveSummary, 'In Progress', null);
            if (liveLog.length) {
                html += `<div style="padding:8px 12px">
                    <button class="logbook-btn lb-ml-live-export">EXPORT LIVE LOG CSV</button>
                </div>`;
            }
        }

        // Historical entries with ML data
        if (withML.length) {
            html += `<div class="lb-oil-summary" style="margin-bottom:8px">
                <div class="lb-oil-summary-title">${withML.length} Flight${withML.length > 1 ? 's' : ''} with ML Data</div>
            </div>`;
            html += withML.map(e => {
                const dep = e.departure_icao || e.from_airport || '?';
                const dest = e.destination_icao || e.to_airport || '?';
                return renderCard(summaryOf(e), `${e.date} ${dep}→${dest}`, e.id);
            }).join('');
        }

        this._body.innerHTML = html;

        // Wire live export
        this._body.querySelector('.lb-ml-live-export')?.addEventListener('click', () => {
            window.engineML?.exportLogCSV('engineml_live.csv');
        });

        // Wire per-entry export (loads from IDB)
        this._body.querySelectorAll('.lb-ml-export-btn').forEach(btn => {
            wireTap(btn, async () => {
                const entryId = btn.dataset.entryId;
                try {
                    const db = await this._openIdb();
                    const record = await new Promise((resolve, reject) => {
                        const tx = db.transaction(Logbook.IDB_ML_STORE, 'readonly');
                        const req = tx.objectStore(Logbook.IDB_ML_STORE).get(entryId);
                        req.onsuccess = () => { db.close(); resolve(req.result); };
                        req.onerror = () => { db.close(); reject(req.error); };
                    });
                    if (!record?.samples?.length) {
                        btn.textContent = 'NO DATA';
                        return;
                    }
                    const rows = ['t_s,phase,score,anomaly,latency_ms'];
                    for (const s of record.samples) {
                        rows.push(`${s.t},${s.ph ?? ''},${s.sc ?? ''},${s.an},${s.lt ?? ''}`);
                    }
                    const content = rows.join('\n') + '\n';
                    const filename = `engineml_${entryId.slice(0, 8)}.csv`;
                    const resp = await fetch(`http://localhost:9090/flights/${filename}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'text/csv' },
                        body: content,
                    });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    btn.textContent = 'SAVED';
                } catch {
                    btn.textContent = 'ERROR';
                }
            });
        });
    }

    _showOilForm(existing) {
        document.getElementById('logbookForm')?.remove();
        const e = existing || {};
        const today = new Date().toISOString().slice(0, 10);
        const tail = CockpitConfig.aircraft('tail') || 'N00000';

        const overlay = document.createElement('div');
        overlay.id = 'logbookForm';
        overlay.className = 'logbook-form-overlay';

        overlay.innerHTML = `
            <div class="logbook-form-header">
                <span>${existing ? 'Edit Oil Event' : 'Log Oil Event'}</span>
                <button class="btn-close logbook-form-cancel">\u2715</button>
            </div>
            <div class="logbook-form-body">
                <div class="lb-form-section">Oil Event</div>
                <div class="lb-form-row">
                    <label>Type
                        <select name="event_type">
                            <option value="change" ${(e.event_type || 'change') === 'change' ? 'selected' : ''}>Oil Change</option>
                            <option value="add" ${e.event_type === 'add' ? 'selected' : ''}>Oil Added</option>
                        </select>
                    </label>
                    <label>Date<input type="date" name="date" value="${this._escHtml(e.date || today)}"></label>
                </div>
                <div class="lb-form-row">
                    <label>Tach Time<input type="number" name="tach_time" value="${this._escHtml(String(e.tach_time || ''))}" step="0.1" min="0" placeholder="1234.5"></label>
                    <label>Quarts<input type="number" name="oil_quarts" value="${this._escHtml(String(e.oil_quarts || ''))}" step="0.25" min="0" placeholder="6.0"></label>
                </div>
                <div class="lb-form-row">
                    <label>Oil Brand<input type="text" name="oil_brand" value="${this._escHtml(e.oil_brand || '')}" placeholder="Phillips X/C 20W-50"></label>
                    <label>Filter Changed
                        <select name="oil_filter_changed">
                            <option value="false" ${!e.oil_filter_changed ? 'selected' : ''}>No</option>
                            <option value="true" ${e.oil_filter_changed ? 'selected' : ''}>Yes</option>
                        </select>
                    </label>
                </div>
                <div class="lb-form-row">
                    <label>Notes<textarea name="notes" rows="2">${this._escHtml(e.notes || '')}</textarea></label>
                </div>
                <div class="lb-form-actions">
                    <button class="logbook-btn logbook-form-save">SAVE</button>
                    <button class="logbook-btn logbook-form-cancel-btn">CANCEL</button>
                </div>
            </div>
        `;

        this._el.appendChild(overlay);

        overlay.querySelectorAll('.logbook-form-cancel, .logbook-form-cancel-btn').forEach(btn => {
            wireTap(btn, () => overlay.remove());
        });

        const saveBtn = overlay.querySelector('.logbook-form-save');
        wireTap(saveBtn, async () => {
            saveBtn.textContent = '...';
            saveBtn.disabled = true;
            try {
                const form = overlay.querySelector('.logbook-form-body');
                const val = (n) => { const el = form.querySelector(`[name="${n}"]`); return el?.value?.trim() || ''; };

                const event = {
                    id: existing?.id || (crypto.randomUUID ? crypto.randomUUID() : `oil-${Date.now()}`),
                    event_type: val('event_type'),
                    date: val('date'),
                    aircraft_id: tail,
                    tach_time: parseFloat(val('tach_time')) || null,
                    oil_quarts: parseFloat(val('oil_quarts')) || null,
                    oil_brand: val('oil_brand') || null,
                    oil_filter_changed: val('oil_filter_changed') === 'true',
                    notes: val('notes') || null,
                };

                // Save locally; _syncOil (from _renderOil) sends it when online. An
                // edit of an event the server has goes as a PUT.
                if (existing?._synced || existing?._update) event._update = true;
                const localOil = Logbook._readJsonArray(Logbook.OIL_KEY);
                const idx = localOil.findIndex(e => e.id === event.id);
                if (idx >= 0) localOil[idx] = event;
                else localOil.push(event);
                localStorage.setItem(Logbook.OIL_KEY, JSON.stringify(localOil));
                if (this._oilSyncRun) this._oilResync = true;

                overlay.remove();
                this._renderOil();
            } catch (err) {
                console.error('[Logbook] Oil save failed:', err);
                saveBtn.textContent = 'SAVE';
                saveBtn.disabled = false;
            }
        });
    }

    /** Removes it here; one the server has is deleted there by the next _syncOil. */
    async _deleteOilEvent(id) {
        const localOil = Logbook._readJsonArray(Logbook.OIL_KEY);
        const ev = localOil.find(e => e && e.id === id);
        localStorage.setItem(Logbook.OIL_KEY, JSON.stringify(localOil.filter(e => e && e.id !== id)));
        // Every UUID id: the server may have it even if this tablet never heard
        // back (a POST whose answer was lost, or one running now); a delete of
        // an id it doesn't have is answered 200. Server ids are all UUIDs.
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '');
        if (ev && (ev._synced || uuid)) {
            const pending = Logbook._readJsonArray(Logbook.OIL_DELETES_KEY);
            if (!pending.includes(id)) pending.push(id);
            localStorage.setItem(Logbook.OIL_DELETES_KEY, JSON.stringify(pending));
        }
    }

    // ========== Legacy: renderEntries (called by external code) ==========

    async renderEntries(container) {
        this._body = container;
        await this._renderList();
    }

    // ========== Internal: Event Handler ==========

    _onCaptureStopped(detail = {}) {
        if (typeof DiagLog !== 'undefined') DiagLog.log('logbook', `flightsync:stopped received — csvFilename=${detail.csvFilename}, rows=${detail.rowCount}`);

        const doCreate = () => {
            const csvFilename = detail.csvFilename || null;
            if (!csvFilename) {
                console.warn('[Logbook] No CSV filename from FlightSync, skipping entry');
                if (typeof DiagLog !== 'undefined') DiagLog.log('logbook', 'No csvFilename in event detail — skipping auto-entry');
                return;
            }
            this.createEntry(csvFilename, detail)
                .then(entry => {
                    if (typeof DiagLog !== 'undefined') DiagLog.log('logbook', `Draft entry created: ${entry.departure_icao}→${entry.destination_icao} id=${entry.id}`);
                })
                .catch(err => {
                    console.error('[Logbook] Auto-create failed:', err);
                    if (typeof DiagLog !== 'undefined') DiagLog.log('logbook', `Auto-create FAILED: ${err.message}`);
                });
        };

        // When the screen is off (or the app backgrounded), Android throttles
        // timers — a 2-second setTimeout may be delayed indefinitely before the WebView
        // is suspended. Skip the delay and write to IDB immediately in that case.
        // app._onScreen also knows the state at startup (AppHealth.isOnScreen),
        // before any 'flytab:screen' event.
        if (!this._onScreen || window.app?._onScreen === false || document.visibilityState === 'hidden') {
            doCreate();
        } else {
            setTimeout(doCreate, 2000);
        }
    }

    // ========== Internal: Helpers ==========

    async _findNearestAirport(lat, lon) {
        try {
            const nearby = await this._nasrDb.getAirportsNear(lat, lon, 10);
            if (nearby.length === 0) return null;
            nearby.sort((a, b) => {
                const distA = NasrDB.haversineNm(lat, lon, a.lat, a.lon);
                const distB = NasrDB.haversineNm(lat, lon, b.lat, b.lon);
                return distA - distB;
            });
            return nearby[0];
        } catch (err) {
            console.warn('[Logbook] Airport lookup failed:', err);
            return null;
        }
    }

    _getRouteString() {
        try {
            // Plans are stored in localStorage, not IDB
            const activePlan = JSON.parse(localStorage.getItem('flypi_active_plan') || 'null');
            const fp = activePlan?.flight_plan;
            if (fp) {
                if (typeof fp.route === 'string' && fp.route) return fp.route;
                if (Array.isArray(fp.route) && fp.route.length) return fp.route.join(' ');
            }
            const wps = activePlan?.waypoints;
            if (Array.isArray(wps) && wps.length) {
                return wps.map(wp => wp.icao || wp.id || wp.name || '???').join(' ');
            }
        } catch { /* ignore */ }
        return 'LOCAL';
    }

    async _getLastHobbs() {
        try {
            const entries = await this.getEntries({ limit: 1 });
            if (entries.length > 0 && entries[0].hobbs_end) return entries[0].hobbs_end;
        } catch { /* ignore */ }
        return 0;
    }

    _autoSync() {
        return CockpitConfig.get('flightRecording').autoSyncWhenOnline !== false;
    }

    async importFromEngineMonitor() {
        console.log('[Logbook] Import not yet available — local CSV scanning coming in Phase 3');
        return 0;
    }

    // ========== Internal: IndexedDB ==========

    async _openIdb() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(Logbook.IDB_NAME, Logbook.IDB_VERSION);

            req.onupgradeneeded = (event) => {
                const db = event.target.result;
                const oldVersion = event.oldVersion;
                if (!db.objectStoreNames.contains(Logbook.IDB_STORE)) {
                    const store = db.createObjectStore(Logbook.IDB_STORE, { keyPath: 'id' });
                    store.createIndex('date', 'date', { unique: false });
                    store.createIndex('created_at', 'created_at', { unique: false });
                    store.createIndex('synced', 'synced', { unique: false });
                }
                if (oldVersion < 4 && !db.objectStoreNames.contains(Logbook.IDB_ML_STORE)) {
                    db.createObjectStore(Logbook.IDB_ML_STORE, { keyPath: 'id' });
                }
                if (!db.objectStoreNames.contains('trips')) {
                    const store = db.createObjectStore('trips', { keyPath: 'id' });
                    store.createIndex('created_at', 'created_at', { unique: false });
                }
                // Snapshot to array first — DOMStringList is a live collection and
                // deleteObjectStore() shifts indices, causing for...of to skip entries.
                for (const name of Array.from(db.objectStoreNames)) {
                    if (name === 'flight_recordings' || name === 'flight_csvs') {
                        db.deleteObjectStore(name);
                    }
                }
            };

            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async _saveEntry(entry) {
        const db = await this._openIdb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(Logbook.IDB_STORE, 'readwrite');
            tx.objectStore(Logbook.IDB_STORE).put(entry);
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        });
    }

    // ========== Internal: CSV / HTML Helpers ==========

    _csvEscape(value) {
        if (!value) return '';
        const str = String(value);
        if (str.includes(',') || str.includes('"') || str.includes('\n')) {
            return '"' + str.replace(/"/g, '""') + '"';
        }
        return str;
    }

    _escHtml(str) {
        if (!str) return '';
        return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
}
