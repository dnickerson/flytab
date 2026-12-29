'use strict';

/**
 * RoutePlannerPanel
 * Ground planning tool: pill-based route editor + A* auto-routing.
 * Occupies #routePlannerPanel div; layout controlled by .route-editing on #cockpitContainer.
 * Only outward calls: app.applyRouteEdit(plan) and app.closeRoutePlanner().
 */
class RoutePlannerPanel {
    /**
     * Cruise planning burn at the aircraft's CONFIGURED cruise power
     * (`performance.cruise_pwr_pct`, currently 65%). 8.4 gph.
     *
     * This is the number the pilot actually reads in the route table, so it is
     * the one that matters. It is deliberately NOT `power_settings[].gph` for
     * the 61-65 band, which reads 8.1:
     *
     *   - `~/engine_analysis/build_power_curve.py:352` writes
     *     `"gph": round(gph_med, 1)` — every band value in that table is a
     *     MEDIAN, i.e. the burn on an average day.
     *   - Dana's governing principle is "we want to be on the side of planning
     *     more consumption rather than less": planning constants come from a
     *     conservative upper percentile, never a median or a mean. A median is
     *     precisely the statistic that principle excludes.
     *   - Binning `ml_phase == 'cruise'` rows by recorded %power across 53
     *     flight logs gives, for the 65-69% band: n=7,879, median 8.10,
     *     p85 8.40. 8.4 is the same distribution as the 8.1 band value, read at
     *     p85 instead of at the median.
     *
     * Dana's direct instruction, 2026-07-31: "use 8.4 for the cruise gal/hr".
     * Commit 65323c2 put 8.4 into RV9A_FALLBACK and RV9A_DEFAULT but this panel
     * still built its profile out of the band table, so the route table kept
     * showing the 8.1 median — ~0.93 gal MORE fuel remaining over a three-hour
     * cruise than planned, i.e. optimistic, the direction that runs tanks dry.
     *
     * KEEP IN SYNC, BY HAND, with `fuelPhases.cruise.gph` in
     * `web/shared/planning/planner/route-planner.js` (RV9A_FALLBACK) and
     * `web/shared/planning-adapters/idb-profile.js` (RV9A_DEFAULT). The active
     * profile itself is NOT readable from here: it lives behind
     * `IdbProfileStore.getActive()`, which is async and IndexedDB-backed, while
     * `_profileForPower()` is called synchronously inside render paths.
     * `tests/planning/fuel-constants-sync.test.js` is the machine check that the
     * hand-sync happened; it executes `_profileForPower()` and compares.
     *
     * DO NOT "correct" this back to 8.1 to match the band table, and do not
     * edit the band table up to match this — that table is measured median data.
     */
    static CRUISE_GPH_AT_CONFIGURED_POWER = 8.4;

    constructor(panelEl, nasrDb, planningAdapters) {
        this._el      = panelEl;
        this._nasrDb  = nasrDb;
        this._adapters = planningAdapters;

        // Route state — [{id, type}] where type: dep|dest|fix|awy|direct|fuel
        this._route   = [];
        // Index where next add-input item will be inserted (null = before last pill)
        this._insertIndex = null;

        // Coordinate cache from last RoutePlanner.plan() call; also populated by IDB lookups on Apply
        this._coords  = {};   // id -> {lat, lon}

        // RoutePlanner instance — built once, reused across plan() calls
        this._planner = null;
        this._terminalAnalyzer = null;
        this._nasrVersion = '';  // localStorage version at graph-build time

        // Planning options (persisted to localStorage)
        this._altitude      = 5500;
        this._maxLegHrs     = 2.0;
        this._selfServeOnly = false;
        this._reserveGal    = 10;

        // Display: compact view shows airways only (no transition fixes).
        // Default ON — pilots want the airway summary in the planner; the map
        // shows all fixes separately.
        this._compactView   = true;

        // Routing mode for A* planner. Default v-airways — GPS 175 doesn't support T-airways.
        this._routingMode   = 'v-airways';

        // DOM refs (set by _buildDOM)
        this._depInput     = null;
        this._destInput    = null;
        this._pillsEl      = null;
        this._avoidStripEl = null;
        this._addInput    = null;
        this._addSel      = null;
        this._routeStrEl  = null;
        this._ctxMenu     = null;
        this._ctxMenuIdx  = null;
        this._typeSubMenu = null;
        this._summaryEl   = null;   // summary bar element
        this._popupOverlay= null;   // settings popup overlay
        this._popupEl     = null;
        this._legBtnsEl   = null;   // leg-button container (for active-state sync)
        this._saveBtn     = null;   // enabled when _lastPlan is set
        this._plansBtn    = null;

        this._reserveInput = null;
        this._modeSel      = null;
        this._terminalRouting = 'off';
        this._terminalSel     = null;
        this._statsEl      = null;
        this._warnStripEl  = null;

        // Drag state
        this._dragIdx = null;

        // Avoid list — IDs of fixes/airways the user has chosen to route around
        this._avoidList = [];

        // Render epoch — incremented on each _renderPills() call to invalidate stale long-press timers
        this._renderEpoch = 0;

        // Document click handler ref for destroy()
        this._onDocClick = null;

        // Winds / performance opts
        this._departureTime = null;     // Date | null
        this._cruiseAltFt   = null;     // number | null — separate from _altitude (A* planning alt)
        this._pctPower      = 65;
        this._altSel        = null;     // <select> DOM ref
        this._depTimeSel    = null;     // <input datetime-local> DOM ref
        this._pwrSel        = null;     // <select> DOM ref
        this._lastPlan      = null;     // raw A* result before winds applied
        this._currentPlan   = null;     // wind-corrected result
        this._fetchingWinds = false;
        this._windsPromise  = null;     // pending _applyWindsToLastPlan() call
        this._lastWinds     = null;     // most recently fetched winds data
        this._lastWindsAt   = null;     // Date.now() when _lastWinds was set (null with no winds)
        this._windWarnings  = [];
        this._optTableEl    = null;     // optimizer table container div
        this._lastMos       = null;     // MOS data for mixing height (Feature C)
        this._meaEpoch      = 0;        // stale-fetch guard for _fetchRouteMea (Feature B)

        // Cache: Map<"FIXA|FIXB", airwayId> for airway inference on paste/load.
        // Populated lazily by _getAirwayPairCache().
        this._airwayPairCache = null;
    }

    /** Build DOM, wire events, start building airway graph. */
    init() {
        this._loadOpts();
        this._buildDOM();
        this._startBuildPlanner();
    }

    /** Load plan into pill editor and show. Called by app.openRoutePlanner(plan). */
    async open(plan) {
        this._openSeq = (this._openSeq || 0) + 1;
        this._applyAborted = false;
        this._loadPlan(plan);
        await this._inferAirwaysIntoRoute();
        this._render();

        // Always reset computed-plan state so a different trip doesn't inherit
        // the previous trip's _lastPlan and show stale distance/fuel in the
        // stats bar. We synthesize a fresh _lastPlan below.
        this._lastPlan    = null;
        this._currentPlan = null;
        this._lastMos     = null;
        this._syncSaveBtnState();

        // Synthesize _lastPlan from the loaded plan's waypoints so
        // _applyWindsToLastPlan can compute stats without needing the user to
        // run Plan first. Only forward the fields recomputeLegs actually needs —
        // do NOT splat the whole saved plan, which would paint stale summary/legs
        // from the prior trip until the async recompute finishes.
        if (plan?.waypoints?.length >= 2) {
            this._lastPlan = {
                departure:   plan.departure,
                destination: plan.destination,
                waypoints: plan.waypoints.map(wp => ({
                    ...wp,
                    id: wp.icao || wp.name || wp.fix || wp.id,
                })),
            };
            this._syncSaveBtnState();
        }

        if (this._lastPlan) {
            this._windsPromise = this._applyWindsToLastPlan();
        }
    }

    /** Clear state. Called by app.closeRoutePlanner(). */
    close() {
        this._applyAborted = true;
        this._route        = [];
        this._insertIndex  = null;
    }

    /**
     * Set destination for a direct-to from present position.
     * Keeps the existing departure pill; clears all intermediates.
     * Called after openRoutePlanner() so _loadPlan has already run.
     */
    setDirectTo(apt) {
        const icao = apt.icao || apt.id || apt.name || '?';
        const dep  = this._route.find(p => p.type === 'dep');
        this._route       = dep ? [dep, { id: icao, type: 'dest' }] : [{ id: icao, type: 'dest' }];
        this._insertIndex = null;
        if (Number.isFinite(apt.lat) && Number.isFinite(apt.lon)) this._coords[icao] = { lat: apt.lat, lon: apt.lon };
        if (this._destInput) this._destInput.value = icao;
        if (this._depInput && dep) this._depInput.value = dep.id;
        this._render();
    }

    /**
     * Remove the approach/arrival fixes of the destination at index d (those just
     * before it and the missed approach after it). Returns the destination's new index.
     */
    _dropProcedure(d, kind = null) {
        const r = this._route;
        if (d < 0) return d;
        // kind: only that kind of procedure (an approach replaces an approach, not
        // the STAR before it -- pre-merge review, 2026-10-16). proc === true: an
        // older save without the kind, treated as either.
        const drop = (p) => p.proc && (kind == null || p.proc === kind || p.proc === true);
        for (let k = r.length - 1; k > d; k--) if (drop(r[k])) r.splice(k, 1);
        for (let k = d - 1; k > 0 && r[k].proc; k--) if (drop(r[k])) { r.splice(k, 1); d--; }
        return d;
    }

    /**
     * Insert approach procedure waypoints into the current route.
     * Called from the cifp:load-procedure custom event fired by ApproachCharts.
     *
     * @param {string}  icao          FAA filesystem id of the destination airport (e.g. 'X60', 'KLKR')
     * @param {Array}   insertBefore  Waypoints to insert before the airport: IAF … RW##
     * @param {Array}   insertAfter   Waypoints to insert after the airport: MAP, missed approach fixes
     * @param {Object}  airportWp     Airport waypoint (runway threshold) — used for coord storage only
     * @param {string}  procType      'APPROACH' (default) or 'STAR'
     */
    insertApproach({ icao, insertBefore, insertAfter, airportWp, procType }) {
        const kind = procType === 'STAR' ? 'STAR' : 'APPROACH';
        // Cache coordinates so the planner can resolve approach fixes without a NASR lookup
        const storeCoord = (wp) => {
            if (!wp || !Number.isFinite(wp.lat) || !Number.isFinite(wp.lon)) return;
            this._coords[wp.icao] = { lat: wp.lat, lon: wp.lon };
            // Store K-prefixed form too so either ID variant resolves in _buildSegment
            if (wp.icao.length <= 3) this._coords['K' + wp.icao] = { lat: wp.lat, lon: wp.lon };
        };
        insertBefore.forEach(storeCoord);
        insertAfter.forEach(storeCoord);
        if (airportWp) storeCoord(airportWp);

        // Find the airport pill — route may use K-prefixed id even if icao is bare (X60 vs KX60)
        const kId  = icao.length <= 3 ? 'K' + icao : icao;
        const bare = icao.length === 4 && icao[0] === 'K' ? icao.slice(1) : icao;
        // Bare id on a plain fix pill is a navaid sharing the name (KGSO vs GSO VOR), not the airport.
        const isAirport = (p) => p.id === icao || p.id === kId || (p.id === bare && p.type !== 'fix');
        // Prefer the dest pill: a first-match scan anchors on the dep pill when dep == dest.
        let airportIdx = this._route.findIndex(p => p.type === 'dest' && isAirport(p));
        if (airportIdx < 0) airportIdx = this._route.findIndex(p => p.type !== 'dep' && isAirport(p));
        if (airportIdx < 0) airportIdx = this._route.findIndex(isAirport);

        // A new approach into the destination replaces the one loaded before: both were
        // flown (RNAV 07, then ILS 25 after a runway change -- review, 2026-10-16; the
        // original planner still did it until 2026-12-28). A STAR replaces a STAR.
        let replaced = false;
        if (airportIdx >= 0 && this._route[airportIdx].type === 'dest') {
            const before = this._route.length;
            airportIdx = this._dropProcedure(airportIdx, kind);
            replaced = this._route.length !== before;
        }

        // proc: an approach fix for this airport; REV drops it (it belongs to
        // the old destination's approach, not the way back).
        const toPill = (wp) => Object.assign(
            // the kind ('APPROACH' / 'STAR'): an approach replaces an approach, not an arrival
            { id: wp.icao, type: 'fix', proc: kind },
            wp.alt != null ? { altFt: wp.alt } : {}
        );
        const beforePills = insertBefore.map(toPill);
        const afterPills  = insertAfter.map(toPill);

        if (airportIdx >= 0) {
            // Airport is in the route — splice approach fixes around it
            if (afterPills.length > 0) this._route.splice(airportIdx + 1, 0, ...afterPills);
            // An arrival goes before an approach already loaded, not between its runway and the airport.
            let at = airportIdx;
            if (kind === 'STAR') while (at > 1 && this._route[at - 1].proc) at--;
            if (beforePills.length > 0) this._route.splice(at, 0, ...beforePills);
        } else {
            // Airport not in route — append before the destination pill (or at end)
            const destIdx = this._destPillIndex();
            const insertAt = destIdx >= 0 ? destIdx : this._route.length;
            this._route.splice(insertAt, 0, ...beforePills, ...afterPills);
        }

        this._render();
        if (replaced) this._toast(kind === 'STAR' ? 'Arrival replaced' : 'Approach replaced');
    }

    /**
     * Drop airway tags a fix isn't in the run of. The tagging above carries an
     * airway past a fuel stop (KLKR V37 CRG ⛽KHEG BRADO ORL tagged BRADO and ORL
     * V37), and compact view then hid BRADO as an interior V37 fix
     * (2026-10-16). A run starts at an airway pill; departure, destination,
     * fuel stops, airports and DIRECT end it.
     */
    _normalizeAirwayTags() {
        let run = null;
        for (const p of this._route) {
            if (p.type === 'awy') { run = p.id; continue; }
            if (p.type === 'fix') { if (p.airway && p.airway !== run) delete p.airway; continue; }
            run = null;
        }
    }

    /** Index of the 'dest' pill, or -1. Not the last pill: missed-approach fixes follow it. */
    _destPillIndex() {
        for (let i = this._route.length - 1; i >= 0; i--) {
            if (this._route[i].type === 'dest') return i;
        }
        return -1;
    }

    _wpId(wp) {
        return wp.icao || wp.id || wp.name;
    }

    /**
     * Index in wps of the destination: the waypoint marked isDest from the DEST pill
     * (ActiveRoute.markedDestIndex — missed-approach fixes may follow it), else the
     * last match for the dest pill's id, else the last waypoint.
     */
    _destWaypointIndex(wps) {
        const marked = typeof ActiveRoute !== 'undefined' ? ActiveRoute.markedDestIndex(wps) : -1;
        if (marked >= 0) return marked;
        const destId = this._route[this._destPillIndex()]?.id;
        if (destId) {
            for (let i = wps.length - 1; i > 0; i--) {
                if (this._wpId(wps[i]) === destId) return i;
            }
        }
        return wps.length - 1;
    }

    /** Clean up listeners. Call when the panel is permanently removed. */
    destroy() {
        if (this._onDocClick) {
            document.removeEventListener('click', this._onDocClick);
            this._onDocClick = null;
        }
        if (this._ctxMenu) {
            this._ctxMenu.remove();
            this._ctxMenu = null;
        }
        if (this._typeSubMenu) {
            this._typeSubMenu.remove();
            this._typeSubMenu = null;
        }
        if (this._popupOverlay) {
            this._popupOverlay.remove();
            this._popupOverlay = null;
        }
    }

    // ── Persistence ──────────────────────────────────────────────────────────

    _loadOpts() {
        try {
            const saved = JSON.parse(localStorage.getItem('flypi_planner_opts') || '{}');
            if (saved.altitude      != null) this._altitude      = saved.altitude;
            if (saved.maxLegHrs     != null) this._maxLegHrs     = saved.maxLegHrs;
            // Not applied: NASR has no self-serve fuel data (0 of 19,135 airports),
            // so "self-serve only" rejected every fuel stop, and no screen offers
            // the option to turn it off (2026-10-16).
            this._selfServeOnly = false;
            if (saved.reserveGal    != null) this._reserveGal    = saved.reserveGal;
            if (saved.compactView   != null) this._compactView   = saved.compactView;
            if (saved.routingMode   != null) this._routingMode   = saved.routingMode;
            if (saved.terminalRouting != null) this._terminalRouting = saved.terminalRouting;
            if (Array.isArray(saved.avoidList)) this._avoidList  = saved.avoidList;
            if (saved.departureTime) this._departureTime = new Date(saved.departureTime);
            // Saved as cleared (Now / Auto) -- e.g. by the other planner, which
            // shares these settings: clear it here too, not keep a stale value.
            else if ('departureTime' in saved) this._departureTime = null;
            if (saved.cruiseAltFt  != null) {
                this._cruiseAltFt = saved.cruiseAltFt;
                this._altitude    = saved.cruiseAltFt;
                if (this._altSel) this._altSel.value = String(saved.cruiseAltFt);
            } else if ('cruiseAltFt' in saved) {
                this._cruiseAltFt = null;
                if (this._altSel) this._altSel.value = '';
            }
            if (saved.pctPower != null) {
                this._pctPower = saved.pctPower;
                if (this._pwrSel) this._pwrSel.value = String(saved.pctPower);
            }
        } catch {}
        this._updateSummaryBar();
    }

    _saveOpts() {
        try {
            localStorage.setItem('flypi_planner_opts', JSON.stringify({
                altitude:      this._altitude,
                maxLegHrs:     this._maxLegHrs,
                selfServeOnly: this._selfServeOnly,
                reserveGal:    this._reserveGal,
                compactView:   this._compactView,
                routingMode:   this._routingMode,
                terminalRouting: this._terminalRouting,
                avoidList:     this._avoidList,
                departureTime: this._departureTime ? this._departureTime.toISOString() : null,
                cruiseAltFt:   this._cruiseAltFt,
                pctPower:      this._pctPower,
            }));
        } catch {}
    }

    // ── Plan loader ───────────────────────────────────────────────────────────

    _loadPlan(plan) {
        if (!plan) { this._route = []; return; }

        // Prefer flight_plan.route — it preserves airway pills (V143, T295, etc.)
        // that otherwise would be stripped when only waypoints are saved.
        // Process the array directly — joining with spaces would split multi-word
        // fix names like 'La Guardia' into two pills (LA + GUARDIA).
        const routeIds = plan.flight_plan?.route;
        // Normalize: if routeIds is a Field 15 string (older saves), split into array.
        const routeArr = Array.isArray(routeIds)
            ? (routeIds.length >= 2 ? routeIds : null)
            : (typeof routeIds === 'string' && routeIds.trim()
                ? routeIds.trim().split(/\s+/).filter(Boolean)
                : null);
        // Missed-approach fixes follow the dest; find it by id (last match, as dep may equal dest).
        const savedDest = plan.flight_plan?.destination || plan.destination || null;
        const destIndexIn = (ids) => {
            const j = savedDest ? ids.lastIndexOf(savedDest) : -1;
            return j > 0 ? j : ids.length - 1;
        };
        if (routeArr && routeArr.length >= 2) {
            const destIdx = destIndexIn(routeArr);
            this._route = routeArr.map((id, i) => {
                let type;
                if (i === 0)                          type = 'dep';
                else if (i === destIdx)               type = 'dest';
                else if (/^[VTJQ]\d/.test(id))        type = 'awy';
                else if (id === 'DIRECT' || id === 'DCT') type = 'direct';
                else                                   type = 'fix';
                return { id, type };
            });
            // Re-tag fix pills with their preceding airway so _collapseSameAirway
            // can identify interior fixes in compact view. Without this, saved
            // routes load with no airway tags and compact has nothing to hide.
            let activeAirway = null;
            for (const pill of this._route) {
                if (pill.type === 'awy')    activeAirway = pill.id;
                // No airway continues past the destination; fixes after it are a missed approach.
                else if (pill.type === 'direct' || pill.type === 'dest') activeAirway = null;
                else if (pill.type === 'fix' && activeAirway) pill.airway = activeAirway;
            }
        } else {
            const wps = plan.waypoints || [];
            if (wps.length === 0) { this._route = []; return; }
            // Fall back to fix-only pills from waypoints (no airway annotation)
            const ids = wps.map(wp => wp.icao || wp.name || wp.fix || '?');
            const destIdx = destIndexIn(ids);
            this._route = ids.map((id, i) => {
                let type = 'fix';
                if (i === 0)            type = 'dep';
                else if (i === destIdx) type = 'dest';
                return { id, type };
            });
        }

        // Seed _coords from loaded plan so Apply works without re-running plan()
        const wps = plan.waypoints || [];
        for (const wp of wps) {
            const id = wp.icao || wp.name || wp.fix;
            if (id && Number.isFinite(wp.lat) && Number.isFinite(wp.lon))
                this._coords[id] = { lat: wp.lat, lon: wp.lon };
        }

        // Restore per-waypoint data the pills lost (both load paths build pills
        // from IDs only): altFt, fuel stops (Plan and Apply read waypoint.fuelStop
        // from the pill type), and approach-procedure marks (insertApproach; REV
        // drops those fixes). By POSITION, walking point pills and waypoints in
        // order: an id can appear twice (an en-route fix that is also an approach
        // or missed-approach fix), and by id the en-route one took the approach's
        // mark and altitude -- REV then deleted it (2026-10-15 review, H2).
        // Airways as applied, when the saved waypoints record them (the airway
        // each fix was reached on): the tagging above carried an airway to every
        // fix after it, so a direct leg after an airway exit reloaded as airway
        // and BLOTS (the exit) was hidden in compact view (review, 2026-10-16).
        // Plans without that record (older, or from plan sync) keep the tagging.
        const savedAirways = wps.some(w => w && w.airway);
        let wpAt = 0;
        for (const pill of this._route) {
            if (pill.type === 'awy' || pill.type === 'direct') continue;
            let k = wpAt;
            while (k < wps.length && (wps[k].icao || wps[k].name || wps[k].fix) !== pill.id) k++;
            if (k >= wps.length) continue;            // not among the waypoints: nothing to restore
            const wp = wps[k];
            wpAt = k + 1;
            if (wp.altFt != null) pill.altFt = wp.altFt;
            if (savedAirways && pill.type === 'fix') {
                if (wp.airway && wp.airway !== 'DIRECT') pill.airway = wp.airway;
                else delete pill.airway;
            }
            if (pill.type === 'fix' && wp.fuelStop) { pill.type = 'fuel'; delete pill.airway; }
            if (pill.type === 'fix' && wp.proc) pill.proc = wp.proc;      // true, or 'APPROACH' / 'STAR'
        }
        this._normalizeAirwayTags();

        this._syncFieldsFromPills();
    }

    // ── Async planner build ───────────────────────────────────────────────────

    _startBuildPlanner() {
        // Use the new planning library via window.FlyTabPlanning. If the module
        // hasn't loaded yet (asynchronous), wait for the 'flytab-planning:ready' event.
        this._nasrVersion = localStorage.getItem('flypi_nasr_version') || '';
        const start = () => {
            try {
                this._planner = new window.FlyTabPlanning.RoutePlanner(this._adapters);
                if (window.FlyTabPlanning.TerminalAnalyzer) {
                    this._terminalAnalyzer = new window.FlyTabPlanning.TerminalAnalyzer(
                        this._adapters.aero);
                }
            } catch (err) {
                console.warn('[RoutePlannerPanel] planner init failed:', err);
            }
        };
        if (window.FlyTabPlanning?.RoutePlanner) start();
        else document.addEventListener('flytab-planning:ready', start, { once: true });
    }

    /**
     * Read record counts from the NASR database so the user can see at a glance
     * whether the NASR import populated the right stores. Returns a summary string.
     */
    async _diagnoseIdb() {
        const dbName = this._nasrDb?.constructor?.DB_NAME || 'flypi';
        const STORES = ['airports', 'airways', 'navaids', 'fixes', 'sua'];
        const counts = {};
        let dbVersion = null;
        try {
            const db = await new Promise((resolve, reject) => {
                const req = indexedDB.open(dbName);
                req.onsuccess = () => resolve(req.result);
                req.onerror   = () => reject(req.error);
            });
            dbVersion = db.version;
            const existing = STORES.filter(n => db.objectStoreNames.contains(n));
            for (const name of STORES) {
                if (!existing.includes(name)) { counts[name] = 'no store'; continue; }
                counts[name] = await new Promise((resolve, reject) => {
                    const tx = db.transaction(name, 'readonly');
                    const req = tx.objectStore(name).count();
                    req.onsuccess = () => resolve(req.result);
                    req.onerror   = () => reject(req.error);
                });
            }
            db.close();
        } catch (err) {
            return `IDB read failed: ${err?.message || err}`;
        }
        const parts = STORES.map(n => `${n}=${counts[n]}`);
        return `${dbName} v${dbVersion}, ${parts.join(', ')}`;
    }

    _checkPlannerVersion() {
        const current = localStorage.getItem('flypi_nasr_version') || '';
        if (current !== this._nasrVersion) {
            this._nasrVersion = current;
            this._planner = null;
            this._startBuildPlanner();
        }
    }

    // ── DOM builder ───────────────────────────────────────────────────────────

    _buildDOM() {
        this._el.innerHTML = '';

        const inner = document.createElement('div');
        inner.className = 'rpp-inner';

        inner.appendChild(this._buildHeader());
        inner.appendChild(this._buildTopRow());
        inner.appendChild(this._buildSummaryBar());

        // Avoid strip
        this._avoidStripEl = document.createElement('div');
        this._avoidStripEl.className = 'rpp-avoid-strip';
        this._avoidStripEl.style.display = 'none';
        inner.appendChild(this._avoidStripEl);

        // Amber warning strip
        this._warnStripEl = document.createElement('div');
        this._warnStripEl.className = 'rpp-warn-strip';
        this._warnStripEl.style.display = 'none';
        inner.appendChild(this._warnStripEl);

        // Stats bar
        this._statsEl = document.createElement('div');
        this._statsEl.className = 'rpp-stats';
        this._statsEl.style.display = 'none';
        inner.appendChild(this._statsEl);

        // Pill box
        const pillBox = document.createElement('div');
        pillBox.className = 'rpp-pill-box';
        this._pillsEl = document.createElement('div');
        this._pillsEl.className = 'rpp-pills';
        pillBox.appendChild(this._pillsEl);
        inner.appendChild(pillBox);

        inner.appendChild(this._buildAddRow());
        inner.appendChild(this._buildToolbar());

        this._routeStrEl = document.createElement('div');
        this._routeStrEl.hidden = true;
        inner.appendChild(this._routeStrEl);

        this._el.appendChild(inner);

        this._buildContextMenu();
        this._buildSettingsPopup();
    }

    _buildHeader() {
        const hdr = document.createElement('div');
        hdr.className = 'rpp-header';
        const title = document.createElement('div');
        title.className = 'rpp-header-title';
        title.textContent = 'Route Planner';
        const closeBtn = document.createElement('button');
        closeBtn.className = 'rpp-close-btn';
        closeBtn.setAttribute('aria-label', 'Close');
        closeBtn.innerHTML = '&#x2715;';
        wireTap(closeBtn, () => {
            if (typeof app !== 'undefined') app.closeRoutePlanner();
        });
        hdr.appendChild(title);
        hdr.appendChild(closeBtn);
        return hdr;
    }

    _buildTopRow() {
        const row = document.createElement('div');
        row.className = 'rpp-top-row';

        // Departure
        const depWrap = document.createElement('div');
        depWrap.className = 'rpp-icao-wrap';
        const depLbl = document.createElement('div');
        depLbl.className = 'rpp-icao-lbl';
        depLbl.textContent = 'Dep';
        this._depInput = document.createElement('input');
        this._depInput.className = 'rpp-icao-inp';
        this._depInput.maxLength = 5;
        this._depInput.placeholder = 'ICAO';
        this._depInput.autocomplete = 'off';
        this._depInput.spellcheck = false;
        depWrap.appendChild(depLbl);
        depWrap.appendChild(this._depInput);

        const arrow = document.createElement('div');
        arrow.className = 'rpp-top-arrow';
        arrow.textContent = '→';

        // Destination
        const destWrap = document.createElement('div');
        destWrap.className = 'rpp-icao-wrap';
        const destLbl = document.createElement('div');
        destLbl.className = 'rpp-icao-lbl';
        destLbl.textContent = 'Dest';
        this._destInput = document.createElement('input');
        this._destInput.className = 'rpp-icao-inp';
        this._destInput.maxLength = 5;
        this._destInput.placeholder = 'ICAO';
        this._destInput.autocomplete = 'off';
        this._destInput.spellcheck = false;
        destWrap.appendChild(destLbl);
        destWrap.appendChild(this._destInput);

        // Fuel-stop / max-leg buttons
        const legGroup = document.createElement('div');
        legGroup.className = 'rpp-leg-group';
        const legLbl = document.createElement('div');
        legLbl.className = 'rpp-leg-group-lbl';
        legLbl.textContent = 'Fuel stop';
        this._legBtnsEl = document.createElement('div');
        this._legBtnsEl.className = 'rpp-leg-btns';
        [2.0, 2.5, 3.0].forEach(hrs => {
            const btn = document.createElement('button');
            btn.className = 'rpp-leg-btn' + (this._maxLegHrs === hrs ? ' active' : '');
            btn.textContent = hrs === 2.0 ? '2h' : hrs === 2.5 ? '2.5h' : '3h';
            btn.dataset.hrs = hrs;
            wireTap(btn, () => {
                this._commitFieldEdits();      // a DEST typed just before (touchend precedes blur)
                this._maxLegHrs = hrs;
                this._saveOpts();
                this._legBtnsEl.querySelectorAll('.rpp-leg-btn').forEach(b =>
                    b.classList.toggle('active', parseFloat(b.dataset.hrs) === hrs));
                if (this._route.length >= 2) this._recheckFuelStops();
            });
            this._legBtnsEl.appendChild(btn);
        });
        legGroup.appendChild(legLbl);
        legGroup.appendChild(this._legBtnsEl);

        const spacer = document.createElement('div');
        spacer.className = 'rpp-top-spacer';

        // Settings gear
        const settingsBtn = document.createElement('button');
        settingsBtn.className = 'rpp-settings-btn';
        settingsBtn.innerHTML =
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
            'stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">' +
            '<circle cx="12" cy="12" r="3"/>' +
            '<path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06' +
            'a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09' +
            'A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83' +
            'l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09' +
            'A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83' +
            'l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09' +
            'a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83' +
            'l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09' +
            'a1.65 1.65 0 0 0-1.51 1z"/></svg> Settings';
        wireTap(settingsBtn, () => this._openSettingsPopup());

        row.appendChild(depWrap);
        row.appendChild(arrow);
        row.appendChild(destWrap);
        row.appendChild(legGroup);
        row.appendChild(spacer);
        row.appendChild(settingsBtn);

        this._wireFieldEdits();

        return row;
    }

    /**
     * DEP/DEST inputs -> the dep/dest pills. A field commits when it loses focus
     * ('change'), and also when any toolbar action runs (_commitFieldEdits):
     * buttons fire on touchend, before the field loses focus, so Apply used to
     * send the old value -- KCDN -> KCDN after retyping KCDN -> KLKR (2026-10-15).
     * Only a field the pilot typed in since it was last committed or synced counts.
     */
    _wireFieldEdits() {
        this._depDirty = false;
        this._destDirty = false;
        this._depInput.addEventListener('input', () => { this._depDirty = true; });
        this._destInput.addEventListener('input', () => { this._destDirty = true; });
        this._depInput.addEventListener('change', () => this._commitFieldEdits());
        this._destInput.addEventListener('change', () => this._commitFieldEdits());
    }

    /** Commit typed DEP/DEST text to the pills (see _wireFieldEdits). */
    _commitFieldEdits() {
        let changed = false;
        if (this._depDirty && this._depInput) {
            this._depDirty = false;
            const v = this._depInput.value.trim().toUpperCase();
            if (v) {
                this._depInput.value = v;
                if (this._route[0]?.id !== v || this._route[0]?.type !== 'dep') {
                    if (this._route.length > 0) this._route[0] = { id: v, type: 'dep' };
                    else this._route.unshift({ id: v, type: 'dep' });
                    changed = true;
                }
            }
        }
        if (this._destDirty && this._destInput) {
            this._destDirty = false;
            const v = this._destInput.value.trim().toUpperCase();
            if (v) {
                this._destInput.value = v;
                const destIdx = this._destPillIndex();
                if (destIdx < 0 || this._route[destIdx].id !== v) {
                    if (destIdx >= 0) this._route[destIdx] = { id: v, type: 'dest' };
                    else if (this._route.length > 1) this._route[this._route.length - 1] = { id: v, type: 'dest' };
                    else this._route.push({ id: v, type: 'dest' });
                    changed = true;
                }
            }
        }
        if (changed) this._render();
        return changed;
    }

    /** DEP/DEST inputs from the dep pill and the dest pill (not the last pill). */
    _syncFieldsFromPills() {
        const firstFix = this._route.find(p => p.type !== 'awy' && p.type !== 'direct');
        const destPill = this._route[this._destPillIndex()];
        if (this._depInput  && firstFix) this._depInput.value  = firstFix.id;
        if (this._destInput && destPill) this._destInput.value = destPill.id;
        this._depDirty = false;
        this._destDirty = false;
    }

    _buildSummaryBar() {
        this._summaryEl = document.createElement('div');
        this._summaryEl.className = 'rpp-summary';
        this._summaryEl.title = 'Tap to edit settings';
        wireTap(this._summaryEl, () => this._openSettingsPopup());
        this._updateSummaryBar();
        return this._summaryEl;
    }

    _updateSummaryBar() {
        if (!this._summaryEl) return;
        const ROUTE_LABELS = {
            'v-airways':   'V-airways',
            't-airways':   'T-airways',
            'any':         'Any airway',
            'gps-direct':  'GPS Direct',
            'vors-direct': 'VORs Direct',
        };
        const altText   = this._cruiseAltFt
            ? this._cruiseAltFt.toLocaleString() + ' ft'
            : 'Auto VFR';
        const pwrText   = this._pctPower + '% LOP';
        const routeText = ROUTE_LABELS[this._routingMode] || this._routingMode;
        const depText   = this._departureTime
            ? this._departureTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + 'Z'
            : 'Now';
        const rsvText   = this._reserveGal + ' gal rsv';

        const chip = (lbl, val) =>
            `<span class="rpp-sum-chip"><span class="rpp-sum-lbl">${lbl}</span>` +
            `<span class="rpp-sum-val">${val}</span></span>`;
        const sep = '<span class="rpp-sum-sep">·</span>';

        this._summaryEl.innerHTML =
            chip('Alt', altText) + sep +
            chip('Pwr', pwrText) + sep +
            `<span class="rpp-sum-chip"><span class="rpp-sum-val">${routeText}</span></span>` + sep +
            chip('Dep', depText) + sep +
            `<span class="rpp-sum-chip"><span class="rpp-sum-val">${rsvText}</span></span>`;

        // Re-attach tap after innerHTML wipe
        wireTap(this._summaryEl, () => this._openSettingsPopup());
    }

    // Build a profile override from measured power-setting data and aircraft-config IAS values.
    _profileForPower(pctPower) {
        const perf = CockpitConfig.aircraftRaw?.performance;
        const powerSettings = perf?.power_settings;
        if (!powerSettings?.length) return null;
        const entry = powerSettings.find(s => s.pct === pctPower)
            || powerSettings.reduce((best, s) =>
                Math.abs(s.pct - pctPower) < Math.abs(best.pct - pctPower) ? s : best);
        if (!entry) return null;

        // Cruise burn: the band table gives MEDIAN gph (build_power_curve.py
        // writes `round(gph_med, 1)`), and planning must use a conservative
        // upper percentile instead — see CRUISE_GPH_AT_CONFIGURED_POWER above.
        // Only the aircraft's configured cruise power has a decided p85 figure,
        // so every OTHER selected power keeps its measured band value rather
        // than an invented one. rpm / mp / tas always come from the band.
        // Math.max, not a replacement: this may only ever raise planned burn.
        const atConfiguredCruise = perf?.cruise_pwr_pct != null
            && Number(pctPower) === Number(perf.cruise_pwr_pct);
        const cruiseGph = atConfiguredCruise
            ? Math.max(entry.gph, RoutePlannerPanel.CRUISE_GPH_AT_CONFIGURED_POWER)
            : entry.gph;

        // Level on an instrument approach (Dana, 2026-12-29: 50% or lower, not the
        // cruise power). Burn: the measured descent p85 (6.9 gph, at 50%), not the
        // band table's 46-50% figure, which is interpolated (no logged samples).
        const apPct = RoutePlannerPanel.approachPwr(perf?.instrument_approach_pwr_pct);
        const apBand = powerSettings.reduce((best, s) =>
            Math.abs(s.pct - apPct) < Math.abs(best.pct - apPct) ? s : best);
        const approachPower = apPct < entry.pct
            ? { percent_power: apPct, gph: Math.max(perf?.descent_gph ?? 6.9, apBand.gph), rpm: apBand.rpm, mp: apBand.mp }
            : {};

        return {
            id: 'rv9a-default', model: 'RV-9A',
            cruise_ktas:                entry.tas_kt,
            cruise_ias:                 perf?.cruise_speed_kt ?? 140,
            fuel_burn_gph:              cruiseGph,
            fuel_capacity_gal:          perf?.fuel_capacity_gal ?? 36,
            reserve_gal:                10,
            climb_rate_fpm:             perf?.climb_fpm ?? 1500,
            service_ceiling_ft:         17500,
            taxi_burn_gal:              0.33,
            max_hp:                     perf?.max_hp ?? 180,
            alt_power_loss_pct_per_kft: 3.0,
            equipment: { vAirways: true, tAirways: false, jAirways: false, gpsApproach: true },
            fuelPhases: {
                climb:   { rate_fpm: perf?.climb_fpm   ?? 1500,
                           gph:      perf?.climb_gph   ?? 15,
                           ias_kt:   perf?.climb_speed_kt ?? 120,
                           rpm: perf?.climb_rpm, mp: perf?.climb_mp,
                           percent_power: perf?.climb_pwr_pct },
                cruise:  { ias_kt:   perf?.cruise_speed_kt ?? 140,
                           gph:      cruiseGph,
                           rpm:      entry.rpm,  mp: entry.mp,
                           percent_power: entry.pct },
                // Descent fallback is 6.9, the measured descent p85 — NOT the
                // old 4.0 book guess, which under-planned descent burn by ~2.9
                // gph and therefore over-stated fuel remaining. Dead today
                // (`descent_gph` is present in aircraft-config.json), but it is
                // the same defect class as the cruise median above: a stale
                // optimistic default waiting for the config key to go missing.
                descent: { rate_fpm: perf?.descent_fpm ?? 700,
                           gph:      perf?.descent_gph ?? 6.9,
                           ias_kt:   perf?.descent_speed_kt ?? 170,
                           rpm: perf?.descent_rpm, mp: perf?.descent_mp,
                           percent_power: perf?.descent_pwr_pct },
                // Instrument approach speed: approach legs are timed at it
                // (Configuration -> Aircraft; 90 or 120 KIAS for this pilot), and
                // flown level at the approach power, never above the selected cruise.
                approach: { ias_kt: RoutePlannerPanel.approachIas(perf?.instrument_approach_ias_kt), ...approachPower },
            },
        };
    }

    _computeAltComparison() {
        const ALTS = [3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 11000, 12000, 13000, 18000];
        const O2_REQUIRED_FT = 14000; // FAR 91.211: supplemental O2 required above this altitude
        if (!this._lastPlan || !this._lastPlan.waypoints || this._lastPlan.waypoints.length < 2) return [];
        const profileOverride = this._profileForPower(this._pctPower);

        // Nearest FD station to route midpoint for actual wind dir/spd per altitude
        let fdStation = null;
        if (this._lastWinds && window.FlyTabPlanning?.findNearestFdStation) {
            const wps = this._lastPlan.waypoints;
            const midLat = wps.reduce((s, w) => s + w.lat, 0) / wps.length;
            const midLon = wps.reduce((s, w) => s + w.lon, 0) / wps.length;
            fdStation = window.FlyTabPlanning.findNearestFdStation(this._lastWinds, midLat, midLon);
        }

        const rows = [];
        for (const altFt of ALTS) {
            if (altFt > O2_REQUIRED_FT) {
                rows.push({ altFt, aboveCeiling: true });
                continue;
            }
            const result = this._planner.recomputeLegs(this._lastPlan, profileOverride, {
                cruiseAltFt: altFt,
                winds:       this._lastWinds ?? undefined,
                pctPower:    this._pctPower,
            });
            const s = result.summary;
            const gsKt = s.totalEteHrs > 0 ? Math.round(s.totalDistNm / s.totalEteHrs) : 0;
            // Use per-leg windKt from recomputeLegs (gs−tas with actual wind applied).
            // This avoids the spurious headwind that appears when subtracting cruise-only
            // TAS from a trip-average GS that includes slower climb/descent phases.
            // When winds are variable, legs have windKt=undefined → null → shows '—'.
            const legWinds = result.legs?.filter(l => l.windKt !== undefined) ?? [];
            const windKt = legWinds.length === (result.legs?.length ?? 0) && legWinds.length > 0
                ? Math.round(legWinds.reduce((sum, l) => sum + l.windKt * l.distNm, 0) /
                             legWinds.reduce((sum, l) => sum + l.distNm, 0))
                : null;
            let windDir = null, windSpd = null, windVariable = false;
            if (fdStation && this._lastWinds?.[fdStation] && window.FlyTabPlanning?.getWindAtAlt) {
                const entry = window.FlyTabPlanning.getWindAtAlt(this._lastWinds[fdStation], altFt);
                if (entry) {
                    if (entry.variable) { windVariable = true; }
                    else { windDir = entry.dir; windSpd = entry.spd; }
                }
            }
            rows.push({ altFt, eteHrs: s.totalEteHrs, gsKt, windKt, windDir, windSpd, windVariable, fuelGal: s.totalFuelGal, aboveCeiling: false });
        }
        const validRows = rows.filter(r => !r.aboveCeiling);
        if (validRows.length) {
            const best = validRows.reduce((a, b) => a.eteHrs < b.eteHrs ? a : b);
            best.isOptimal = true;
        }
        return rows;
    }

    async _fetchMos() {
        if (!this._lastPlan?.waypoints) return;
        const ids = this._lastPlan.waypoints
            .filter(wp => /^[A-Z]{4}$/.test(wp.icao ?? ''))
            .map(wp => wp.icao)
            .filter((v, i, a) => a.indexOf(v) === i)  // dedupe
            .join(',');
        if (!ids) return;
        const base = (typeof Settings !== 'undefined' && Settings.workerBase)
            ? Settings.workerBase : 'https://www.flywhere.app/api';
        const url = `${base}/mos?ids=${ids}`;
        const controller = new AbortController();
        let timeout = setTimeout(() => controller.abort(), 45000);
        try {
            let resp = await fetch(url, { signal: controller.signal });
            if (resp.status === 503) {
                clearTimeout(timeout);
                timeout = null;
                await new Promise(r => setTimeout(r, 2000));
                const ctrl2 = new AbortController();
                const t2 = setTimeout(() => ctrl2.abort(), 45000);
                try {
                    resp = await fetch(url, { signal: ctrl2.signal });
                } finally {
                    clearTimeout(t2);
                }
            }
            if (resp.ok) {
                const data = await resp.json();
                this._lastMos = { fetched_at: Date.now(), stations: data.stations };
            } else {
                this._lastMos = null;
            }
        } catch (_) {
            this._lastMos = null;
        } finally {
            if (timeout !== null) clearTimeout(timeout);
        }
        if (this._popupOverlay?.classList.contains('open')) this._renderOptTable();
    }

    async _fetchRouteMea() {
        if (!this._route) return;
        if (!this._nasrDb) return;
        const epoch = ++this._meaEpoch;

        for (let i = 0; i < this._route.length; i++) {
            const pill = this._route[i];
            if (pill.type !== 'awy') { pill.mea_ft = null; continue; }

            // Find adjacent fix pills (before and after this airway pill)
            const fromPill = this._route.slice(0, i).reverse().find(p => p.type !== 'awy');
            const toPill   = this._route.slice(i + 1).find(p => p.type !== 'awy');
            if (!fromPill || !toPill) { pill.mea_ft = null; continue; }

            try {
                const awy = await this._nasrDb.getAirway(pill.id);
                if (epoch !== this._meaEpoch) return;
                if (!awy || !awy.waypoints || !awy.segments) { pill.mea_ft = null; continue; }

                // Match waypoints by id, fallback to name
                const findWp = (fix) => {
                    const byId = awy.waypoints.find(w => w.id === fix.id);
                    if (byId) return byId;
                    const nameUp = (fix.id ?? fix.name ?? '').toUpperCase();
                    return awy.waypoints.find(w => (w.name ?? '').toUpperCase() === nameUp) ?? null;
                };

                const fromWp = findWp(fromPill);
                const toWp   = findWp(toPill);
                if (!fromWp || !toWp) { pill.mea_ft = null; continue; }

                // Find segment — direction-agnostic: match both endpoints (bidirectional AND)
                const seg = awy.segments.find(s =>
                    (s.from_seq === fromWp.seq && s.to_seq === toWp.seq) ||
                    (s.from_seq === toWp.seq && s.to_seq === fromWp.seq)
                );
                pill.mea_ft = seg ? (seg.mea_gnss_ft ?? seg.mea_ft ?? null) : null;
            } catch (_) {
                pill.mea_ft = null;
            }
        }

        // If a newer fetch started while we were awaiting, discard this result
        if (epoch !== this._meaEpoch) return;
        this._renderPills();
    }

    _getMixHt(departureTime) {
        if (!this._lastMos?.stations) return null;
        const refTime = departureTime instanceof Date ? departureTime.getTime() : Date.now();
        const heights = [];
        for (const station of Object.values(this._lastMos.stations)) {
            const periods = station.periods ?? station.data ?? [];
            if (!periods.length) continue;
            // Find period nearest to departureTime
            let best = periods[0];
            let bestDelta = Infinity;
            for (const p of periods) {
                const t = new Date(p.valid_time ?? p.validTime ?? p.time ?? 0).getTime();
                const delta = Math.abs(t - refTime);
                if (delta < bestDelta) { bestDelta = delta; best = p; }
            }
            const mh = best.mix_ht ?? best.mixHt ?? null;
            if (mh != null && mh > 0) heights.push(mh);
        }
        return heights.length ? Math.round(heights.reduce((a, b) => a + b, 0) / heights.length) : null;
    }

    _renderOptTable() {
        if (!this._optTableEl) return;
        const rows = this._computeAltComparison();
        if (!rows.length) {
            this._optTableEl.classList.remove('rpp-opt-has-mix');
            this._optTableEl.innerHTML = '<div class="rpp-opt-empty">Plan a route to see altitude comparison</div>';
            return;
        }

        const mixHt = this._getMixHt(this._departureTime ?? new Date());
        const hasMix = mixHt !== null && mixHt > 0;
        this._optTableEl.classList.toggle('rpp-opt-has-mix', hasMix);

        const windsOk = !!this._lastWinds;
        const calNote = windsOk ? null
            : this._fetchingWinds ? 'calm-air \xb7 winds loading…'
            : 'calm-air \xb7 no wind data';

        const fmtEte = (hrs) => RoutePlannerPanel.fmtHrs(hrs, 'colon');

        let html = '<div class="rpp-opt-header">';
        html += '<span>ALT</span><span>ETE</span><span>WIND</span><span>GS</span><span>GAL</span>';
        if (hasMix) html += '<span>BOUNDARY</span>';
        html += '</div>';

        const validRows = rows.filter(r => !r.aboveCeiling);
        const nearestFd = validRows.length > 0 ? validRows.reduce((best, r) =>
            Math.abs(r.altFt - this._cruiseAltFt) < Math.abs(best.altFt - this._cruiseAltFt) ? r : best
        ).altFt : -1;

        for (const row of rows) {
            const isSel = row.altFt === nearestFd;
            let cls = 'rpp-opt-row';
            if (isSel)         cls += ' rpp-opt-selected';
            if (row.aboveCeiling) cls += ' rpp-opt-dim';
            html += `<div class="${cls}" data-alt="${row.altFt}">`;
            html += `<span class="rpp-opt-alt">${row.altFt.toLocaleString()}</span>`;
            if (row.aboveCeiling) {
                html += '<span>—</span><span>—</span><span>—</span><span>—</span>';
                if (hasMix) html += '<span>—</span>';
            } else {
                const cmpStr = row.windKt == null ? '—'
                    : row.windKt > 0 ? `+${row.windKt}`
                    : String(row.windKt);
                const cmpCls = row.windKt == null ? '' : row.windKt >= 0 ? ' rpp-opt-wind-tail' : ' rpp-opt-wind-head';
                const rawWind = row.windVariable
                    ? `<span class="rpp-opt-wind-raw">VRB</span>`
                    : (row.windDir != null && row.windSpd != null)
                        ? `<span class="rpp-opt-wind-raw">${row.windDir}/${row.windSpd}</span>`
                        : '';
                html += `<span class="rpp-opt-ete">${fmtEte(row.eteHrs)}${row.isOptimal ? ' ★' : ''}</span>`;
                html += `<span class="rpp-opt-wind-cell">${rawWind}<span class="rpp-opt-wind-cmp${cmpCls}">${cmpStr}</span></span>`;
                html += `<span class="rpp-opt-gs">${row.gsKt}</span>`;
                html += `<span class="rpp-opt-gal">${row.fuelGal.toFixed(1)}</span>`;
                if (hasMix) {
                    if (row.altFt > mixHt) {
                        html += '<span class="rpp-opt-mix-ok">smooth</span>';
                    } else {
                        html += '<span class="rpp-opt-mix-warn">bumpy</span>';
                    }
                }
            }
            html += '</div>';
        }

        const noteParts = [];
        if (calNote) noteParts.push(calNote);
        if (hasMix && this._lastMos?.fetched_at) {
            const stations = Object.keys(this._lastMos.stations ?? {}).join(', ');
            noteParts.push(`mix ht ~${mixHt.toLocaleString()} ft (${stations})`);
        } else if (this._lastMos !== null) {
            noteParts.push('mix ht not reported');
        }
        if (noteParts.length) {
            html += `<div class="rpp-opt-note">${noteParts.join(' \xb7 ')}</div>`;
        }

        this._optTableEl.innerHTML = html;
    }

    _buildSettingsPopup() {
        this._popupOverlay = document.createElement('div');
        this._popupOverlay.className = 'rpp-popup-overlay';

        const popup = document.createElement('div');
        popup.className = 'rpp-popup';

        // Header
        const hdr = document.createElement('div');
        hdr.className = 'rpp-popup-hdr';
        const hdrTitle = document.createElement('div');
        hdrTitle.className = 'rpp-popup-title';
        hdrTitle.textContent = 'Flight Settings';
        const hdrClose = document.createElement('button');
        hdrClose.className = 'rpp-popup-hdr-close';
        hdrClose.textContent = '✕';
        wireTap(hdrClose, () => this._closeSettingsPopup());
        hdr.appendChild(hdrTitle);
        hdr.appendChild(hdrClose);
        popup.appendChild(hdr);

        const body = document.createElement('div');
        body.className = 'rpp-popup-body';

        const mkRow = (lbl, ctrl) => {
            const row = document.createElement('div');
            row.className = 'rpp-popup-row';
            const l = document.createElement('div');
            l.className = 'rpp-popup-lbl';
            l.textContent = lbl;
            const c = document.createElement('div');
            c.className = 'rpp-popup-ctrl';
            c.appendChild(ctrl);
            row.appendChild(l);
            row.appendChild(c);
            return row;
        };
        const mkSel = (options, currentVal) => {
            const sel = document.createElement('select');
            sel.className = 'rpp-popup-sel';
            options.forEach(([v, t]) => {
                const o = document.createElement('option');
                o.value = v; o.textContent = t;
                if (v === currentVal) o.selected = true;
                sel.appendChild(o);
            });
            return sel;
        };
        const mkSection = (label) => {
            const s = document.createElement('div');
            s.className = 'rpp-popup-section';
            s.textContent = label;
            return s;
        };

        // ── Winds & Performance ──
        body.appendChild(mkSection('Winds & Performance'));

        this._depTimeSel = document.createElement('input');
        this._depTimeSel.type = 'datetime-local';
        this._depTimeSel.className = 'rpp-popup-inp-dt';
        this._depTimeSel.addEventListener('change', () => {
            this._departureTime = this._depTimeSel.value ? new Date(this._depTimeSel.value) : null;
            this._saveOpts();
            this._updateSummaryBar();
            if (this._lastPlan) this._windsPromise = (this._windsPromise || Promise.resolve()).then(() => this._applyWindsToLastPlan());
        });
        body.appendChild(mkRow('Depart', this._depTimeSel));

        this._altSel = document.createElement('select');
        this._altSel.className = 'rpp-popup-sel';
        {
            const addGroup = (label, pairs) => {
                const grp = document.createElement('optgroup');
                grp.label = label;
                for (const [v, l] of pairs) {
                    const o = document.createElement('option');
                    o.value = v; o.textContent = l;
                    grp.appendChild(o);
                }
                this._altSel.appendChild(grp);
            };
            const autoOpt = document.createElement('option');
            autoOpt.value = ''; autoOpt.textContent = 'Auto';
            this._altSel.appendChild(autoOpt);
            addGroup('IFR (thousands)', [
                ['3000','3,000 ft'],['4000','4,000 ft'],['5000','5,000 ft'],
                ['6000','6,000 ft'],['7000','7,000 ft'],['8000','8,000 ft'],
                ['9000','9,000 ft'],['10000','10,000 ft'],['11000','11,000 ft'],
                ['12000','12,000 ft'],['13000','13,000 ft'],
            ]);
            addGroup('VFR (thousands+500)', [
                ['3500','3,500 ft'],['4500','4,500 ft'],['5500','5,500 ft'],
                ['6500','6,500 ft'],['7500','7,500 ft'],['8500','8,500 ft'],
                ['9500','9,500 ft'],['10500','10,500 ft'],['11500','11,500 ft'],
                ['12500','12,500 ft'],
            ]);
            this._altSel.value = this._cruiseAltFt ? String(this._cruiseAltFt) : '';
        }
        this._altSel.addEventListener('change', () => {
            this._cruiseAltFt = this._altSel.value ? parseInt(this._altSel.value, 10) : null;
            this._altitude    = this._cruiseAltFt ?? 5500;
            this._saveOpts();
            this._updateSummaryBar();
            this._renderOptTable();
            this._reRenderPillsInPlace();
            if (this._lastPlan) this._windsPromise = (this._windsPromise || Promise.resolve()).then(() => this._applyWindsToLastPlan());
        });
        body.appendChild(mkRow('Altitude', this._altSel));

        this._pwrSel = mkSel([
            ['55','55% LOP'],['60','60% LOP'],['65','65% LOP'],['70','70% LOP'],['75','75% LOP'],
        ], String(this._pctPower));
        this._pwrSel.addEventListener('change', () => {
            this._pctPower = parseInt(this._pwrSel.value, 10);
            this._saveOpts();
            this._updateSummaryBar();
            this._renderOptTable();
            if (this._lastPlan) this._windsPromise = (this._windsPromise || Promise.resolve()).then(() => this._applyWindsToLastPlan());
        });
        body.appendChild(mkRow('Power', this._pwrSel));

        this._optTableEl = document.createElement('div');
        this._optTableEl.className = 'rpp-opt-table';
        body.appendChild(this._optTableEl);

        // ── Routing & Fuel (single compact row) ──
        body.appendChild(mkSection('Routing & Fuel'));

        this._modeSel = mkSel([
            ['v-airways',  'V-airways (default)'],
            ['t-airways',  'T-airways (RNAV)'],
            ['any',        'Any airway'],
            ['gps-direct', 'GPS Direct'],
            ['vors-direct','VORs Direct'],
        ], this._routingMode);
        this._modeSel.addEventListener('change', () => {
            this._routingMode = this._modeSel.value;
            this._saveOpts();
            this._updateSummaryBar();
        });

        this._reserveInput = document.createElement('input');
        this._reserveInput.className = 'rpp-popup-inp-num';
        this._reserveInput.type = 'number';
        this._reserveInput.min = '1';
        this._reserveInput.max = '30';
        this._reserveInput.value = this._reserveGal;
        this._reserveInput.addEventListener('change', () => {
            this._reserveGal = parseInt(this._reserveInput.value, 10) || 10;
            this._saveOpts();
            this._updateSummaryBar();
        });
        const rsvUnit = document.createElement('span');
        rsvUnit.className = 'rpp-popup-unit';
        rsvUnit.textContent = 'gal';

        const pairRow = document.createElement('div');
        pairRow.className = 'rpp-popup-pair-row';
        const leftCell = document.createElement('div');
        leftCell.className = 'rpp-popup-pair-cell';
        const leftLbl = document.createElement('div');
        leftLbl.className = 'rpp-popup-lbl';
        leftLbl.textContent = 'Routing';
        leftCell.appendChild(leftLbl);
        leftCell.appendChild(this._modeSel);
        const rightCell = document.createElement('div');
        rightCell.className = 'rpp-popup-pair-cell rpp-popup-pair-rsv';
        const rightLbl = document.createElement('div');
        rightLbl.className = 'rpp-popup-lbl';
        rightLbl.textContent = 'Rsv';
        rightCell.appendChild(rightLbl);
        rightCell.appendChild(this._reserveInput);
        rightCell.appendChild(rsvUnit);
        pairRow.appendChild(leftCell);
        pairRow.appendChild(rightCell);
        body.appendChild(pairRow);

        this._terminalSel = mkSel([
            ['off',      'Off'],
            ['t-routes', 'T-routes'],
        ], this._terminalRouting);
        this._terminalSel.addEventListener('change', () => {
            this._terminalRouting = this._terminalSel.value;
            this._saveOpts();
        });
        body.appendChild(mkRow('Terminal areas', this._terminalSel));

        popup.appendChild(body);

        // Footer: Plan Route | Done
        const footer = document.createElement('div');
        footer.className = 'rpp-popup-footer';
        const planRouteBtn = document.createElement('button');
        planRouteBtn.className = 'rpp-popup-plan-btn';
        planRouteBtn.textContent = 'Plan Route';
        wireTap(planRouteBtn, () => { this._closeSettingsPopup(); this._onPlanRouteTap(); });
        const doneBtn = document.createElement('button');
        doneBtn.className = 'rpp-popup-done-btn';
        doneBtn.textContent = 'Done';
        wireTap(doneBtn, () => this._closeSettingsPopup());
        footer.appendChild(planRouteBtn);
        footer.appendChild(doneBtn);
        popup.appendChild(footer);

        this._popupOverlay.appendChild(popup);
        document.body.appendChild(this._popupOverlay);

        // Suppress synthetic click fired ~300ms after the touchend that opened
        // the popup — on Android the click dispatches to whichever element is at
        // the finger's final position, which in portrait mode is the overlay
        // backdrop (the popup content box doesn't reach the panel at bottom 40%).
        this._popupOverlay.addEventListener('click', e => {
            if (Date.now() - (this._popupOpenedAt || 0) < 400) return;
            if (e.target === this._popupOverlay) this._closeSettingsPopup();
        });
    }

    _openSettingsPopup() {
        if (this._depTimeSel && this._departureTime) {
            const d = this._departureTime;
            const pad = n => String(n).padStart(2, '0');
            this._depTimeSel.value =
                `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}` +
                `T${pad(d.getHours())}:${pad(d.getMinutes())}`;
        }
        if (this._altSel) this._altSel.value = this._cruiseAltFt ? String(this._cruiseAltFt) : '';
        if (this._pwrSel) this._pwrSel.value = String(this._pctPower);
        if (this._modeSel) this._modeSel.value = this._routingMode;
        if (this._terminalSel) this._terminalSel.value = this._terminalRouting;
        if (this._reserveInput) this._reserveInput.value = this._reserveGal;
        this._popupOpenedAt = Date.now();
        this._popupOverlay?.classList.add('open');
        const mosAge = this._lastMos ? (Date.now() - this._lastMos.fetched_at) : Infinity;
        if (this._lastPlan && mosAge > 60 * 60 * 1000) this._fetchMos();
        this._renderOptTable();
    }

    _closeSettingsPopup() {
        this._popupOverlay?.classList.remove('open');
    }

    /**
     * Show the terminal area routing wizard.
     * Returns a Map<icao, option> of pilot selections, or null if cancelled.
     * @param {object[]} terminalAreas
     * @returns {Promise<Map<string,object>|null>}
     */
    _showTerminalWizard(terminalAreas) {
        return new Promise((resolve) => {
            let pageIdx = 0;

            // Pre-select recommended option for each terminal area
            const selections = {};
            for (const ta of terminalAreas) {
                selections[ta.icao] = ta.options.find(o => o.recommended) || ta.options[0];
            }

            const overlay = document.createElement('div');
            overlay.className = 'rpp-wizard-overlay';

            const card = document.createElement('div');
            card.className = 'rpp-wizard-card';
            overlay.appendChild(card);

            const done = (result) => {
                overlay.remove();
                resolve(result);
            };

            const render = () => {
                card.innerHTML = '';
                const ta    = terminalAreas[pageIdx];
                const total = terminalAreas.length;
                const isLast = pageIdx === total - 1;

                // Header
                const hdr = document.createElement('div');
                hdr.className = 'rpp-wizard-hdr';
                const hdrTitle = document.createElement('div');
                hdrTitle.className = 'rpp-wizard-title';
                hdrTitle.textContent = `CLASS B: ${ta.name}`;
                const hdrPage = document.createElement('div');
                hdrPage.className = 'rpp-wizard-pager';
                hdrPage.textContent = total > 1 ? `${pageIdx + 1} of ${total}` : '';
                hdr.appendChild(hdrTitle);
                hdr.appendChild(hdrPage);
                card.appendChild(hdr);

                // Subtitle
                const sub = document.createElement('div');
                sub.className = 'rpp-wizard-sub';
                sub.textContent = `Route passes ${ta.distFromTrack}nm from track`;
                card.appendChild(sub);

                // Options
                const optList = document.createElement('div');
                optList.className = 'rpp-wizard-opts';

                for (const opt of ta.options) {
                    const isSelected = (opt === selections[ta.icao]);
                    const row = document.createElement('div');
                    row.className = 'rpp-wizard-opt-row' + (isSelected ? ' rpp-wizard-opt-selected' : '');

                    const radio = document.createElement('div');
                    radio.className = 'rpp-wizard-radio';
                    radio.textContent = isSelected ? '◉' : '○';

                    const text = document.createElement('div');
                    text.className = 'rpp-wizard-opt-text';

                    const lbl = document.createElement('div');
                    lbl.className = 'rpp-wizard-opt-label';
                    lbl.textContent = opt.label + (opt.recommended ? ' ★' : '');

                    const desc = document.createElement('div');
                    desc.className = 'rpp-wizard-opt-desc';
                    desc.textContent = opt.description;

                    text.appendChild(lbl);
                    text.appendChild(desc);
                    row.appendChild(radio);
                    row.appendChild(text);
                    optList.appendChild(row);

                    wireTap(row, () => {
                        selections[ta.icao] = opt;
                        render();
                    });
                }
                card.appendChild(optList);

                // Footer
                const footer = document.createElement('div');
                footer.className = 'rpp-wizard-footer';

                const cancelBtn = document.createElement('button');
                cancelBtn.className = 'rpp-wizard-btn rpp-wizard-btn-cancel';
                cancelBtn.textContent = 'Cancel';
                wireTap(cancelBtn, () => done(null));

                const continueBtn = document.createElement('button');
                continueBtn.className = 'rpp-wizard-btn rpp-wizard-btn-primary';
                continueBtn.textContent = isLast ? 'Plan Route' : 'Continue →';
                wireTap(continueBtn, () => {
                    if (isLast) {
                        done(new Map(Object.entries(selections)));
                    } else {
                        pageIdx++;
                        render();
                    }
                });

                footer.appendChild(cancelBtn);
                footer.appendChild(continueBtn);
                card.appendChild(footer);
            };

            render();
            this._el.appendChild(overlay);
        });
    }

    _buildAddRow() {
        const row = document.createElement('div');
        row.className = 'rpp-add-row';

        this._addInput = document.createElement('input');
        this._addInput.className = 'rpp-add-input';
        this._addInput.placeholder = 'Fix or airway (e.g. RIC, V3)';

        this._addSel = document.createElement('select');
        this._addSel.className = 'rpp-add-sel';
        [['fix','Fix'],['airport','Airport'],['fuel','Fuel Stop'],['awy','Airway'],['direct','Direct']].forEach(([v,t]) => {
            const o = document.createElement('option');
            o.value = v; o.textContent = t;
            this._addSel.appendChild(o);
        });

        const addBtn = document.createElement('button');
        addBtn.className = 'rpp-add-btn';
        addBtn.textContent = '+ Add';

        wireTap(addBtn, () => this._onAddTap());
        this._addInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') this._onAddTap();
        });

        row.appendChild(this._addInput);
        row.appendChild(this._addSel);
        row.appendChild(addBtn);

        return row;
    }

    _buildToolbar() {
        const bar = document.createElement('div');
        bar.className = 'rpp-toolbar';

        const mkBtn = (label, handler, extraClass = '') => {
            const btn = document.createElement('button');
            btn.className = 'rpp-tbtn' + (extraClass ? ' ' + extraClass : '');
            btn.textContent = label;
            // Typed DEP/DEST first: the tap lands before the field loses focus.
            wireTap(btn, (e) => { this._commitFieldEdits(); handler(e); });
            return btn;
        };

        // Clipboard ops side by side
        bar.appendChild(mkBtn('Paste', () => this._onPasteTap()));
        bar.appendChild(mkBtn('Copy',  () => this._onCopyTap()));

        // Plan = recompute existing pills with winds; does not replace route
        this._planBtn = mkBtn('Plan', () => this._onRecomputeTap());
        bar.appendChild(this._planBtn);

        bar.appendChild(mkBtn('Clear', () => this._onClearTap()));

        // REV: reverse the route and apply it (the way home)
        bar.appendChild(mkBtn('REV', () => this._onReverseTap(), 'rpp-tbtn-rev'));

        this._compactBtn = mkBtn('Compact',
            () => this._onCompactToggle(),
            this._compactView ? 'rpp-tbtn-active' : '');
        bar.appendChild(this._compactBtn);

        // Plans — opens PlanSync Device tab
        this._plansBtn = mkBtn('Plans', () => this._onPlansTap());
        bar.appendChild(this._plansBtn);

        // Save — disabled until _lastPlan is set
        this._saveBtn = mkBtn('Save', () => this._onSaveTap(), 'rpp-tbtn-save');
        this._saveBtn.disabled = true;
        bar.appendChild(this._saveBtn);

        bar.appendChild(mkBtn('Apply', () => this._onApplyKeepOpenTap(), 'rpp-tbtn-apply'));

        return bar;
    }

    async _onSaveTap() {
        if (!this._lastPlan) return;
        try {
            await this._saveCurrentTrip();
            this._toast('Plan saved.');
        } catch (err) {
            this._toast('Save failed: ' + (err?.message || err), 4000);
        }
    }

    _onPlansTap() {
        if (typeof planSync !== 'undefined' && planSync?.showDeviceTab) {
            planSync.showDeviceTab();
        } else if (typeof planSync !== 'undefined' && planSync?.show) {
            planSync.show();
        } else {
            window.app?.planSync?.showDeviceTab?.() || window.app?.planSync?.show?.();
        }
    }

    _syncSaveBtnState() {
        if (this._saveBtn) this._saveBtn.disabled = !this._lastPlan;
    }

    async _onRecomputeTap() {
        if (this._route.length < 2) {
            this._toast('Add at least 2 waypoints, or use Settings → Plan Route to auto-route');
            return;
        }
        const setBtn = (label, disabled) => {
            if (!this._planBtn) return;
            this._planBtn.textContent = label;
            this._planBtn.disabled = disabled;
            this._planBtn.classList.toggle('rpp-tbtn-busy', disabled);
        };
        setBtn('Planning…', true);
        try {
            // Let an in-flight recompute (e.g. open()'s) finish so it can't overwrite this one.
            if (this._windsPromise) await this._windsPromise.catch(() => {});

            // Plan the route the pills show now, not the last auto-routed or applied trip.
            const wps = await this._pillsToWaypoints();
            // A pill that can't be located is skipped; planning without it would compute a
            // different route than the one shown. Keep no stats rather than the old route's.
            const pillIds = this._route.filter(p => p.type !== 'awy' && p.type !== 'direct').map(p => p.id);
            if (wps.length < pillIds.length) {
                const found = new Set(wps.map(w => w.id));
                const missing = [...new Set(pillIds.filter(id => !found.has(id)))];
                this._toast(`Plan not updated — not found: ${missing.join(', ')}`, 4000);
                if (this._statsEl) this._statsEl.style.display = 'none';
                return;
            }
            if (wps.length < 2) {
                this._toast('Add at least 2 waypoints');
                return;
            }
            const fuelStops = wps.filter(w => w.fuelStop)
                .map(w => ({ icao: w.icao, lat: w.lat, lon: w.lon, name: w.name }));
            this._lastPlan = {
                departure:   wps[0].id,
                destination: wps[this._destWaypointIndex(wps)].id,
                waypoints:   wps,
                ...(fuelStops.length ? { fuelStops } : {}),
            };
            this._lastMos = null;
            this._syncSaveBtnState();
            // Stored so Apply (_doApply awaits _windsPromise) uses this plan's winds.
            this._windsPromise = this._applyWindsToLastPlan();
            await this._windsPromise;
        } finally {
            setBtn('Plan', false);
        }
    }

    _buildContextMenu() {
        this._ctxMenu = document.createElement('div');
        this._ctxMenu.className = 'rpp-menu';
        this._ctxMenu.innerHTML = `
            <div class="rpp-menu-label" id="rppMenuTitle">Waypoint</div>
            <div class="rpp-menu-sep"></div>
            <div class="rpp-menu-item" id="rppMInsertBefore">Insert before</div>
            <div class="rpp-menu-item" id="rppMInsertAfter">Insert after</div>
            <div class="rpp-menu-sep"></div>
            <div class="rpp-menu-item rpp-menu-has-sub" id="rppMChangeType">Change type <span class="rpp-menu-arrow">›</span></div>
            <div class="rpp-menu-sep" id="rppMAvoidSep"></div>
            <div class="rpp-menu-item rpp-menu-avoid" id="rppMAvoid">Avoid &amp; Re-plan</div>
            <div class="rpp-menu-sep"></div>
            <div class="rpp-menu-item" id="rppMAlt">Set altitude…</div>
            <div class="rpp-menu-sep"></div>
            <div class="rpp-menu-item danger" id="rppMDelete">Remove</div>
        `;
        document.body.appendChild(this._ctxMenu);

        // Type submenu — appears to the side of the main menu
        const TYPE_DEFS = [
            { type: 'fix',     label: 'Fix',         dotClass: 'rpp-dot-fix'    },
            { type: 'airport', label: 'Airport',      dotClass: 'rpp-dot-apt'    },
            { type: 'fuel',    label: 'Fuel Stop',    dotClass: 'rpp-dot-fuel'   },
            { type: 'awy',     label: 'Airway',       dotClass: 'rpp-dot-awy'    },
            { type: 'direct',  label: 'Direct (GPS)', dotClass: 'rpp-dot-direct' },
            { type: 'dep',     label: 'Departure',    dotClass: 'rpp-dot-dep'    },
            { type: 'dest',    label: 'Destination',  dotClass: 'rpp-dot-dest'   },
        ];
        this._typeSubMenu = document.createElement('div');
        this._typeSubMenu.className = 'rpp-menu rpp-type-submenu';
        this._typeSubMenu.innerHTML =
            `<div class="rpp-menu-label">Select type</div><div class="rpp-menu-sep"></div>` +
            TYPE_DEFS.map(d =>
                `<div class="rpp-menu-item rpp-type-item" data-type="${d.type}">` +
                `<span class="rpp-type-dot ${d.dotClass}"></span>${d.label}</div>`
            ).join('');
        document.body.appendChild(this._typeSubMenu);

        this._onDocClick = () => this._closeMenu();
        document.addEventListener('click', this._onDocClick);
        this._ctxMenu.addEventListener('click', e => e.stopPropagation());
        this._typeSubMenu.addEventListener('click', e => e.stopPropagation());

        this._ctxMenu.querySelector('#rppMDelete').addEventListener('click', () => {
            if (this._ctxMenuIdx !== null) this._route.splice(this._ctxMenuIdx, 1);
            this._closeMenu(); this._render();
        });
        this._ctxMenu.querySelector('#rppMInsertBefore').addEventListener('click', () => {
            const i = this._ctxMenuIdx; this._closeMenu();
            if (i !== null) { this._insertIndex = i; this._addInput.focus(); }
        });
        this._ctxMenu.querySelector('#rppMInsertAfter').addEventListener('click', () => {
            const i = this._ctxMenuIdx; this._closeMenu();
            if (i !== null) { this._insertIndex = i + 1; this._addInput.focus(); }
        });
        this._ctxMenu.querySelector('#rppMChangeType').addEventListener('click', (e) => {
            e.stopPropagation();
            if (this._ctxMenuIdx === null) return;
            this._openTypeSubmenu();
        });
        this._typeSubMenu.querySelectorAll('.rpp-type-item').forEach(item => {
            item.addEventListener('click', () => {
                if (this._ctxMenuIdx !== null)
                    this._route[this._ctxMenuIdx].type = item.dataset.type;
                this._closeMenu();
                this._render();
            });
        });
        this._ctxMenu.querySelector('#rppMAvoid').addEventListener('click', () => {
            const i = this._ctxMenuIdx;
            this._closeMenu();
            if (i === null) return;
            const item = this._route[i];
            if (!this._avoidList.includes(item.id)) this._avoidList.push(item.id);
            this._route.splice(i, 1);
            this._saveOpts();
            this._render();
            this._onPlanRouteTap();
        });
        this._ctxMenu.querySelector('#rppMAlt').addEventListener('click', () => {
            const i = this._ctxMenuIdx; this._closeMenu();
            if (i === null) return;
            const item = this._route[i];
            if (item.type !== 'fix') return;
            const current = item.altFt ? String(item.altFt) : '';
            const input = prompt(`Altitude for ${item.id} (ft, blank = route default):`, current);
            if (input === null) return;
            item.altFt = input.trim() ? parseInt(input) : undefined;
            this._saveOpts();
            this._render();
            if (this._lastPlan) this._windsPromise = (this._windsPromise || Promise.resolve()).then(() => this._applyWindsToLastPlan());
        });
    }

    _openTypeSubmenu() {
        const anchorEl = this._ctxMenu.querySelector('#rppMChangeType');
        const anchorRect = anchorEl.getBoundingClientRect();
        const menuRect   = this._ctxMenu.getBoundingClientRect();

        // Measure submenu off-screen before positioning
        this._typeSubMenu.style.left = '-9999px';
        this._typeSubMenu.style.top  = '-9999px';
        this._typeSubMenu.classList.add('open');
        const subRect = this._typeSubMenu.getBoundingClientRect();
        const sw = subRect.width  || 170;
        const sh = subRect.height || 240;

        // Prefer right of main menu; flip left if not enough room
        let x = menuRect.right + 6;
        if (x + sw > window.innerWidth - 4) x = menuRect.left - sw - 6;

        // Align top of submenu with the "Change type" item; clamp vertically
        let y = anchorRect.top;
        y = Math.min(Math.max(4, y), window.innerHeight - sh - 4);

        this._typeSubMenu.style.left = x + 'px';
        this._typeSubMenu.style.top  = y + 'px';

        // Highlight the pill's current type
        const cur = this._ctxMenuIdx !== null ? this._route[this._ctxMenuIdx].type : null;
        this._typeSubMenu.querySelectorAll('.rpp-type-item').forEach(el =>
            el.classList.toggle('rpp-type-item-active', el.dataset.type === cur)
        );
    }

    _openMenu(e, idx) {
        this._ctxMenuIdx = idx;
        const item = this._route[idx];
        this._ctxMenu.querySelector('#rppMenuTitle').textContent =
            item.id + ' · ' + item.type.toUpperCase();

        // "Avoid & Re-plan" is only meaningful for intermediate fix/airway pills
        // and requires the planner to be ready. Hide it for DEP, DEST, and fuel stops.
        const canAvoid = this._planner &&
            (item.type === 'fix' || item.type === 'awy' || item.type === 'direct');
        this._ctxMenu.querySelector('#rppMAvoid').style.display    = canAvoid ? '' : 'none';
        this._ctxMenu.querySelector('#rppMAvoidSep').style.display = canAvoid ? '' : 'none';

        const canSetAlt = item.type === 'fix';
        this._ctxMenu.querySelector('#rppMAlt').style.display = canSetAlt ? '' : 'none';

        // Show first (off-screen) so getBoundingClientRect returns real dimensions.
        this._ctxMenu.style.left = '-9999px';
        this._ctxMenu.style.top  = '-9999px';
        this._ctxMenu.classList.add('open');
        const rect = this._ctxMenu.getBoundingClientRect();
        const mw = rect.width  || 180;
        const mh = rect.height || 280;
        const tx = e.clientX || e.pageX || 0;
        const ty = e.clientY || e.pageY || 0;
        // Clamp x so menu stays on screen
        const x = Math.min(Math.max(4, tx), window.innerWidth  - mw - 4);
        // Flip above touch point if not enough room below
        const y = (ty + 8 + mh > window.innerHeight)
            ? Math.max(4, ty - mh - 4)
            : ty + 8;
        this._ctxMenu.style.left = x + 'px';
        this._ctxMenu.style.top  = y + 'px';
    }

    _closeMenu() {
        this._ctxMenu.classList.remove('open');
        this._typeSubMenu.classList.remove('open');
        this._ctxMenuIdx = null;
    }

    // ── Render ────────────────────────────────────────────────────────────────

    _render() {
        this._renderAvoidStrip();
        this._renderPills();
        this._fetchRouteMea();
        this._renderRouteStr();
    }

    _renderAvoidStrip() {
        if (!this._avoidStripEl) return;
        this._avoidStripEl.innerHTML = '';
        if (!this._avoidList.length) {
            this._avoidStripEl.style.display = 'none';
            return;
        }
        this._avoidStripEl.style.display = '';
        const label = document.createElement('span');
        label.className = 'rpp-avoid-label';
        label.textContent = 'Avoiding:';
        this._avoidStripEl.appendChild(label);
        for (const id of this._avoidList) {
            const chip = document.createElement('span');
            chip.className = 'rpp-avoid-chip';
            chip.textContent = id + ' ×';
            chip.addEventListener('click', () => {
                this._avoidList = this._avoidList.filter(x => x !== id);
                this._saveOpts();
                this._render();
            });
            this._avoidStripEl.appendChild(chip);
        }
        const clearAll = document.createElement('span');
        clearAll.className = 'rpp-avoid-clearall';
        clearAll.textContent = 'Clear all';
        clearAll.addEventListener('click', () => { this._avoidList = []; this._saveOpts(); this._render(); });
        this._avoidStripEl.appendChild(clearAll);
    }

    _renderWindWarnings() {
        if (!this._warnStripEl) return;
        if (!this._windWarnings.length) { this._warnStripEl.style.display = 'none'; return; }
        this._warnStripEl.style.display = '';
        this._warnStripEl.innerHTML = this._windWarnings.map((w, i) =>
            `<span class="rpp-warn-chip">${w}<button class="rpp-warn-x" data-i="${i}">×</button></span>`
        ).join('');
        this._warnStripEl.querySelectorAll('.rpp-warn-x').forEach(btn => {
            btn.addEventListener('click', () => {
                this._windWarnings.splice(parseInt(btn.dataset.i), 1);
                this._renderWindWarnings();
            });
        });
    }

    _renderRouteStr() {
        if (this._routeStrEl)
            this._routeStrEl.textContent = this._buildField15String(this._route);
    }

    _updateStats(result) {
        if (!this._statsEl) return;
        const legs = result?.legs || [];
        const summary = result?.summary;
        const wps = result?.waypoints;
        if (!wps?.length) { this._statsEl.style.display = 'none'; return; }

        const destIdx = this._destWaypointIndex(wps);
        const dep  = wps[0];
        const dest = wps[destIdx];
        // recomputeLegs' summary already stops at the destination. The legs up to it
        // (leg i is wps[i]→wps[i+1]) give the ETA, wind, and totals when there is no summary.
        const statLegs = legs.length === wps.length - 1 ? legs.slice(0, destIdx) : legs;
        const sumLegs = (key) => statLegs.reduce((s, l) => s + (l[key] || 0), 0);
        const routeNm = summary?.totalDistNm ?? sumLegs('distNm');
        if (routeNm == null || dep?.lat == null || dest?.lat == null) { this._statsEl.style.display = 'none'; return; }

        const directNm  = NasrDB.haversineNm(dep.lat, dep.lon, dest.lat, dest.lon);
        const deltaNm   = routeNm - directNm;
        const deltaPct  = directNm > 0 ? (deltaNm / directNm * 100) : 0;

        // Wind summary: average (GS - TAS) across legs that have wind data
        const windLegs = statLegs.filter(l => l.windDir !== undefined && l.gsKt && l.tasKt);
        let windLabel = '';
        if (windLegs.length) {
            const avgComp = windLegs.reduce((s, l) => s + (l.gsKt - l.tasKt), 0) / windLegs.length;
            const tag = avgComp >= 0 ? `TW ${Math.round(avgComp)}kt` : `HW ${Math.round(-avgComp)}kt`;
            windLabel = `<span class="rpp-stat-wind">${tag}</span>`;
        } else if (this._fetchingWinds) {
            windLabel = `<span class="rpp-stat-wind rpp-stat-fetching">Fetching winds…</span>`;
        }

        // Altitude label (first leg's altFt, or selector value)
        const altFt = legs[0]?.altFt ?? this._cruiseAltFt;
        const altLabel = altFt != null ? `<span class="rpp-stat-alt">${altFt.toLocaleString()} ft</span>` : '';

        // ETE
        const eteHrs = summary?.totalEteHrs;
        const eteLabel = eteHrs != null
            ? RoutePlannerPanel.fmtHrs(eteHrs, 'hm')
            : '';

        // ETA — local time at the destination
        const lastEta = statLegs.length ? statLegs[statLegs.length - 1]?.eta : undefined;
        const etaLabel = lastEta
            ? new Date(lastEta).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            : '';

        // Fuel
        const fuelGal = summary?.totalFuelGal;
        const fuelLabel = fuelGal != null
            ? `<span class="rpp-stat-fuel">${fuelGal.toFixed(1)} gal</span>` : '';

        const sign = n => n >= 0 ? '+' : '';
        this._statsEl.innerHTML =
            `${altLabel}${windLabel}` +
            `<span class="rpp-stat-sep">·</span>` +
            `<span class="rpp-stat-item"><span class="rpp-stat-label">Route</span>${Math.round(routeNm)} nm</span>` +
            `<span class="rpp-stat-sep">·</span>` +
            `<span class="rpp-stat-item rpp-stat-delta">${sign(deltaNm)}${Math.round(deltaNm)} nm (${sign(deltaPct)}${deltaPct.toFixed(0)}%)</span>` +
            (eteLabel ? `<span class="rpp-stat-sep">·</span><span class="rpp-stat-item">${eteLabel}${etaLabel ? ` · ETA ${etaLabel}` : ''}</span>` : '') +
            (fuelLabel ? `<span class="rpp-stat-sep">·</span>${fuelLabel}` : '');
        this._statsEl.style.display = '';
    }

    /** Re-renders all pills in place without triggering a new MEA fetch.
     *  Used when cruise altitude changes — mea_ft values are already populated. */
    _reRenderPillsInPlace() {
        if (!this._pillsEl) return;
        this._pillsEl.innerHTML = '';
        const view = this._compactView
            ? this._collapseSameAirway(this._route)
            : this._route.map((item, i) => ({ item, originalIdx: i }));
        view.forEach(({ item, originalIdx }) => {
            this._pillsEl.appendChild(this._buildPill(item, originalIdx));
        });
    }

    _renderPills() {
        if (!this._pillsEl) return;
        this._renderEpoch++;
        this._pillsEl.innerHTML = '';

        const view = this._compactView
            ? this._collapseSameAirway(this._route)
            : this._route.map((item, i) => ({ item, originalIdx: i }));
        view.forEach(({ item, originalIdx }) => {
            const pill = this._buildPill(item, originalIdx);
            this._pillsEl.appendChild(pill);
        });
    }

    /**
     * Compact view: FAA-style route summary. Keeps DEP, DEST, fuel stops,
     * airway pills, and transition fixes (entry to and exit from each airway).
     * Drops fixes that are interior to a single airway run.
     *
     * Algorithm: walk the route. For each fix, push it, then if it's followed
     * by an airway, push the airway and skip ahead through consecutive same-
     * airway segments until we reach a fix that's not followed by the same
     * airway — that's the exit fix, which the next iteration pushes.
     *
     * Output preserves a reference back to the original index in this._route
     * so drag/edit operations target the underlying full route.
     */
    _collapseSameAirway(route) {
        const wrap = (i) => ({ item: route[i], originalIdx: i });
        const out = [];
        const len = route.length;

        // Rule: a fix pill is INTERIOR (hidden in compact view) iff its
        // airway tag matches the airway tag of the next fix pill in the
        // route. Airway/direct pills are always shown. DEP and DEST are
        // always shown. This works for both the legacy "alternating
        // [fix awy fix awy fix]" pattern produced by Plan and the
        // "[fix awy fix fix fix awy fix ...]" pattern produced by paste.
        const isAwy = (i) => i >= 0 && i < len &&
            (route[i].type === 'awy' || route[i].type === 'direct');

        // Pre-compute the next-fix index from each position, skipping any
        // intermediate airway pills.
        /** @type {number[]} */
        const nextFix = new Array(len + 1).fill(-1);
        for (let i = len - 1; i >= 0; i--) {
            nextFix[i] = isAwy(i) ? nextFix[i + 1] : i;
        }

        for (let i = 0; i < len; i++) {
            const item = route[i];
            if (isAwy(i)) {
                out.push(wrap(i));
                continue;
            }
            // Fix-like. Always show DEP / DEST / fuel and any fix without an
            // airway tag (transition fixes between airways).
            const myAw = item.airway || null;
            const nfIdx = nextFix[i + 1];
            const nextAw = (nfIdx >= 0) ? (route[nfIdx].airway || null) : null;
            // A fix with a pilot-entered altitude restriction must always be
            // visible — hiding it would silently discard a user-set constraint.
            const isInterior = myAw && nextAw === myAw && item.type === 'fix' && !item.altFt;
            if (!isInterior) out.push(wrap(i));
        }
        return out;
    }

    _onCompactToggle() {
        this._compactView = !this._compactView;
        this._saveOpts();
        if (this._compactBtn) {
            this._compactBtn.classList.toggle('rpp-tbtn-active', this._compactView);
        }
        this._renderPills();
        this._fetchRouteMea();
    }

    _pillClass(type) {
        return {
            fix: 'rpp-pill-fix', awy: 'rpp-pill-awy', direct: 'rpp-pill-direct',
            dep: 'rpp-pill-dep', dest: 'rpp-pill-dest',
            airport: 'rpp-pill-apt', fuel: 'rpp-pill-fuel',
        }[type] || 'rpp-pill-fix';
    }

    _typeLabel(type) {
        return { fix: 'FIX', awy: 'AWY', direct: 'GPS', dep: 'DEP', dest: 'DEST', airport: 'APT', fuel: '⛽' }[type] || '';
    }

    _buildPill(item, i) {
        const pill = document.createElement('div');
        pill.className = 'rpp-pill ' + this._pillClass(item.type);
        pill.dataset.idx = i;

        const handle = document.createElement('span');
        handle.className = 'rpp-pill-handle';
        handle.textContent = '⠿';

        const label = document.createTextNode(item.id);

        const badge = document.createElement('span');
        badge.className = 'rpp-type-badge';
        badge.textContent = this._typeLabel(item.type);

        const del = document.createElement('span');
        del.className = 'rpp-pill-del';
        del.title = 'Remove';
        del.textContent = '✕';
        del.addEventListener('click', e => {
            e.stopPropagation();
            this._route.splice(i, 1);
            this._render();
        });

        pill.appendChild(handle);
        pill.appendChild(label);
        pill.appendChild(badge);
        if (item.altFt) {
            const altBadge = document.createElement('span');
            altBadge.className = 'rpp-alt-badge';
            altBadge.textContent = String(Math.round(item.altFt / 100) * 100);
            pill.appendChild(altBadge);
        }
        if (item.type === 'awy' && item.mea_ft != null && this._cruiseAltFt != null) {
            const meaOk = this._cruiseAltFt >= item.mea_ft;
            const meaSpan = document.createElement('span');
            meaSpan.className = `rpp-pill-mea${meaOk ? '' : ' rpp-pill-mea-warn'}`;
            meaSpan.textContent = `MEA ${item.mea_ft.toLocaleString()} ${meaOk ? '✓' : '▲'}`;
            pill.appendChild(meaSpan);
            if (!meaOk) pill.classList.add('rpp-pill-mea-warn');
        }
        pill.appendChild(del);

        // Context menu on right-click and long-press
        pill.addEventListener('contextmenu', e => { e.preventDefault(); this._openMenu(e, i); });
        this._wireLongPress(pill, i);

        // Touch drag on handle
        this._wireDragHandle(handle, i);

        return pill;
    }

    _wireLongPress(pill, idx) {
        let timer = null;
        let longPressed = false;
        const epoch = this._renderEpoch;
        pill.addEventListener('touchstart', e => {
            longPressed = false;
            timer = setTimeout(() => {
                if (this._renderEpoch !== epoch) return;
                longPressed = true;
                this._openMenu(e.touches[0], idx);
            }, 400);
        }, { passive: true });
        pill.addEventListener('touchend', e => {
            clearTimeout(timer);
            if (e.target.closest('.rpp-pill-del')) return;
            if (!longPressed && this._renderEpoch === epoch) {
                this._focusMapOnPill(idx);
            }
        }, { passive: true });
        pill.addEventListener('touchmove', () => { clearTimeout(timer); }, { passive: true });
        // No click listener — on Android the synthetic click fires ~300ms after
        // touchend. If _render() has rebuilt the pill by then (e.g. after delete)
        // the stale handler would re-center the map on an already-removed waypoint.
        // The touchend path above handles focus correctly.
    }

    _focusMapOnPill(idx) {
        const pill = this._route[idx];
        if (!pill || pill.type === 'awy' || pill.type === 'direct') return;
        const id = pill.id;
        const coord = this._coords[id] || this._coords[id.toUpperCase?.()];
        if (!coord) return;
        const map = (typeof app !== 'undefined') ? app?.cockpitMap?.map : null;
        if (map) map.setView([coord.lat, coord.lon], 11);
    }

    // ── Touch drag handle (2D nearest-center slot detection) ──────────────────

    _wireDragHandle(handleEl, idx) {
        let ghost = null;
        let dropTarget = null;  // {idx, before}

        const allPills = () => Array.from(this._pillsEl.querySelectorAll('.rpp-pill'));

        handleEl.addEventListener('touchstart', (e) => {
            e.preventDefault();
            const t = e.touches[0];
            this._dragIdx = idx;

            const pill = handleEl.closest('.rpp-pill');
            pill.classList.add('dragging');

            ghost = pill.cloneNode(true);
            const r = pill.getBoundingClientRect();
            ghost.style.cssText = [
                'position:fixed', 'opacity:0.75', 'pointer-events:none', 'z-index:9999',
                `left:${r.left}px`, `top:${r.top}px`, `width:${r.width}px`,
                'box-shadow:0 4px 14px rgba(0,0,0,.22)', 'transition:none',
            ].join(';');
            document.body.appendChild(ghost);
        }, { passive: false });

        handleEl.addEventListener('touchmove', (e) => {
            if (this._dragIdx === null) return;
            e.preventDefault();
            const t = e.touches[0];

            ghost.style.left = (t.clientX - ghost.offsetWidth / 2) + 'px';
            ghost.style.top  = (t.clientY - 16) + 'px';

            let nearestEl = null, nearestDist = Infinity, nearestIdx = -1, nearestBefore = true;
            allPills().forEach((p, i) => {
                if (i === this._dragIdx) return;
                const r  = p.getBoundingClientRect();
                const cx = r.left + r.width  / 2;
                const cy = r.top  + r.height / 2;
                const dist = Math.hypot(t.clientX - cx, t.clientY - cy);
                if (dist < nearestDist) {
                    nearestDist   = dist;
                    nearestEl     = p;
                    nearestIdx    = i;
                    nearestBefore = t.clientX < cx;
                }
            });

            allPills().forEach(p => p.classList.remove('drag-over-left', 'drag-over-right'));

            if (nearestEl) {
                nearestEl.classList.add(nearestBefore ? 'drag-over-left' : 'drag-over-right');
                dropTarget = { idx: nearestIdx, before: nearestBefore };
            } else {
                dropTarget = null;
            }
        }, { passive: false });

        handleEl.addEventListener('touchend', () => {
            if (this._dragIdx === null) return;

            ghost?.remove();
            ghost = null;
            allPills().forEach(p =>
                p.classList.remove('dragging', 'drag-over-left', 'drag-over-right'));

            if (dropTarget !== null) {
                const from = this._dragIdx;
                const item = this._route.splice(from, 1)[0];
                let insertAt = dropTarget.before ? dropTarget.idx : dropTarget.idx + 1;
                if (from < insertAt) insertAt--;
                this._route.splice(Math.max(0, Math.min(insertAt, this._route.length)), 0, item);
            }

            this._dragIdx = null;
            dropTarget    = null;
            this._render();
        }, { passive: true });

        handleEl.addEventListener('touchcancel', () => {
            ghost?.remove();
            ghost = null;
            allPills().forEach(p =>
                p.classList.remove('dragging', 'drag-over-left', 'drag-over-right'));
            this._dragIdx = null;
            dropTarget    = null;
        }, { passive: true });
    }

    // ── Add input handler ─────────────────────────────────────────────────────

    async _onAddTap() {
        this._commitFieldEdits();      // a DEST typed just before tapping Add
        const v = this._addInput.value.trim().toUpperCase();
        if (!v) return;

        let type = this._addSel.value;
        // Auto-detect: override select if input looks like a known type
        if (v === 'DIRECT') type = 'direct';
        else if (/^[VT]\d/.test(v)) type = 'awy';

        // Validate the identifier exists in the navigation database before
        // adding it — unknown fixes would silently vanish during Apply.
        if (type !== 'direct' && !this._nasrDb) {
            this._toast('Navigation database still loading — try again in a moment', 3500);
            return;
        }
        if (type !== 'direct' && this._nasrDb) {
            if (type === 'awy') {
                const awy = await this._nasrDb.getAirway(v).catch(() => null);
                if (!awy) {
                    this._toast(`Airway "${v}" not found in navigation database`, 4000);
                    return;
                }
            } else if (type === 'airport' || type === 'fuel') {
                // Airport and fuel-stop pills must resolve to an actual airport.
                let coord = this._coords[v];
                if (!coord) {
                    const rec = await this._nasrDb.getAirport(v).catch(() => null);
                    if (Number.isFinite(rec?.lat) && Number.isFinite(rec?.lon)) {
                        coord = { lat: rec.lat, lon: rec.lon };
                        this._coords[v] = coord;
                    }
                }
                if (!coord) {
                    this._toast(`"${v}" not found as an airport — check identifier`, 4000);
                    return;
                }
            } else {
                // Check coords cache first, then IDB airport → navaid → fix
                let coord = this._coords[v];
                if (!coord) {
                    let rec = await this._nasrDb.getAirport(v).catch(() => null);
                    if (!rec) rec = await this._nasrDb.getNavaid(v).catch(() => null);
                    if (!rec) rec = await this._nasrDb.getFix(v).catch(() => null);
                    if (Number.isFinite(rec?.lat) && Number.isFinite(rec?.lon)) {
                        coord = { lat: rec.lat, lon: rec.lon };
                        this._coords[v] = coord;
                    }
                }
                if (!coord) {
                    this._toast(`"${v}" not found in navigation database`, 4000);
                    return;
                }
            }
        }

        // Determine insertion index
        let at;
        if (this._insertIndex !== null) {
            at = this._insertIndex;
            this._insertIndex = null;
        } else {
            // Default: insert before the destination pill (missed-approach fixes may follow it)
            const destIdx = this._destPillIndex();
            at = destIdx >= 0 ? destIdx : Math.max(0, this._route.length - 1);
        }

        this._route.splice(at, 0, { id: v, type });
        this._addInput.value = '';
        this._render();
    }

    // ── Toolbar handlers ──────────────────────────────────────────────────────

    async _onClearTap() {
        const hasInterior = this._route.some(r => r.type === 'fix' || r.type === 'airport' || r.type === 'awy' || r.type === 'direct' || r.type === 'fuel');
        if (hasInterior) {
            const ok = await this._confirm('Clear the route? This cannot be undone.');
            if (!ok) return;
        }
        const dep  = this._depInput?.value.trim().toUpperCase()  || '';
        const dest = this._destInput?.value.trim().toUpperCase() || '';
        this._route = [];
        if (dep)  this._route.push({ id: dep,  type: 'dep'  });
        if (dest) this._route.push({ id: dest, type: 'dest' });
        this._insertIndex = null;
        this._render();
    }

    _onCopyTap() {
        const str = this._buildField15String(this._route);
        if (!str) { this._toast('No route to copy'); return; }
        if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(str)
                .then(() => this._toast('Route copied'))
                .catch(() => this._execCommandCopy(str));
        } else {
            this._execCommandCopy(str);
        }
    }

    _execCommandCopy(str) {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ta.setSelectionRange(0, str.length);
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (_) {}
        document.body.removeChild(ta);
        this._toast(ok ? 'Route copied' : 'Copy failed — select manually from route string');
    }

    // ── Plan button ───────────────────────────────────────────────────────────

    async _onPlanRouteTap() {
        const dep  = this._depInput?.value.trim().toUpperCase();
        const dest = this._destInput?.value.trim().toUpperCase();
        if (!dep || !dest) {
            this._toast('Enter departure and destination');
            return;
        }

        this._checkPlannerVersion();

        // Wait for planner if still initializing — don't fail silently
        if (!this._planner) {
            this._toast('Loading airway data…', 3000);
            const ready = await this._waitForPlanner(20000);
            if (!ready) {
                const counts = await this._diagnoseIdb();
                const reason = this._plannerInitError ? ` — init error: ${this._plannerInitError}` : '';
                this._toast(`Airway data not loaded${reason}\n${counts}`, 12000);
                console.error('[RoutePlannerPanel] planner never became ready', counts);
                return;
            }
        }

        // Sanity check — NASR airways present in IDB. The new planning lib's
        // RoutePlanner builds its airway graph lazily on the first plan() call,
        // so we probe the source-of-truth IDB store rather than the planner's
        // internal cache.
        const airwayCount = await this._nasrDb?.listAirways?.().then(a => a.length).catch(() => 0) ?? 0;
        if (airwayCount === 0) {
            const counts = await this._diagnoseIdb();
            this._toast(`Airway data not loaded — NASR import incomplete\n${counts}`, 12000);
            console.error('[RoutePlannerPanel] no airways in IDB;', counts);
            return;
        }

        // Terminal area pre-step — only when opt-in enabled and analyzer ready
        let viaPins = null;
        if (this._terminalRouting === 't-routes' && this._terminalAnalyzer) {
            let analysis = { hasTerminalAreas: false };
            try {
                analysis = await this._terminalAnalyzer.analyzeRoute(dep, dest);
            } catch (err) {
                console.warn('[RoutePlannerPanel] terminal analysis failed, falling back to plan():', err);
            }
            if (analysis.hasTerminalAreas) {
                const sel = await this._showTerminalWizard(analysis.terminalAreas);
                if (sel !== null) {
                    viaPins = await this._terminalAnalyzer.resolveViaPins(dep, dest, sel);
                }
            }
        }

        this._toast('Planning route…', 0);
        try {
            const result = viaPins
                ? await this._planner.planVia(viaPins, {
                    cruiseAltFt:   this._altitude,
                    reserveGal:    this._reserveGal,
                    maxLegHrs:     this._maxLegHrs,
                    selfServeOnly: this._selfServeOnly,
                    avoidance:     this._avoidList.slice(),
                    routingMode:   this._routingMode,
                    winds:         this._lastWinds ?? undefined,
                })
                : await this._planner.plan({
                    departure:     dep,
                    destination:   dest,
                    cruiseAltFt:   this._altitude,
                    reserveGal:    this._reserveGal,
                    maxLegHrs:     this._maxLegHrs,
                    selfServeOnly: this._selfServeOnly,
                    avoidance:     this._avoidList.slice(),
                    routingMode:   this._routingMode,
                    winds:         this._lastWinds ?? undefined,
                });

            // Cache all fix coordinates returned by the planner
            if (result.waypoints) {
                for (const wp of result.waypoints) {
                    if (wp.fix && Number.isFinite(wp.lat) && Number.isFinite(wp.lon))
                        this._coords[wp.fix] = { lat: wp.lat, lon: wp.lon };
                }
            }

            // If the user has manually-added interior waypoints, confirm before
            // replacing them — Plan Route would otherwise silently discard their edits.
            const hasManual = this._route.some(
                p => p.type === 'fix' || p.type === 'airport' || p.type === 'awy' || p.type === 'direct' || p.type === 'fuel'
            );
            if (hasManual) {
                const ok = await this._confirm('Replace your current route with the newly planned route?');
                if (!ok) return;
            }

            this._route = this._resultToPills(dep, dest, result);
            this._depInput.value  = dep;
            this._destInput.value = dest;
            this._lastPlan = result;
            this._syncSaveBtnState();
            this._lastMos = null;  // reset so _fetchMos re-fetches for new route's stations
            this._updateStats(result);
            this._render();
            this._toast(`Route planned · ${result.waypoints?.length || 0} waypoints`, 2500);

            // If fuel stops are needed, show picker before applying winds
            if (result.fuelStopCandidates?.length > 0) {
                await this._processFuelStopCandidates(result);
            } else {
                this._windsPromise = this._applyWindsToLastPlan();
            }
        } catch (err) {
            console.error('[RoutePlannerPanel] plan() failed:', err);
            this._toast('Could not plan route: ' + (err.message || err), 5000);
        }
    }

    // ── Fuel stop picker ─────────────────────────────────────────────────────

    async _processFuelStopCandidates(result) {
        const candidates = result.fuelStopCandidates || [];
        let currentWaypoints = (result.waypoints || []).slice();
        const fuelStops = [];

        for (const candidate of candidates) {
            const chosen = await this._showFuelStopPicker(candidate);
            if (!chosen) continue;

            // Insert fuel pill after the anchor fix in _route
            const pillIdx = this._route.findIndex(p => p.id === candidate.afterFixId);
            if (pillIdx >= 0) {
                this._route.splice(pillIdx + 1, 0, { id: chosen.icao, type: 'fuel' });
            }
            this._coords[chosen.icao] = { lat: chosen.lat, lon: chosen.lon };

            // Insert waypoint after anchor fix
            const wpIdx = currentWaypoints.findIndex(wp => wp.id === candidate.afterFixId);
            if (wpIdx >= 0) {
                currentWaypoints.splice(wpIdx + 1, 0,
                    { id: chosen.icao, lat: chosen.lat, lon: chosen.lon, fuelStop: true });
            }
            fuelStops.push({ icao: chosen.icao, lat: chosen.lat, lon: chosen.lon, name: chosen.name });
        }

        if (fuelStops.length > 0) {
            this._lastPlan = { ...result, waypoints: currentWaypoints, fuelStops };
            this._syncSaveBtnState();
            this._lastMos = null;  // reset so _fetchMos re-fetches for new route's stations
        }
        this._render();
        this._windsPromise = this._applyWindsToLastPlan();
    }

    _showFuelStopPicker(candidate) {
        // Identifiers and names as text: a bubble's id can come from a plan
        // downloaded by plan sync (review, 2026-10-16).
        const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        return new Promise(resolve => {
            const cumHm = RoutePlannerPanel.fmtHrs(candidate.cumHrsAtStop, 'colon');
            const overlay = document.createElement('div');
            overlay.style.cssText =
                'position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:9999;' +
                'display:flex;align-items:center;justify-content:center';

            // Light, high-contrast scheme — this modal is read in direct sunlight
            // on the panel-mounted tablet, where the old dark scheme washed out.
            // Colours come from the design tokens in web/style.css; only the
            // backdrop scrim behind the panel stays dark.
            overlay.innerHTML = `
              <div style="background:var(--bg-primary,#ffffff);border-radius:10px;max-width:420px;width:92%;
                           max-height:80vh;overflow:hidden;display:flex;flex-direction:column;
                           box-shadow:0 8px 32px rgba(0,0,0,.45)">
                <div style="padding:16px;border-bottom:1px solid var(--border,#e0e0e0);
                             display:flex;justify-content:space-between;align-items:flex-start">
                  <div>
                    <div style="font-size:17px;font-weight:800;color:var(--text-primary,#1a1a2e)">⛽ Fuel Stop Required</div>
                    <div style="font-size:13px;font-weight:700;color:var(--text-secondary,#444444);margin-top:4px">
                      Near ${esc(candidate.afterFixId)} · ${cumHm} flight time
                    </div>
                  </div>
                  <button class="rpp-fs-skip" style="background:var(--bg-surface,#f5f5f5);
                    border:1px solid var(--border-strong,#b0b0b0);border-radius:6px;
                    min-height:var(--touch-min,56px);padding:0 16px;flex-shrink:0;margin-left:12px;
                    color:var(--text-secondary,#444444);font-size:15px;font-weight:700;cursor:pointer">Skip</button>
                </div>
                <div class="rpp-fs-list" style="overflow-y:auto;padding:4px 0"></div>
                <div style="padding:12px 16px;border-top:1px solid var(--border,#e0e0e0);flex-shrink:0">
                  <div style="font-size:13px;font-weight:800;color:var(--text-secondary,#444444);margin-bottom:8px">
                    Or enter your own fuel stop
                  </div>
                  <div style="display:flex;gap:8px;align-items:stretch">
                    <input class="rpp-fs-manual-input" type="text" placeholder="Identifier"
                      autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false"
                      style="flex:1;min-width:0;min-height:var(--touch-min,56px);
                             background:var(--bg-surface,#f5f5f5);border:2px solid var(--border-strong,#b0b0b0);
                             border-radius:6px;color:var(--text-primary,#1a1a2e);
                             font-size:17px;font-weight:800;padding:0 12px">
                    <button class="rpp-fs-manual-btn"
                      style="min-height:var(--touch-min,56px);min-width:92px;flex-shrink:0;
                             background:var(--bg-surface,#f5f5f5);border:2px solid var(--accent,#0066cc);
                             border-radius:6px;color:var(--text-primary,#1a1a2e);
                             font-size:16px;font-weight:800;cursor:pointer">USE</button>
                  </div>
                </div>
              </div>`;

            const list = overlay.querySelector('.rpp-fs-list');
            for (const apt of candidate.options) {
                const row = document.createElement('div');
                row.style.cssText =
                    'padding:13px 16px;border-bottom:1px solid var(--border-light,#f0f0f0);cursor:pointer;' +
                    'min-height:var(--touch-min,56px);box-sizing:border-box;' +
                    'display:flex;justify-content:space-between;align-items:center';
                row.innerHTML = `
                  <div>
                    <div style="font-size:17px;font-weight:800;color:var(--text-primary,#1a1a2e)">${esc(apt.icao)}</div>
                    <div style="font-size:13px;font-weight:700;color:var(--text-secondary,#444444);margin-top:2px">
                      ${esc(apt.name)}${apt.hasSelfServeFuel ? ' · <span style="color:var(--accent,#0066cc);font-weight:800">Self-serve</span>' : ''}
                    </div>
                  </div>
                  <div style="font-size:15px;font-weight:700;color:var(--text-secondary,#444444);white-space:nowrap;margin-left:12px">
                    ${Number.isFinite(apt.distNm) ? apt.distNm + ' nm' : ''}
                  </div>`;
                row.addEventListener('touchstart', () => { row.style.background = 'var(--bg-surface,#f5f5f5)'; }, { passive: true });
                row.addEventListener('touchend',   () => { row.style.background = ''; }, { passive: true });
                wireTap(row, () => { overlay.remove(); resolve(apt); });
                list.appendChild(row);
            }

            // Skip is a decision (the preview remembers it); a tap on the dim
            // background only closes the panel (review, 2026-10-16).
            this._fuelPickSkipped = false;
            wireTap(overlay.querySelector('.rpp-fs-skip'), () => { this._fuelPickSkipped = true; overlay.remove(); resolve(null); });

            // Manual entry — the suggestion list can miss the field the pilot
            // actually wants (better price, self-serve after hours, a field he
            // knows). Resolve the typed identifier exactly the way _onAddTap
            // does, so a manual stop can never resolve without coordinates —
            // a coordinate-less stop would silently vanish during Apply.
            const manualInput = overlay.querySelector('.rpp-fs-manual-input');
            const manualBtn   = overlay.querySelector('.rpp-fs-manual-btn');
            let manualBusy = false;
            const useManual = async () => {
                if (manualBusy) return;
                const v = (manualInput?.value || '').trim().toUpperCase();
                if (!v) { manualInput?.focus(); return; }
                if (!this._nasrDb) {
                    this._toast('Navigation database still loading — try again in a moment', 3500);
                    return;
                }
                manualBusy = true;
                try {
                    // Always an airport record: the position cache also holds VORs
                    // and fixes (the preview caches every bubble), and ALD -- a VOR --
                    // was accepted as a fuel stop (review, 2026-10-16).
                    let coord = null;
                    const rec = await this._nasrDb.getAirport(v).catch(() => null);
                    if (Number.isFinite(rec?.lat) && Number.isFinite(rec?.lon)) {
                        coord = { lat: rec.lat, lon: rec.lon };
                        this._coords[v] = coord;
                    }
                    if (!coord) {
                        // Keep the modal open so the identifier can be corrected.
                        this._toast(`"${v}" not found as an airport — check identifier`, 4000);
                        return;
                    }
                    const apt = {
                        icao: v,
                        name: rec?.name || v,
                        lat:  coord.lat,
                        lon:  coord.lon,
                        hasSelfServeFuel: !!rec?.hasSelfServeFuel,
                    };
                    // distNm is measured from the anchor fix when its coordinates
                    // are already cached; omitted rather than invented when not.
                    const anchor = this._coords[candidate.afterFixId];
                    if (Number.isFinite(anchor?.lat) && Number.isFinite(anchor?.lon)
                        && typeof NasrDB !== 'undefined'
                        && typeof NasrDB.haversineNm === 'function') {
                        apt.distNm = Math.round(
                            NasrDB.haversineNm(anchor.lat, anchor.lon, coord.lat, coord.lon) * 10
                        ) / 10;
                    }
                    overlay.remove();
                    resolve(apt);
                } finally {
                    manualBusy = false;
                }
            };
            wireTap(manualBtn, () => { useManual(); });
            manualInput?.addEventListener('keydown', e => {
                if (e.key === 'Enter') { e.preventDefault(); useManual(); }
            });

            // Backdrop: tap on the dim background (not on any child) dismisses.
            // Must track touchstart ourselves because e.target is the original touch target
            // even when the event bubbles up to overlay.
            let _bgTapStart = null;
            overlay.addEventListener('touchstart', e => {
                _bgTapStart = (e.target === overlay && e.touches.length === 1)
                    ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
            }, { passive: true });
            overlay.addEventListener('touchend', e => {
                if (!_bgTapStart || e.target !== overlay) { _bgTapStart = null; return; }
                const ts = _bgTapStart; _bgTapStart = null;
                const dx = e.changedTouches[0].clientX - ts.x;
                const dy = e.changedTouches[0].clientY - ts.y;
                if (dx * dx + dy * dy > 400 || Date.now() - ts.t > 500) return;
                overlay.remove(); resolve(null);
            }, { passive: true });
            overlay.addEventListener('click', e => {
                if (e.target === overlay) { overlay.remove(); resolve(null); }
            });

            document.body.appendChild(overlay);
        });
    }

    async _applyWindsToLastPlan() {
        if (!this._lastPlan || !this._planner) return;
        const opts = {
            departureTime: this._departureTime ?? new Date(),
            pctPower:      this._pctPower,
            cruiseAltFt:   this._cruiseAltFt ?? undefined,
        };
        this._fetchingWinds = true;
        // A plan built from waypoints alone has no legs yet — paint calm-air figures
        // while the winds load (offline this can take a while) rather than 0 nm.
        if (this._statsEl) {
            this._updateStats(this._lastPlan.summary
                ? this._lastPlan
                : this._planner.recomputeLegs(this._lastPlan, this._profileForPower(this._pctPower), opts));
        }
        try {
            const fetchWindsFn = (typeof FlyTabPlanning !== 'undefined' && FlyTabPlanning.fetchWinds)
                ? FlyTabPlanning.fetchWinds
                : null;
            if (fetchWindsFn) {
                opts.winds = await fetchWindsFn(opts.departureTime).catch(() => null);
            }
        } catch (_) {}
        this._fetchingWinds = false;
        this._lastWinds = opts.winds ?? null;
        this._lastWindsAt = this._lastWinds ? Date.now() : null;   // GlideInputs judges the winds' age by this
        // Build plan copy with per-fix altitude overrides from _route pills so
        // we never mutate the cached _lastPlan object (fragile shared reference).
        const routeAltMap = new Map(
            this._route.filter(p => p.altFt != null).map(p => [p.id, p.altFt])
        );
        const plan = routeAltMap.size > 0 && this._lastPlan.waypoints
            ? {
                ...this._lastPlan,
                waypoints: this._lastPlan.waypoints.map(wp => {
                    const override = routeAltMap.get(wp.id || wp.fix);
                    return override != null ? { ...wp, altFt: override } : wp;
                }),
              }
            : this._lastPlan;
        this._currentPlan = this._planner.recomputeLegs(plan, this._profileForPower(this._pctPower), opts);
        if (this._statsEl) this._updateStats(this._currentPlan);
        this._windWarnings = [];
        if (!opts.winds) {
            this._windWarnings.push('Wind data unavailable — time and fuel use calm-air estimates');
        }
        // recomputeLegs' summary gives fuel remaining at the destination, not after a missed approach.
        const fuelRem = this._currentPlan?.summary?.fuelRemGal;
        // A reopened trip has no fuelStops array, only fuelStop flags on its waypoints.
        // Endpoints don't count: a leg that ends at its fuel stop has no en-route stop.
        const hasFuelStops = (this._lastPlan?.fuelStops?.length ?? 0) > 0
            || !!this._lastPlan?.waypoints?.slice(1, -1).some(w => w.fuelStop);
        if (!hasFuelStops && fuelRem != null && this._reserveGal > 0 && fuelRem < this._reserveGal) {
            this._windWarnings.push(
                `Fuel below reserve: ${fuelRem.toFixed(1)} gal at dest, ${this._reserveGal} gal reserve required`
            );
        }
        this._renderWindWarnings();
        if (this._popupOverlay?.classList.contains('open')) this._renderOptTable();
    }

    _waitForPlanner(timeoutMs) {
        return new Promise(resolve => {
            if (this._planner) return resolve(true);
            const start = Date.now();
            const tick = () => {
                if (this._planner) return resolve(true);
                if (Date.now() - start > timeoutMs) return resolve(false);
                setTimeout(tick, 200);
            };
            tick();
        });
    }

    _resultToPills(dep, dest, result) {
        const pills = [];
        const routeLegs = result.routeLegs || result.legs || [];

        pills.push({ id: dep, type: 'dep' });
        let lastDestAirway = null;

        // Build from routeLegs: each leg has from→to and airway
        for (let i = 0; i < routeLegs.length; i++) {
            const leg = routeLegs[i];
            const airway = (leg.airway && leg.airway !== 'DIRECT') ? leg.airway : null;

            // Insert airway pill if this leg uses a named airway and we
            // haven't already inserted one for this same airway.
            if (airway && pills[pills.length - 1]?.id !== airway && pills[pills.length - 1]?.type !== 'awy') {
                // Only emit a new airway pill at airway transitions, not for
                // every leg of the same airway.
                if (airway !== lastDestAirway) {
                    pills.push({ id: airway, type: 'awy' });
                }
            }

            if (leg.to && leg.to !== dest) {
                const isFuel = (result.fuelStops || []).some(fs => fs.icao === leg.to);
                const pill = { id: leg.to, type: isFuel ? 'fuel' : 'fix' };
                if (airway) pill.airway = airway;
                pills.push(pill);
            }
            lastDestAirway = airway;
        }

        const destPill = { id: dest, type: 'dest' };
        if (lastDestAirway) destPill.airway = lastDestAirway;
        pills.push(destPill);
        return pills;
    }

    // ── Paste button ──────────────────────────────────────────────────────────

    async _onPasteTap() {
        let str = '';
        try {
            if (navigator.clipboard?.readText) {
                str = await navigator.clipboard.readText();
            }
        } catch {}

        if (!str.trim()) {
            str = await this._promptPasteModal();
            if (!str) return;
        }

        if (this._route.length > 0) {
            const ok = await this._confirm('Replace current route with pasted route?');
            if (!ok) return;
        }

        // Prefer the lib's parseRoute when the planner is ready — it walks
        // each airway record and emits every interior transition fix, so the
        // map renders the actual airway path. Fall back to the local
        // tokenizer only when the planner hasn't initialised yet.
        let pills;
        if (this._planner?.parseRoute) {
            try {
                const result = await this._planner.parseRoute(str.trim());
                pills = this._waypointsToPills(result.waypoints);
            } catch (err) {
                console.warn('[RoutePlannerPanel] paste parseRoute failed:', err?.message || err);
                this._toast('Could not parse: ' + (err?.message || err), 5000);
                return;
            }
        } else {
            pills = this._parsePasteStr(str.trim());
        }

        if (pills.length < 2) {
            this._toast('Could not parse route — need at least 2 tokens');
            return;
        }

        this._route = pills;
        this._depInput.value  = pills[0].id;
        this._destInput.value = pills[pills.length - 1].id;
        // Infer airways if the pasted string had no explicit airway tokens.
        await this._inferAirwaysIntoRoute();
        this._render();
    }

    /**
     * Build (and cache) a Map from "FIXA|FIXB" → airway ID for all adjacent
     * fix pairs on V/T/J/Q airways. Used by _inferAirwaysIntoRoute().
     * @returns {Promise<Map<string, string>>}
     */
    async _getAirwayPairCache() {
        if (this._airwayPairCache) return this._airwayPairCache;
        this._airwayPairCache = new Map();
        try {
            const airways = await this._nasrDb?.listAirways?.();
            if (!airways) return this._airwayPairCache;
            for (const a of airways) {
                if (!a.name) continue;
                const ids = (a.waypoints || []).map(w => ((w.id || w.name) || '').toUpperCase());
                for (let i = 0; i < ids.length - 1; i++) {
                    if (!ids[i] || !ids[i + 1]) continue;
                    const fwd = ids[i] + '|' + ids[i + 1];
                    const rev = ids[i + 1] + '|' + ids[i];
                    if (!this._airwayPairCache.has(fwd)) this._airwayPairCache.set(fwd, a.name);
                    if (!this._airwayPairCache.has(rev)) this._airwayPairCache.set(rev, a.name);
                }
            }
        } catch (e) {
            console.warn('[RoutePlannerPanel] airway pair cache build failed:', e);
        }
        return this._airwayPairCache;
    }

    /**
     * Infer Victor/RNAV airway labels for routes that have no explicit 'awy'
     * pills — e.g. routes pasted without airway tokens ("KLKR CIBOB CLT ...")
     * or routes loaded from saves created before the airway-pill fix.
     *
     * For each pair of consecutive fixes, looks up whether they are adjacent
     * on any published airway. If found, inserts 'awy' pills at each transition
     * and tags the fix pills with their airway. No-ops when airways are already
     * present.
     */
    async _inferAirwaysIntoRoute() {
        if (this._route.some(p => p.type === 'awy')) return;

        const cache = await this._getAirwayPairCache();
        if (!cache.size) return;

        // Tag each fix with the airway of the incoming edge (prev→curr).
        for (let i = 1; i < this._route.length; i++) {
            const prev = this._route[i - 1];
            const curr = this._route[i];
            if (curr.type === 'awy' || curr.type === 'direct') continue;
            const airway = cache.get(prev.id + '|' + curr.id);
            if (airway) curr.airway = airway;
        }

        if (!this._route.some(p => p.airway)) return;  // nothing to do

        // Rebuild route inserting 'awy' pills at each airway transition.
        const newRoute = [];
        let lastAirway = null;
        for (const pill of this._route) {
            const aw = pill.airway || null;
            if (aw && aw !== lastAirway) {
                newRoute.push({ id: aw, type: 'awy' });
            }
            lastAirway = aw;
            newRoute.push(pill);
        }
        this._route = newRoute;
    }

    /**
     * Convert parseRoute()'s waypoint output into the panel's pill array.
     * Each waypoint after the first carries an `airway` field naming the
     * airway used to reach it from the previous waypoint (null = direct).
     * Emit a single AWY pill at each airway boundary — when entering a new
     * airway from a non-airway segment OR a different airway.
     */
    _waypointsToPills(waypoints) {
        if (!waypoints?.length) return [];
        const pills = [];
        let lastAirway = null;
        for (let i = 0; i < waypoints.length; i++) {
            const w = waypoints[i];
            if (Number.isFinite(w.lat) && Number.isFinite(w.lon)) this._coords[w.id] = { lat: w.lat, lon: w.lon };

            const aw = w.airway || null;
            if (aw && aw !== lastAirway) {
                pills.push({ id: aw, type: 'awy' });
            }
            lastAirway = aw;

            const type = i === 0 ? 'dep'
                       : i === waypoints.length - 1 ? 'dest'
                       : 'fix';
            // Tag fix pills with the airway used to reach them so
            // _collapseSameAirway can identify interior fixes.
            const pill = { id: w.id, type };
            if (aw) pill.airway = aw;
            pills.push(pill);
        }
        return pills;
    }

    _parsePasteStr(str) {
        const tokens = str.split(/\s+/).filter(Boolean).map(t => t.toUpperCase());
        return tokens.map((t, i) => {
            let type;
            if (i === 0)                       type = 'dep';
            else if (i === tokens.length - 1)  type = 'dest';
            else if (/^[VT]\d/.test(t))        type = 'awy';
            else if (t === 'DIRECT')            type = 'direct';
            else                               type = 'fix';
            return { id: t, type };
        });
    }

    _promptPasteModal() {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.style.cssText = [
                'position:fixed','inset:0','background:rgba(0,0,0,.5)',
                'z-index:10000','display:flex','align-items:center','justify-content:center',
            ].join(';');

            const box = document.createElement('div');
            box.style.cssText = 'background:#fff;border-radius:12px;padding:20px;width:90%;max-width:480px';
            box.innerHTML = `
                <div style="font-size:13px;font-weight:700;margin-bottom:10px">Paste route string</div>
                <textarea rows="4" style="width:100%;font-family:inherit;font-size:13px;border:1.5px solid #b0bac6;border-radius:8px;padding:8px;text-transform:uppercase;resize:none;outline:none" placeholder="KLKR GSO V225 RIC V268 ESN KMHT"></textarea>
                <div style="display:flex;gap:8px;margin-top:12px;justify-content:flex-end">
                    <button id="rppPasteCancel" style="padding:8px 16px;border:1.5px solid #b0bac6;border-radius:8px;background:#fff;font-family:inherit;cursor:pointer">Cancel</button>
                    <button id="rppPasteOk" style="padding:8px 16px;border:none;border-radius:8px;background:#1a6fbb;color:#fff;font-family:inherit;font-weight:700;cursor:pointer">Use Route</button>
                </div>
            `;
            overlay.appendChild(box);
            document.body.appendChild(overlay);

            const ta = box.querySelector('textarea');
            ta.focus();

            box.querySelector('#rppPasteOk').addEventListener('click', () => {
                overlay.remove();
                resolve(ta.value);
            });
            box.querySelector('#rppPasteCancel').addEventListener('click', () => {
                overlay.remove();
                resolve('');
            });
        });
    }

    // ── REV ───────────────────────────────────────────────────────────────────

    /**
     * The route reversed, as new pills (`route` is not modified), or null with
     * fewer than two points. Dropped: everything after the dest pill (missed
     * approach) and procedure fixes (proc, from insertApproach) -- both belong
     * to the old destination. Each leg keeps its airway: a waypoint's airway is
     * the leg INTO it (an AWY pill just before it, else its own airway tag), so
     * reversed, a point takes the airway of the leg that originally left it. AWY
     * pills are emitted where the airway changes; the fixes after one are tagged
     * with it, as _loadPlan tags them. Fuel stops and pilot altitudes stay on
     * their waypoint.
     */
    static reversePills(route) {
        let destIdx = -1;
        for (let i = route.length - 1; i >= 0; i--) if (route[i].type === 'dest') { destIdx = i; break; }
        const core = (destIdx >= 0 ? route.slice(0, destIdx + 1) : route).filter(p => !p.proc);

        const pts = [];      // { pill, via } -- via: the connector into this point
        let via = null;
        for (const p of core) {
            if (p.type === 'awy')    { via = { awy: p.id }; continue; }
            if (p.type === 'direct') { via = { direct: p }; continue; }
            pts.push({ pill: p, via: via || (p.airway ? { awy: p.airway } : null) });
            via = null;
        }
        if (pts.length < 2) return null;

        const out = [];
        let prevAwy = null;
        for (let i = pts.length - 1; i >= 0; i--) {
            const q = { ...pts[i].pill };
            delete q.airway;
            const v = i === pts.length - 1 ? null : pts[i + 1].via;
            if (v?.awy) {
                if (v.awy !== prevAwy) out.push({ id: v.awy, type: 'awy' });
                q.airway = v.awy;
                prevAwy = v.awy;
            } else {
                if (v?.direct) out.push({ ...v.direct });
                prevAwy = null;
            }
            if (q.type === 'dep' || q.type === 'dest') q.type = 'fix';
            out.push(q);
        }
        const points = out.filter(p => p.type !== 'awy' && p.type !== 'direct');
        points[0].type = 'dep';
        points[points.length - 1].type = 'dest';
        return out;
    }

    /** REV: reverse the pills, update DEP/DEST, apply; UNDO puts the pills back and re-applies them. */
    async _onReverseTap() {
        const reversed = RoutePlannerPanel.reversePills(this._route);
        if (!reversed) {
            this._toast('Need a departure and a destination to reverse');
            return false;
        }
        const before = this._route.map(p => ({ ...p }));
        this._route = reversed;
        this._insertIndex = null;
        this._syncFieldsFromPills();
        this._render();
        try {
            const ok = await this._doApply();
            if (ok) {
                const dep = this._route.find(p => p.type === 'dep')?.id;
                const dest = this._route[this._destPillIndex()]?.id;
                RoutePlannerPanel._announceReverse(dep, dest, async () => {
                    // The toast outlives the planner: after close() (_applyAborted)
                    // UNDO did nothing and the route stayed reversed (review, 2026-10-16).
                    const closed = this._applyAborted;
                    const seq = this._openSeq;
                    this._applyAborted = false;
                    try {
                        this._route = before;
                        this._insertIndex = null;
                        this._syncFieldsFromPills();
                        this._render();
                        await this._doApply();
                    } finally {
                        // Closed again only if it was not reopened meanwhile (it would be blanked).
                        if (closed && this._openSeq === seq) { this._applyAborted = true; this._route = []; }
                    }
                });
            }
            return ok;
        } catch (err) {
            console.error('[RoutePlannerPanel] reverse apply failed:', err);
            this._toast('Reverse failed: ' + (err?.message || err), 5000);
            return false;
        }
    }

    /** How long a REV's UNDO stays offered. */
    static UNDO_MS = 15000;

    /**
     * Instrument approach speed (KIAS) from the aircraft setting: missing, non-numeric,
     * zero or negative -> 90 (never the faster en-route speed); otherwise clamped to
     * 60-160, the Configuration field's range (a typo of 12 for 120 is not a 12 kt approach).
     */
    static approachIas(v) {
        const n = (v == null || v === '') ? NaN : Number(v);
        if (!Number.isFinite(n) || n <= 0) return 90;
        return Math.min(160, Math.max(60, n));
    }
    /** Power (%) held level on an instrument approach: missing or not a positive number -> 50; clamped to 40-75. */
    static approachPwr(v) {
        const n = (v == null || v === '') ? NaN : Number(v);
        if (!Number.isFinite(n) || n <= 0) return 50;
        return Math.min(75, Math.max(40, n));
    }
    /** Longest wait for a field-elevation lookup in _pillsToWaypoints (IDB can hang, see CLAUDE.md). */
    static ELEV_LOOKUP_MS = 1000;

    /** "Route reversed" with UNDO (the global toast: visible with or without the panel). */
    static _announceReverse(dep, dest, undo) {
        if (typeof app === 'undefined' || !app.showToast) return;
        const toast = app.showToast(`Route reversed: ${dep} → ${dest}. Check altitudes.`, [{ label: 'UNDO', action: undo }]);
        setTimeout(() => toast?.remove?.(), RoutePlannerPanel.UNDO_MS);
    }

    /**
     * The route table's REV: reverse `plan` (the active trip) and apply it.
     * Runs on a separate, invisible planner instance (_headless), never on this
     * one: the pilot may open the planner, Direct-To or load an approach while
     * it runs, and the shared instance then applied THAT route and was emptied
     * by close() afterwards (2026-10-15 review, H1). Same Apply path as the
     * planner's REV (legs recomputed with the winds already fetched). Returns
     * { dep, dest }, or { error } with the reason.
     */
    async reverseAndApply(plan) {
        const before = JSON.parse(JSON.stringify(plan));
        const h = this._headless();
        h._loadPlan(plan);
        await h._inferAirwaysIntoRoute();
        const reversed = RoutePlannerPanel.reversePills(h._route);
        if (!reversed) return { error: 'need a departure and a destination' };
        h._route = reversed;
        const ok = await h._doApply();
        if (!ok) return { error: h._messages.join('; ') || 'apply failed' };
        const dep = h._route.find(p => p.type === 'dep')?.id;
        const dest = h._route[h._destPillIndex()]?.id;
        RoutePlannerPanel._announceReverse(dep, dest, async () => {
            await app.applyRouteEdit(before);
            // A planner opened since: show what is applied now, in the one on screen.
            if (document.body.classList.contains('route-editing-mode')) {
                const preview = document.getElementById('cockpitContainer')?.classList.contains('route-preview');
                await (preview && app.routePlannerPreview ? app.routePlannerPreview : this).open(before);
            }
        });
        return { dep, dest };
    }

    /**
     * A planner instance with no DOM that shares this one's route engine,
     * coordinate cache, airway cache, settings and the winds already fetched.
     * Its messages go to the global toast (it has no panel to show them in).
     */
    _headless() {
        // The same class as this planner: the new one's REV expands airways and
        // uses START FUEL like its Apply (the current planner passes no 4th argument).
        const h = new this.constructor(document.createElement('div'), this._nasrDb, this._adapters, this._main ?? null);
        for (const k of ['_planner', '_coords', '_altitude', '_maxLegHrs', '_selfServeOnly', '_reserveGal',
                         '_routingMode', '_terminalRouting', '_avoidList', '_departureTime', '_cruiseAltFt',
                         '_pctPower', '_lastWinds', '_startFuelGal']) {
            h[k] = this[k];
        }
        h._getAirwayPairCache = () => this._getAirwayPairCache();
        h._render = () => {};
        h._saveOpts = () => {};
        h._messages = [];
        h._toast = (msg) => {
            h._messages.push(msg);
            if (typeof app !== 'undefined' && app.showToast) app.showToast(msg);
        };
        return h;
    }

    // ── Apply button ──────────────────────────────────────────────────────────

    /**
     * Apply the current pill list to the live trip without closing the
     * panel. Pilot can keep editing and apply again. Returns true on
     * successful apply.
     */
    async _onApplyKeepOpenTap() {
        try {
            const ok = await this._doApply();
            if (ok) this._toast('Applied — pilot may keep editing', 1800);
        } catch (err) {
            console.error('[RoutePlannerPanel] apply failed:', err);
            this._toast('Apply failed: ' + (err?.message || err), 5000);
        }
    }

    /** Apply and dismiss the panel (legacy default). */
    async _onApplyTap() {
        try {
            const ok = await this._doApply();
            if (ok && typeof app !== 'undefined') {
                app.closeRoutePlanner();
            }
        } catch (err) {
            console.error('[RoutePlannerPanel] apply failed:', err);
            this._toast('Apply failed: ' + (err?.message || err), 5000);
        }
    }

    async _doApply() {
        if (this._applyAborted) return false;

        // Wait for any in-progress wind fetch so _lastWinds is current
        if (this._windsPromise) await this._windsPromise.catch(() => {});

        // Capture departure time once so the recompute and (if called) the
        // wind-fetch use the same reference point — not two separate new Date()
        // calls that could land in different FD wind cycles.
        const departureTime = this._departureTime ?? new Date();

        const wps = await this._pillsToWaypoints();
        if (wps.length < 2) {
            this._toast('Add at least 2 waypoints');
            return false;
        }

        if (this._applyAborted) return false;

        // Compute legs from the exact waypoints being applied so the leg count
        // always matches plan.waypoints.length - 1 (route-table guard). Using
        // _currentPlan.legs breaks for airway routes where the A* expanded
        // waypoint count exceeds the user-visible pill count.
        let legs;
        let appliedPlan = null;
        if (this._planner && wps.length >= 2) {
            try {
                const recomputeOpts = {
                    departureTime,
                    pctPower:    this._pctPower,
                    cruiseAltFt: this._cruiseAltFt ?? undefined,
                    winds:       this._lastWinds ?? undefined,
                    // The preview's START FUEL (planning only; this planner has none: full tanks).
                    startFuelGal: this._startFuelGal ?? undefined,
                };
                // destination: the same fallback Plan uses when the isDest marker is stale.
                const destination = this._route[this._destPillIndex()]?.id;
                appliedPlan = this._planner.recomputeLegs({ waypoints: wps, destination }, this._profileForPower(this._pctPower), recomputeOpts);
                legs = appliedPlan.legs;
            } catch (err) {
                console.warn('[RoutePlannerPanel] recomputeLegs failed, using bare legs:', err);
                legs = this._buildLegsFromWaypoints(wps);
            }
        } else {
            legs = this._buildLegsFromWaypoints(wps);
        }

        // Derive dep/dest from the 'dep'/'dest' pills, not array position — a
        // procedure's missed-approach fixes are spliced in *after* the dest
        // pill (insertApproach), so the destination airport is not reliably
        // the last waypoint once an approach with a missed segment is loaded.
        const depPill  = this._route.find(p => p.type === 'dep');
        const destPill = this._route[this._destPillIndex()];
        const dep  = depPill?.id  || wps[0].icao || wps[0].name;
        const dest = destPill?.id || wps[wps.length - 1].icao || wps[wps.length - 1].name;

        const plan = {
            departure:       dep,
            destination:     dest,
            cruise_altitude: this._altitude,
            waypoints:       wps,
            flight_plan: {
                departure:   dep,
                destination: dest,
                route: this._route.map(r => r.id),
                legs,
            },
        };

        if (typeof app === 'undefined') return false;
        await app.applyRouteEdit(plan);

        // Auto-save the trip so it appears in the Plans list.
        // Pass appliedPlan so _saveCurrentTrip uses the freshly-built plan, not
        // the potentially-stale _lastPlan (which is set by _plan(), not here).
        this._saveCurrentTrip(appliedPlan || plan).catch(e => console.error('auto-save failed', e));

        // What was applied is now the plan: wind/altitude/power changes, the
        // altitude table and Save work from it, not from an earlier Plan or the
        // route before a REV (2026-10-15 review, M2). Same shape as Plan's.
        const fuelStops = wps.filter(w => w.fuelStop)
            .map(w => ({ icao: w.icao, lat: w.lat, lon: w.lon, name: w.name }));
        this._lastPlan = {
            departure:   dep,
            destination: dest,
            waypoints:   wps,
            ...(fuelStops.length ? { fuelStops } : {}),
        };
        this._syncSaveBtnState();

        // Update stats bar to reflect exactly what was applied, not the stale
        // A*-planned route which may have a different waypoint count/distance.
        if (appliedPlan) {
            this._currentPlan = appliedPlan;
            this._updateStats(appliedPlan);
        }

        return true;
    }

    async _saveCurrentTrip(plan) {
        // plan is passed from _doApply() so it reflects the freshly-applied
        // waypoints rather than the potentially-stale _lastPlan (which is set by
        // _plan(), not by _doApply()).  Fall back to _lastPlan only if not provided.
        plan = plan || this._lastPlan;
        if (!plan || !plan.waypoints || plan.waypoints.length < 2) return;

        const waypoints = plan.waypoints;
        const fuelStopIndices = [];
        waypoints.forEach((wp, i) => { if (wp.fuelStop) fuelStopIndices.push(i); });
        // Deduplicate boundaries to avoid a degenerate single-waypoint leg when a
        // fuel stop happens to fall on the last waypoint (indices [0, n-1, n-1]).
        const boundaries = [...new Set([0, ...fuelStopIndices, waypoints.length - 1])];

        // Full route array (used as fallback for single-leg trips)
        const fullRouteArr = this._route.map(r => r.id);
        const wpId = (wp) => this._wpId(wp);
        const destId = wpId(waypoints[this._destWaypointIndex(waypoints)]);

        const tripLegs = [];
        for (let i = 0; i < boundaries.length - 1; i++) {
            const start = boundaries[i];
            const end   = boundaries[i + 1];
            const legWps = waypoints.slice(start, end + 1);
            const isLastLeg = i === boundaries.length - 2;
            const legDepId  = wpId(legWps[0]);
            // Last leg is named for the destination even when missed-approach fixes follow it.
            const legDestId = isLastLeg ? destId : wpId(legWps[legWps.length - 1]);

            // Slice route pills to just this leg's segment so fuel-stop legs don't
            // inherit the full multi-leg route (which causes wrong dest on reload).
            // The last leg runs to the end so its missed-approach pills are kept.
            const depPillIdx = this._route.findIndex(p => p.id === legDepId);
            const endPillIdx = isLastLeg
                ? this._route.length - 1
                : this._route.findIndex((p, j) => j > depPillIdx && p.id === wpId(legWps[legWps.length - 1]));
            const legRouteArr = (depPillIdx >= 0 && endPillIdx > depPillIdx)
                ? this._route.slice(depPillIdx, endPillIdx + 1).map(r => r.id)
                : fullRouteArr;

            tripLegs.push({
                dep:  legDepId,
                dest: legDestId,
                flight_plan: {
                    departure:   legDepId,
                    destination: legDestId,
                    route:       legRouteArr,
                    altitude:    this._altitude || 0,
                    // Use all plan legs — per-trip-leg filtering was fragile and
                    // legs are used for display only, not re-planning.
                    legs:        plan.legs || [],
                },
                waypoints: legWps,
            });
        }

        const dep  = wpId(waypoints[0]);
        const dest = destId;
        const now = new Date();
        const monthDay = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const autoName = `${dep} → ${dest} · ${monthDay}`;

        // Check for existing trip with same dep+dest saved today (upsert).
        // Preserve the original created_at so sort order is stable across
        // repeated Apply taps.
        let tripId = crypto.randomUUID();
        let existingCreatedAt = null;
        const today = now.toISOString().slice(0, 10);
        try {
            const existing = await TripStore.list();
            const match = existing.find(t =>
                t.dep === dep && t.dest === dest &&
                t.created_at && t.created_at.slice(0, 10) === today
            );
            if (match) {
                tripId = match.id;
                existingCreatedAt = match.created_at;
            }
        } catch (e) { console.warn('TripStore.list failed, will create new record', e); }

        const trip = {
            id:         tripId,
            name:       autoName,
            dep,
            dest,
            created_at: existingCreatedAt ?? now.toISOString(),
            legs:       tripLegs,
        };

        try {
            await TripStore.save(trip);
        } catch (e) {
            console.error('TripStore.save failed', e);
        }
    }

    _buildLegsFromWaypoints(wps) {
        if (!wps || wps.length < 2) return [];
        const legs = [];
        for (let i = 0; i < wps.length - 1; i++) {
            const leg = { from: wps[i].icao || wps[i].name, to: wps[i + 1].icao || wps[i + 1].name };
            if (wps[i + 1].airway != null) leg.airway = wps[i + 1].airway;
            legs.push(leg);
        }
        return legs;
    }

    _buildField15String(route) {
        return this._collapseSameAirway(route).map(e => e.item.id).join(' ');
    }

    // ── Fuel stop re-check ────────────────────────────────────────────────────

    async _recheckFuelStops() {
        if (!this._planner) return;
        // Wait for any in-flight winds fetch so _lastWinds is current
        await this._windsPromise;
        const wps = await this._pillsToWaypoints();
        if (!wps || wps.length < 2) return;

        const plan = {
            departure:   wps[0].id,
            destination: wps[this._destWaypointIndex(wps)].id,
            cruiseAltFt: this._altitude,
            waypoints:   wps,
            options: {
                maxLegHrs:     this._maxLegHrs,
                selfServeOnly: this._selfServeOnly,
            },
        };
        const computed = this._planner.recomputeLegs(plan, this._profileForPower(this._pctPower), { winds: this._lastWinds ?? undefined });
        this._updateStats(computed);
        const result = await this._planner.insertFuelStops(computed);
        if (result.fuelStopCandidates?.length > 0) {
            await this._processFuelStopCandidates(result);
        }
    }

    async _pillsToWaypoints() {
        const wps = [];
        const skipped = [];
        const elevPending = [];   // field-elevation lookups in flight: [{ wp, lookup }]

        // Build case-insensitive index of cached coords. AirwayGraph stores
        // fix names as they appear in the NASR bundle (e.g. 'Pawling') but
        // pill IDs come back uppercased after save→reload via _parsePasteStr.
        const coordsCi = {};
        for (const key of Object.keys(this._coords))
            coordsCi[key.toUpperCase()] = this._coords[key];

        // AWY pills sit BETWEEN two fix pills and represent the airway used to
        // reach the next fix. Capture the most recent AWY so we can stamp it
        // onto the next pushed waypoint. Without this the route table loses
        // every airway label the planner produced.
        let pendingAirway = null;

        for (const pill of this._route) {
            if (pill.type === 'awy') {
                pendingAirway = pill.id;
                continue;
            }

            const id = pill.id;
            const isAptPill = pill.type === 'dep' || pill.type === 'dest' || pill.type === 'airport' || pill.type === 'fuel';
            let coord = this._coords[id] || coordsCi[id.toUpperCase()];
            // Discard any cached coord that has non-finite values so the NASR fallback runs
            if (coord && (!Number.isFinite(coord.lat) || !Number.isFinite(coord.lon))) coord = null;
            let aptRec = null;   // NASR airport record, for the field elevation (#190)

            if (!coord && this._nasrDb) {
                // Try IDB: airport → navaid → fix
                let rec = await this._nasrDb.getAirport(id).catch(() => null);
                if (rec) aptRec = rec;
                if (!rec) rec = await this._nasrDb.getNavaid(id).catch(() => null);
                if (!rec) rec = await this._nasrDb.getFix(id).catch(() => null);
                if (Number.isFinite(rec?.lat) && Number.isFinite(rec?.lon)) {
                    coord = { lat: rec.lat, lon: rec.lon };
                    this._coords[id] = coord;
                }
            }

            if (!coord) {
                skipped.push(id);
                continue;
            }

            // Field elevation for an airport pill, so the planner's descent ends at
            // the field, not at 0 (#190: RW24 -> KLKR 528 -> 486). The _coords cache
            // holds lat/lon only, so look the airport up here too -- bounded: a hung IDB
            // must not hang Plan / Apply, which worked from cached coordinates before.
            // On timeout: no elev_ft, the descent ends at 0 as before. Started here,
            // awaited for all airport pills together after the loop, so a hung IDB
            // costs one timeout in all, not one per airport.
            const elevLookup = (isAptPill && !aptRec && this._nasrDb) ? this._airportRecordBounded(id) : null;
            const elevFt = isAptPill && Number.isFinite(aptRec?.elev_ft) ? aptRec.elev_ft : null;

            // airway: prefer the explicit pendingAirway set by an AWY pill, fall
            // back to the pill's own .airway tag (populated by _loadPlan /
            // _waypointsToPills for interior airway fixes). Without the fallback,
            // only the first fix after an AWY pill carries the airway label —
            // all subsequent interior fixes on the same airway lose it, breaking
            // legs[].airway in the applied plan.
            const aw = pendingAirway || pill.airway || null;
            wps.push({
                id:   id,
                icao: id,
                name: id,
                lat:  coord.lat,
                lon:  coord.lon,
                type: pill.type === 'dep'     ? 'APT' :
                      pill.type === 'dest'    ? 'APT' :
                      pill.type === 'airport' ? 'APT' :
                      pill.type === 'fuel'    ? 'APT' : undefined,
                // Only stamp altFt when the pilot set an explicit per-waypoint
                // override. Without this, every waypoint gets this._altitude
                // (the A* default) which overrides cruiseAltFt in recomputeOpts
                // and causes TAS/GS/fuel to be computed at the wrong altitude.
                ...(pill.altFt != null ? { altFt: pill.altFt } : {}),
                ...(elevFt != null ? { elev_ft: elevFt } : {}),
                // fuelStop:true tells recomputeLegs to model descent/climb at
                // this stop rather than treating it as a level pass-over.
                ...(pill.type === 'fuel' ? { fuelStop: true } : {}),
                // isDest: recomputeLegs and the route table end the trip here, ahead of any
                // missed-approach fixes. Derived from the pill type on every conversion.
                ...(pill.type === 'dest' ? { isDest: true } : {}),
                // proc: approach fix (insertApproach); kept so REV can drop it after a reload.
                ...(pill.proc ? { proc: pill.proc } : {}),
                ...(aw ? { airway: aw } : {}),
            });
            if (elevLookup) elevPending.push({ wp: wps[wps.length - 1], lookup: elevLookup });
            pendingAirway = null;
        }

        await Promise.all(elevPending.map(async ({ wp, lookup }) => {
            const rec = await lookup;
            if (Number.isFinite(rec?.elev_ft)) wp.elev_ft = rec.elev_ft;
        }));

        if (skipped.length > 0)
            this._toast(`Skipped (not found): ${skipped.join(', ')}`);

        return wps;
    }

    /**
     * NASR airport record for a pill id, or null: as typed, then the other
     * K-prefix form (a bare 3-letter id is stored K-prefixed, as insertApproach
     * caches both). Never throws.
     */
    async _airportRecord(id) {
        const db = this._nasrDb;
        if (!db?.getAirport || !id) return null;
        const up = String(id).toUpperCase();
        let rec = await db.getAirport(up).catch(() => null);
        if (!rec && up.length <= 3) rec = await db.getAirport('K' + up).catch(() => null);
        return rec || null;
    }

    /** _airportRecord, or null after ELEV_LOOKUP_MS. */
    _airportRecordBounded(id) {
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), RoutePlannerPanel.ELEV_LOOKUP_MS);
        });
        return Promise.race([this._airportRecord(id), timeout]).finally(() => clearTimeout(timer));
    }

    // ── Utilities ─────────────────────────────────────────────────────────────

    /** Hours → "H:MM" (style 'colon') or "Hh MMm" (style 'hm'), via FuelEngine.formatHm
     *  (total minutes rounded first: 1.995 h is "2:00" / "2h 00m", never "1:60").
     *  @param {number} hrs  @param {'colon'|'hm'} style */
    static fmtHrs(hrs, style) {
        return FuelEngine.formatHm(hrs, 'hr', style === 'hm' ? 'hm' : 'colon');
    }

    _toast(msg, duration = 2500) {
        const host = this._el || document.body;
        const existing = host.querySelector('.rpp-toast');
        if (existing) existing.remove();

        const el = document.createElement('div');
        el.className = 'rpp-toast';
        el.textContent = msg;
        host.appendChild(el);

        if (duration > 0) setTimeout(() => { if (el.parentNode) el.remove(); }, duration);
    }

    _confirm(msg) {
        return new Promise(resolve => {
            const overlay = document.createElement('div');
            overlay.style.cssText = [
                'position:fixed','inset:0','background:rgba(0,0,0,.4)',
                'z-index:10000','display:flex','align-items:center','justify-content:center',
            ].join(';');
            const box = document.createElement('div');
            box.style.cssText = 'background:#fff;border-radius:12px;padding:20px;max-width:320px;width:90%;text-align:center';
            box.innerHTML = `
                <p style="font-size:14px;margin-bottom:16px">${msg}</p>
                <div style="display:flex;gap:8px;justify-content:center">
                    <button id="rppCfNo"  style="padding:8px 20px;border:1.5px solid #b0bac6;border-radius:8px;background:#fff;font-family:inherit;cursor:pointer">Cancel</button>
                    <button id="rppCfYes" style="padding:8px 20px;border:none;border-radius:8px;background:#1a6fbb;color:#fff;font-family:inherit;font-weight:700;cursor:pointer">Replace</button>
                </div>
            `;
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            box.querySelector('#rppCfYes').addEventListener('click', () => { overlay.remove(); resolve(true);  });
            box.querySelector('#rppCfNo' ).addEventListener('click', () => { overlay.remove(); resolve(false); });
        });
    }
}
