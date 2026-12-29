/**
 * FlyTab — Application Orchestrator v1
 * Android Capacitor cockpit app. All data local. Pi for live telemetry only.
 */

const FLYTAB_VERSION = 'v13.81';

// === Diagnostic Logger (ring buffer in localStorage) ==========
// Kept in memory and saved at most every FLUSH_MS (errors at once). Every log()
// used to read, parse, append, stringify and rewrite the whole log -- dozens of
// times a second while the Stratux link retries -- and the 200-entry cap lost
// the earlier part of a flight (PR B / B5).
const DiagLog = (() => {
    const KEY = 'flypi_diag_log';
    const MAX = 1000; // max log entries
    // A category listed here may hold at most this many entries once the log
    // is full, so it can't evict everything else (12-03: Stratux reconnect
    // messages at home pushed out the previous flight's entries).
    const NOISY_CAPS = { stratux: 300 };
    const FLUSH_MS = 3000;
    const ERROR_FLUSH_MS = 1000;   // an error storm saves at most this often
    let entries = null;     // loaded on first use
    let timer = null;
    let timerDue = 0;
    let lastErrorFlush = 0;

    function _load() {
        if (entries) return entries;
        try { entries = JSON.parse(localStorage.getItem(KEY) || '[]'); }
        catch { entries = []; }
        if (!Array.isArray(entries)) entries = [];
        return entries;
    }

    /** Drop one entry: the oldest of a category over its cap, else the oldest. */
    function _evictOne(list) {
        const counts = {};
        for (const e of list) {
            if (e && Object.prototype.hasOwnProperty.call(NOISY_CAPS, e.cat)) counts[e.cat] = (counts[e.cat] || 0) + 1;
        }
        for (const cat of Object.keys(counts)) {
            if (counts[cat] > NOISY_CAPS[cat]) {
                list.splice(list.findIndex((e) => e && e.cat === cat), 1);
                return;
            }
        }
        list.shift();
    }

    function _flush() {
        if (timer) { clearTimeout(timer); timer = null; }
        try { localStorage.setItem(KEY, JSON.stringify(entries || [])); } catch {}
    }

    /** Save within `ms`, keeping a sooner save already scheduled. */
    function _scheduleFlush(ms) {
        const due = Date.now() + ms;
        if (timer && timerDue <= due) return;
        if (timer) clearTimeout(timer);
        timerDue = due;
        timer = setTimeout(_flush, ms);
    }

    // Entries not yet saved go now if the app may be killed: off screen, or the
    // page going away. (document.visibilityState is always 'visible' here, see
    // KeepAliveWebView; 'flytab:screen' is the real on-screen state.)
    window.addEventListener('flytab:screen', (e) => { if (!e.onScreen && timer) _flush(); });
    window.addEventListener('pagehide', () => { if (timer) _flush(); });

    return {
        MAX, NOISY_CAPS, FLUSH_MS, ERROR_FLUSH_MS,
        log(category, message, data) {
            const list = _load();
            // Copied now: the caller may change the object later, and one that
            // can't be serialised would make every later save fail.
            let d;
            if (data !== undefined) {
                try { d = JSON.parse(JSON.stringify(data)); } catch { d = String(data); }
            }
            list.push({
                t: new Date().toISOString(),
                cat: category,
                msg: message,
                ...(data !== undefined ? { d } : {}),
            });
            while (list.length > MAX) _evictOne(list);
            if (category === 'error') {
                // An error is saved at once (if the app dies next, it's on record),
                // but a storm of them at most every ERROR_FLUSH_MS.
                const since = Date.now() - lastErrorFlush;
                if (since < 0 || since >= ERROR_FLUSH_MS) { lastErrorFlush = Date.now(); _flush(); }
                else _scheduleFlush(ERROR_FLUSH_MS - since);
            } else {
                _scheduleFlush(FLUSH_MS);
            }
        },
        get entries() { return _load(); },
        clear() {
            if (timer) { clearTimeout(timer); timer = null; }
            entries = [];
            localStorage.removeItem(KEY);
        },
    };
})();

// Global error handlers — write all uncaught exceptions and unhandled rejections to DiagLog.
// The 'error' category renders red in the DiagLog overlay (long-press version badge).
window.onerror = (msg, src, line, col, err) => {
    DiagLog.log('error', `Uncaught: ${msg}`, { src, line, col, stack: err?.stack?.slice(0, 200) });
};
window.addEventListener('unhandledrejection', (e) => {
    DiagLog.log('error', `UnhandledRejection: ${e.reason?.message || e.reason}`, { stack: e.reason?.stack?.slice(0, 200) });
});

const GPS_SOLUTION_LABELS = { 1: 'GPS', 2: 'DGPS', 3: 'PPS', 4: 'RTK', 5: 'FRTK', 6: 'EST', 8: 'SIM' };

class FlyTabApp {
    constructor() {
        // Cockpit components
        this.stratuxClient = null;
        this.engineGpsBridge = null;
        this.positionHealth = null;   // PositionHealthMonitor (shared/position-health.js)
        this.positionPanel = null;    // GPS detail panel (GPS badge / banner tap)
        this.positionBanner = null;   // banner over the map
        this.cockpitMap = null;
        this.radarPage = null;
        this.enginePanel = null;
        this.trackLog = null;
        this.deviceStatus = null;
        this.routePlannerPanel = null;

        // Cockpit redesign components
        this.vectorLayers = null;
        this.airportPopup = null;
        this.routeTable = null;
        this.engineOverlay = null;
        this.enginePage = null;
        this.flightSync = null;
        this.logbook = null;
        this.flightUpload = null;
        this.flightPlots = null;
        this.radarLoop = null;
        this.approachCharts = null;
        this.ifrClearance = null;
        this.wxBriefing = null;
        this.fisbClient = null;
        this.fisbNexrad = null;
        this.fisbWeather = null;
        this.fisbLogger = null;

        // v5 UI components
        this.instrumentStrip = null;
        this.layerPanel = null;
        this.tabBar = null;
        this.everywhereSearch = null;

        this.thermalMonitor = null;
        this.engineML = null;
        this.convectiveEngine = null;
        this._cockpitInitialized = false;
        this._currentTrip = null;     // trip — top-level plan object (was _currentPlan)
        this._applyingPlan = false;   // re-entrancy guard for applyRouteEdit
        this._pendingPlanEdit = null; // latest-wins queuing for rapid calls
        this._shownFuelStopOverlays = new Set(); // tracks shown overlays by "ICAO_index" key
        this._fuelStopOverlayCleanup = null; // removes the open overlay's window listener + poll interval; see _showFuelStopOverlay

        // DOM references
        this.dom = {
            statusBar: document.getElementById('statusBar'),
            statusRec: document.getElementById('statusRec'),
            statusSync: document.getElementById('statusSync'),
            statusWeather: document.getElementById('statusWeather'),
            statusTime: document.getElementById('statusTime'),
            statusTimeLocal: document.getElementById('statusTimeLocal'),
            statusGps: document.getElementById('statusGps'),
            statusFisb: document.getElementById('statusFisb'),
            statusHomeStx: document.getElementById('statusHomeStx'),
            statusPiContract: document.getElementById('statusPiContract'),
            statusNasr: document.getElementById('statusNasr'),
            mainContent: document.getElementById('mainContent'),
            cockpitView: document.getElementById('cockpitView'),
        };

        this._clockInterval = null;
        this._recorderInterval = null;
        this._piConnected = false;

        // FIS-B badge opens FIS-B status page
        if (this.dom.statusFisb) {
            this.dom.statusFisb.style.cursor = 'pointer';
            this.dom.statusFisb.addEventListener('click', () => {
                if (this.fisbStatus) this.fisbStatus.show();
            });
        }

        // Pi contract badge (#113) opens the ENG page, which carries the full
        // banner with both version numbers and what to do.
        if (this.dom.statusPiContract) {
            this.dom.statusPiContract.style.cursor = 'pointer';
            this.dom.statusPiContract.addEventListener('click', () => {
                this.tabBar?.selectTab('eng');
            });
        }
    }

    /**
     * Build planning library adapters. Dynamic imports allow app.js to remain
     * a plain script. The planning lib lands on window.FlyTabPlanning asynchronously;
     * route-planner-panel.js waits for the 'flytab-planning:ready' event.
     */
    async _buildPlanningAdapters() {
        const [aero, plan, profile, fisb, fly, router] = await Promise.all([
            import('./shared/planning-adapters/idb-aero.js'),
            import('./shared/planning-adapters/idb-plan.js'),
            import('./shared/planning-adapters/idb-profile.js'),
            import('./shared/planning-adapters/fisb-weather.js'),
            import('./shared/planning-adapters/flywhere-weather.js'),
            import('./shared/planning-adapters/weather-router.js'),
        ]);

        const inFlight = new fisb.FisbWeather(this.fisbClient);
        const online   = new fly.FlywhereWeather('https://flywhere.app/api/wx');

        return {
            aero:     new aero.IdbAeroData(this._nasrDb),
            weather:  new router.WeatherRouter(this.networkMode, { inFlight, online }),
            plans:    new plan.IdbPlanStore(),
            profiles: new profile.IdbProfileStore(),
            network:  this.networkMode,
            clock:    { now: () => Date.now() },
        };
    }

    async init() {
        // Load cockpit config
        if (typeof CockpitConfig !== 'undefined') {
            await CockpitConfig.load();
        }

        // Android status bar — keep it visible so pilot can see WiFi/battery/time.
        // @capacitor/status-bar must be installed; overlaysWebView:false reserves space.
        const StatusBar = window.Capacitor?.Plugins?.StatusBar;
        if (StatusBar) {
            StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {});
            StatusBar.setBackgroundColor({ color: '#000000' }).catch(() => {});
            StatusBar.setStyle({ style: 'LIGHT' }).catch(() => {}); // LIGHT = white icons on dark bg
        }

        // Warn loudly if sim mode is active
        if (typeof CockpitConfig !== 'undefined' && CockpitConfig.raw?.simMode) {
            document.getElementById('simBanner').hidden = false;
        }

        // Real on-screen state (the page always looks visible: KeepAliveWebView)
        this._initScreenState();

        // Keep screen on
        this._acquireWakeLock();
        document.addEventListener('visibilitychange', () => {
            // Android drops the lock when FlyTab is hidden. Take it back on return,
            // unless heat released it on purpose (_applyThermalWakeLock).
            if (document.visibilityState === 'visible' && !this._thermalWakeLockReleased) this._acquireWakeLock();
        });
        // The page never looks hidden now (KeepAliveWebView), so also take the lock
        // back on the real return to screen, in case Android or Chromium dropped it.
        window.addEventListener('flytab:screen', (e) => {
            if (e.onScreen && !this._thermalWakeLockReleased) this._acquireWakeLock();
        });

        // Network mode detection
        this.networkMode = new NetworkMode();
        this.networkMode.addEventListener('mode:changed', (e) => {
            console.log(`[FlyTab] Network mode: ${e.detail.previous} → ${e.detail.mode}`);
            this._onModeChanged(e.detail.mode, e.detail.previous);
        });
        this.networkMode.startMonitoring();

        // Start clock, device status, and connectivity monitors
        this._startClock();
        this._startDeviceStatusMonitor();
        this._startConnectivityMonitor();

        // Start thermal monitor
        this._initThermalMonitor();

        // Hang watchdog and pause detector before the cockpit: _initCockpit awaits
        // the NASR load, which can stall (CLAUDE.md: IDB transaction hang).
        this._startWatchdog();
        this._startPauseDetector();

        // Initialize cockpit
        await this._initCockpit();

        // Load terrain grid in background — non-blocking, works offline
        window.terrainGrid?.load();

        // Update NASR age badge after data is loaded
        this._updateNasrBadge();

        // Weather Cache: entries fetched more than 30 h ago are deleted, now and
        // hourly (Dana, 2026-10-17 -- nothing ever pruned it; entries from June
        // remained). 30 h, not less: a TAF is valid at most 30 h from issue, so an
        // older entry's TAF has expired, while a younger one may still be needed
        // in flight, where only FIS-B could replace it.
        this._pruneWeatherCache();
        setInterval(() => this._pruneWeatherCache(), 60 * 60 * 1000);

        // Long-press version badge to show diagnostic log
        const verBadge = document.getElementById('statusVersion');
        if (verBadge) {
            let longPressTimer = null;
            verBadge.addEventListener('touchstart', () => {
                longPressTimer = setTimeout(() => this._showDiagLog(), 800);
            });
            verBadge.addEventListener('touchend', () => clearTimeout(longPressTimer));
            verBadge.addEventListener('touchcancel', () => clearTimeout(longPressTimer));
        }

        DiagLog.log('init', `FlyTab ${FLYTAB_VERSION} initialized`);
        console.log(`FlyTab ${FLYTAB_VERSION} initialized`);

        window.addEventListener('resize', () => {
            if (document.getElementById('cockpitContainer')?.classList.contains('route-editing')) {
                this._updateOrientation();
                setTimeout(() => this.cockpitMap?.map?.invalidateSize(), 300);
            }
        });
        this._initDeepLink();
    }

    _initDeepLink() {
        const App = window.Capacitor?.Plugins?.App;
        if (!App) return;
        App.addListener('appUrlOpen', async (event) => {
            try {
                const url = new URL(event.url);
                if (url.hostname === 'plan') {
                    const planId = url.pathname.replace(/^\//, '');
                    if (planId) await this._loadPlanById(planId);
                }
            } catch (err) {
                console.warn('[DeepLink] Failed to handle URL:', event.url, err.message);
                this.showToast('Could not load plan from link.');
            }
        });
    }

    async _loadPlanById(planId) {
        this.showToast('Loading plan…');
        try {
            const plan = await this.planSync?.fetchPlanById(planId);
            if (!plan) {
                this.showToast('Plan not found or failed to load.');
                return;
            }
            await this.applyRouteEdit(plan);
            this.tabBar?.selectTab('map');
        } catch (err) {
            console.error('[DeepLink] _loadPlanById error:', err.message);
            this.showToast(`Failed to load plan: ${err.message}`);
        }
    }

    /**
     * requestAnimationFrame-based hang watchdog.
     * If the JS event loop stalls while the app is visible (e.g., blocking IDB operation),
     * rAF stops firing. The setInterval checker detects this and:
     *   >3s stall  → logs to DiagLog (silent, pilot unaware)
     *   >10s stall → turns version badge red so the pilot sees something is wrong
     * Suppressed when document is hidden (backgrounded) — rAF naturally stops then.
     */
    _startWatchdog() {
        let lastFrame = Date.now();
        const tick = () => {
            lastFrame = Date.now();
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);

        // Wake-from-suspend isn't a hang — when the WebView resumes after the
        // screen has been off, rAF was paused and lastFrame is stale. Reset on
        // visibility transition so the first post-wake check doesn't log the
        // entire sleep duration as a stall.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') lastFrame = Date.now();
        });
        // The page always looks visible now (KeepAliveWebView); MainActivity says
        // when FlyTab is really back on screen.
        window.addEventListener('flytab:screen', (e) => { if (e.onScreen) lastFrame = Date.now(); });

        setInterval(() => {
            // Off screen nothing is drawn, so rAF stops: not a hang. On the tablet
            // that logged a false "JS hang" every few seconds with the screen off.
            if (document.visibilityState !== 'visible' || this._onScreen === false) return;
            const age = Date.now() - lastFrame;
            if (age > 3000) {
                DiagLog.log('error', `JS hang: rAF stalled ${age}ms`);
            }
            if (age > 10000) {
                const verEl = document.getElementById('statusVersion');
                if (verEl) verEl.style.background = 'var(--status-danger)';
            }
        }, 3000);
    }

    /**
     * Start one subsystem. If it throws, log it and carry on: since A4 the engine
     * and recording block runs before the NASR load, and one failure there must
     * not also stop airport data, the airport popup and everything after it.
     */
    _guard(name, fn) {
        try {
            return fn();
        } catch (err) {
            console.error(`[FlyTab] ${name} failed to start:`, err);
            DiagLog.log('error', `${name} failed to start: ${err?.message || err}`);
            return undefined;
        }
    }

    /**
     * Is FlyTab really on screen? KeepAliveWebView tells Chromium the page is
     * always visible (so it isn't frozen when hidden), so document.visibilityState
     * no longer says. MainActivity sends 'flytab:screen' { onScreen } on every
     * change; AppHealth.isOnScreen() gives the state at startup.
     */
    _initScreenState() {
        this._onScreen = true;
        let eventSeen = false;
        window.addEventListener('flytab:screen', (e) => { eventSeen = true; this._onScreen = !!e.onScreen; });
        const health = window.Capacitor?.Plugins?.AppHealth;
        health?.isOnScreen?.()
            .then((r) => {
                if (!eventSeen && typeof r?.onScreen === 'boolean') this._onScreen = r.onScreen;
                if (r?.keepAlive === false) {
                    DiagLog.log('error', 'KeepAliveWebView not in use: FlyTab will be frozen ~30–40 s after leaving the screen (Capacitor layout override not applied?)');
                }
            })
            .catch(() => {});
    }

    /**
     * Tell the pilot whenever FlyTab's JavaScript wasn't running (engine alerts,
     * recording and traffic were off). Started after init, so the startup work
     * itself isn't reported.
     */
    _startPauseDetector() {
        if (typeof PauseDetector === 'undefined') return;
        this.pauseDetector = new PauseDetector({
            onPause: (p) => {
                const msg = PauseDetector.message(p, !!this.flightRecorder?.recording);
                DiagLog.log('error', msg, { durationMs: Math.round(p.durationMs), onScreen: this._onScreen });
                this.showToast(msg);
            },
        });
        this.pauseDetector.start();
    }

    /**
     * Situations arrive ~10/s; the route table recomputes every leg and patches
     * its table on each one (B0). At most once per ROUTE_LIVE_MS: at once if the
     * last update is older, else once at the end of the window with the newest
     * situation, so the table never lags more than that.
     */
    _scheduleRouteLive(sit) {
        this._routeLiveSit = sit;
        if (this._routeLiveTimer) return;
        const run = () => {
            this._routeLiveTimer = null;
            this._routeLiveAt = Date.now();
            const s = this._routeLiveSit;
            if (this.routeTable) {
                this.routeTable.updateLive(s);
                this._checkFuelStopProximity(s);
            }
        };
        const since = Date.now() - (this._routeLiveAt || 0);
        // (since < 0: the clock was set back -- run now, PR B review #6)
        const wait = since < 0 ? 0 : FlyTabApp.ROUTE_LIVE_MS - since;
        if (wait <= 0) run();
        else this._routeLiveTimer = setTimeout(run, wait);
    }

    /** Show diagnostic log overlay */
    _showDiagLog() {
        // Remove existing
        document.getElementById('diagLogOverlay')?.remove();

        const overlay = document.createElement('div');
        overlay.id = 'diagLogOverlay';
        overlay.style.cssText = 'position:fixed;top:env(safe-area-inset-top,0px);left:0;right:0;bottom:env(safe-area-inset-bottom,0px);z-index:9999;background:var(--bg-primary);display:flex;flex-direction:column;';

        const header = document.createElement('div');
        header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid var(--border);flex-shrink:0;';
        header.innerHTML = '<span style="font-weight:700;font-size:18px;color:var(--text-primary)">Diagnostic Log</span>';
        const btns = document.createElement('div');
        btns.style.cssText = 'display:flex;gap:8px;';

        const refreshBtn = document.createElement('button');
        refreshBtn.textContent = 'Refresh';
        refreshBtn.style.cssText = 'padding:6px 14px;background:var(--accent);color:var(--text-on-dark);border:none;border-radius:4px;font-size:14px;';
        refreshBtn.addEventListener('click', () => { logBody.innerHTML = renderEntries(); logBody.scrollTop = logBody.scrollHeight; });

        const clearBtn = document.createElement('button');
        clearBtn.textContent = 'Clear';
        clearBtn.style.cssText = 'padding:6px 14px;background:var(--status-danger);color:var(--text-on-dark);border:none;border-radius:4px;font-size:14px;';
        clearBtn.addEventListener('click', () => { DiagLog.clear(); logBody.innerHTML = '<div style="padding:20px;color:var(--text-muted)">Log cleared</div>'; });

        const closeBtn = document.createElement('button');
        closeBtn.textContent = 'Close';
        closeBtn.style.cssText = 'padding:6px 14px;background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border);border-radius:4px;font-size:14px;';
        closeBtn.addEventListener('click', () => overlay.remove());

        btns.appendChild(refreshBtn);
        btns.appendChild(clearBtn);
        btns.appendChild(closeBtn);
        header.appendChild(btns);
        overlay.appendChild(header);

        // GPS status summary
        const summary = document.createElement('div');
        summary.style.cssText = 'padding:8px 16px;background:var(--bg-surface);border-bottom:1px solid var(--border);font-size:13px;flex-shrink:0;font-family:monospace;';
        const sit = this.stratuxClient?.situation;
        const src = this.gpsSource?.label ?? this.gpsSource?.source ?? '?';
        const cfgSrc = this.gpsSource?._configuredSource ?? '?';
        const stxConnected = this.stratuxClient?._connected ? 'YES' : 'NO';
        const fixQ = sit?.gps_fix_quality ?? 'null';
        const lat = sit?.lat?.toFixed(4) ?? 'null';
        const lon = sit?.lon?.toFixed(4) ?? 'null';
        const sats = sit?.gps_sats ?? 'null';
        const acc = sit?._accuracy != null ? `${Math.round(sit._accuracy)}m` : 'n/a';
        summary.innerHTML = [
            `<b>GPS Source:</b> ${src} (configured: ${cfgSrc}) | <b>Stratux connected:</b> ${stxConnected} | <b>Stratux IP:</b> ${this.stratuxClient?.ip || '?'}`,
            `<b>Fix quality:</b> ${fixQ} | <b>Lat:</b> ${lat} | <b>Lon:</b> ${lon} | <b>Sats:</b> ${sats} | <b>Accuracy:</b> ${acc}`,
            `<b>Geolocation API:</b> ${'geolocation' in navigator ? 'available' : 'NOT available'} | <b>watchId:</b> ${this.gpsSource?._watchId ?? 'null'}`,
        ].join('<br>');
        overlay.appendChild(summary);

        const logBody = document.createElement('div');
        logBody.style.cssText = 'flex:1;overflow-y:auto;padding:8px 16px;font-size:12px;font-family:monospace;';

        const CAT_COLORS = { gps: '#44ff44', stratux: '#44aaff', init: '#ffaa44', nasr: '#aa88ff', error: '#ff4444' };
        const renderEntries = () => {
            const entries = DiagLog.entries;
            if (!entries.length) return '<div style="color:var(--text-muted)">No log entries</div>';
            return entries.map(e => {
                const time = e.t.slice(11, 19);
                const color = CAT_COLORS[e.cat] || 'var(--text-secondary)';
                const escStr = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
                const data = e.d ? ` <span style="color:var(--text-muted)">${escStr(typeof e.d === 'object' ? JSON.stringify(e.d) : e.d)}</span>` : '';
                return `<div style="margin:2px 0;line-height:1.5"><span style="color:var(--text-muted)">${time}</span> <span style="color:${color};font-weight:600">[${escStr(e.cat)}]</span> ${escStr(e.msg)}${data}</div>`;
            }).join('');
        };

        logBody.innerHTML = renderEntries();
        overlay.appendChild(logBody);
        document.body.appendChild(overlay);
        logBody.scrollTop = logBody.scrollHeight;
    }

    /** Handle network mode transitions */
    _onModeChanged(mode, previous) {
        // Never connect()/disconnect() the Stratux or engine clients here. Both
        // are connected once in _initCockpit and reconnect on their own forever.
        // Mode is just a periodic HTTP probe: tearing the links down on a mode
        // change (disconnect() also stops their reconnect loops) lost all GPS,
        // traffic and engine data until app restart, and connect() on a link
        // whose sockets were still opening rebuilt them all (field bug 2026-10-02).

        // Trigger immediate internet METAR refresh whenever we gain internet access
        if ((mode === 'internet' || mode === 'home') && previous === 'offline') {
            if (this.vectorLayers) {
                this.vectorLayers._internetFetchedAt = 0;
                this.vectorLayers._scheduleUpdate();
            }
            // Also refresh advisories now that we have connectivity
            this._fetchAdvisories();
        }
    }

    // === Cockpit Init ==========

    async _initCockpit() {
        if (this._cockpitInitialized) {
            if (this.cockpitMap) setTimeout(() => this.cockpitMap.resize(), 100);
            return;
        }
        this._cockpitInitialized = true;

        const primaryView = document.getElementById('primaryView');
        const nasrDb = new NasrDB();
        this._nasrDb = nasrDb;

        // Initialize Stratux client
        this.stratuxClient = new StratuxClient();
        this.stratuxClient.connect();

        // GPS source manager — selectable between internal (Android) and Stratux (Pi)
        this.gpsSource = new GpsSource(this.stratuxClient);
        this.gpsSource.start();

        // Map (fills primaryView inside .map-area)
        this.cockpitMap = new CockpitMap(primaryView, this.stratuxClient);
        this.cockpitMap.init();
        this.cockpitMap.setNasrDB(nasrDb);

        // Position health: why own-ship is (or isn't) trustworthy, in plain words --
        // a banner over the map and the GPS detail panel (tap the GPS badge).
        if (typeof PositionHealthMonitor !== 'undefined') {
            // Created as soon as the map exists, not after the engine monitor: if
            // startup stalls later, the GPS badge must still open the panel. The
            // engine monitor and its GPS bridge are attached when they come up.
            this.positionHealth = new PositionHealthMonitor({
                stratux: this.stratuxClient,
                map: this.cockpitMap,
                gpsSource: this.gpsSource,
                vpn: typeof VpnStatus !== 'undefined' ? VpnStatus : null,
            });
            if (typeof PositionHealthPanel !== 'undefined') {
                this.positionPanel = new PositionHealthPanel(document.getElementById('statusBar'), this.positionHealth, {
                    onGpsSettings: () => this.configEditor?.show(),
                    onFullLog: () => this._showDiagLog(),
                    openVpnSettings: () => VpnStatus.openSettings(),
                    gpsSource: this.gpsSource,
                    // In the page flow: the map's height changes; Leaflet must re-measure.
                    onToggle: () => setTimeout(() => this.cockpitMap?.map?.invalidateSize(), 50),
                });
                this.dom.statusGps?.addEventListener('click', () => this.positionPanel.toggle());
            }
            const mapArea = document.getElementById('mapContainer');
            if (mapArea && typeof PositionHealthBanner !== 'undefined') {
                this.positionBanner = new PositionHealthBanner(mapArea, this.positionHealth, {
                    onOpenDetails: () => this.positionPanel?.show(),
                });
            }
            this.positionHealth.addEventListener('change', () => this._refreshStatusBadges?.());
            this.positionHealth.start();
        }

        // Vector map layers — init synchronously (non-blocking), data loads in background
        if (typeof VectorMapLayers !== 'undefined') {
            this.vectorLayers = new VectorMapLayers(this.cockpitMap.map, nasrDb);
            this.cockpitMap.setVectorLayers(this.vectorLayers);
            this.vectorLayers.init();
            this.cockpitMap.switchBaseLayer('vector');
        }

        // ---- Engine monitoring, flight recording and logbook: before any NASR wait ----
        // None of this needs NASR at startup (the recorder and logbook only look up
        // airports when a flight ends, with timeouts). It used to come after
        // _ensureNasrData, so a NASR import -- 18 MB parse + 98k writes -- or a
        // stuck IndexedDB left the tablet with no engine data, no engine alerts, no
        // sticky-valve check and no recording until it finished, or forever (A4).
        // Keep this order: StickyValve and EnginePanel before EnginePage (it reads
        // window.stickyValve once at construction), EmergencyGlide before EngineML.

        // Engine client (WebSocket to Pi engine monitor)
        this._guard('Engine client', () => {
            const _engCfg = (typeof CockpitConfig !== 'undefined') ? CockpitConfig.raw : {};
            this.engineClient = new EngineClient(
                _engCfg.engineIp       ?? '192.168.10.1',
                _engCfg.engineWsPort   ?? 8082,
                _engCfg.engineHttpPort ?? 8080,
            );
            this.engineClient.connect();
            window.engineClient = this.engineClient;
        });

        // Sticky valve pre-takeoff check (shared/sticky-valve.js), with its verdict
        // banner over the map; the ENG page shows the same banner (window.stickyValve).
        // The monitor loads its spec itself and buffers frames until then: nothing
        // here waits on it.
        this._guard('Sticky-valve check', () => {
            if (typeof StickyValveMonitor !== 'undefined') {
                this.stickyValve = new StickyValveMonitor(this.engineClient, { stratuxClient: this.stratuxClient });
                window.stickyValve = this.stickyValve;
                const mapArea = document.getElementById('mapContainer');
                if (mapArea && typeof StickyValveBanner !== 'undefined') {
                    this.stickyValveBanner = new StickyValveBanner(mapArea, this.stickyValve, 'map');
                }
                // Kept across restarts in the diagnostic log (long-press the version
                // badge); the ML advisory log is in memory only.
                this.stickyValve.addEventListener('finding', (e) => {
                    const f = e.detail;
                    const message = `Sticky valve ${f.level}: ${StickyValveMonitor.describe(f)}`;
                    console.warn(`[StickyValve] ${message}`);
                    DiagLog.log('engine', message, { rule: f.rule, level: f.level, cyl: f.cyl, detail: f.detail });
                    window.engineML?.recordAdvisory?.({
                        type: `sticky_valve_${f.rule}${f.cyl != null ? `_cyl${f.cyl}` : ''}`,
                        message, severity: f.level === 'NO-GO' ? 'warning' : 'caution',
                    });
                });
                this.stickyValve.addEventListener('inflight', (e) => {
                    const message = `Sticky valve ${StickyValveMonitor.describeInflight(e.detail)}`;
                    console.warn(`[StickyValve] ${message}`);
                    DiagLog.log('engine', message, { falling: e.detail.falling, rising: e.detail.rising, deltas: e.detail.deltas, mpDrop: e.detail.mpDrop });
                    window.engineML?.recordAdvisory?.({ type: 'sticky_valve_inflight', message, severity: 'warning' });
                });
                // Ground rules that fired in a run restarted in flight after a data gap:
                // amber advisories, not a NO-GO.
                this.stickyValve.addEventListener('advisory', (e) => {
                    const f = e.detail;
                    const message = `Sticky valve ${StickyValveMonitor.describeAdvisory(f)}`;
                    console.warn(`[StickyValve] ${message}`);
                    DiagLog.log('engine', message, { rule: f.rule, level: f.level, cyl: f.cyl, detail: f.detail, inFlightRestart: true });
                    window.engineML?.recordAdvisory?.({ type: `sticky_valve_inflight_${f.rule}${f.cyl != null ? `_cyl${f.cyl}` : ''}`, message, severity: 'warning' });
                });
                let loggedVerdict = null;
                this.stickyValve.addEventListener('change', (e) => {
                    const { verdict, reason, rulesNotRun } = e.detail;
                    if (verdict === loggedVerdict) return;
                    loggedVerdict = verdict;
                    DiagLog.log('engine', `Sticky valve verdict: ${verdict ?? 'none'}`, { verdict, reason, rulesNotRun });
                });
            }
        });

        // Engine GPS bridge — injects engine GPS when Stratux situation WS is unavailable
        this._guard('Engine GPS bridge', () => {
            if (typeof EngineGpsBridge !== 'undefined') {
                this.engineGpsBridge = new EngineGpsBridge(this.stratuxClient, this.engineClient);
                this.engineGpsBridge.start();
            }
            this.positionHealth?.setSources({ engine: this.engineClient, bridge: this.engineGpsBridge });
        });


        // Engine panel (receives data via WebSocket push)
        this._guard('Engine panel', () => {
            this.enginePanel = new EnginePanel(document.createElement('div'), this.engineClient);
            this.enginePanel.init();
            window.enginePanel = this.enginePanel;
        });

        // Emergency Glide Calculator (must init before EngineML so trigger() is available)
        this._guard('Emergency glide', () => {
            if (typeof EmergencyGlide !== 'undefined') {
                this.emergencyGlide = new EmergencyGlide();
            }
        });

        // Engine ML (anomaly detection + advisories)
        this._guard('Engine ML', () => {
            if (typeof EngineMLBridge !== 'undefined') {
                this.engineML = new EngineMLBridge();
                // Wired up and listening right away, not after init(): the physics rules
                // don't need the plugin, and a plugin initialize() that never settles
                // (model warmup has no timeout) must not take them down with it. ML
                // inference joins in once init() succeeds (_initialized).
                this.engineML.setDisplayElements(
                    document.getElementById('statusML'),
                    document.getElementById('engineAdvisory')
                );
                this.engineML.start(this.engineClient, this.stratuxClient);
                this.engineML.init();
            }
        });

        // Wire flight recording events to ML logging
        window.addEventListener('flightsync:started', () => {
            window.engineML?.startLogging();
        });
        window.addEventListener('flightsync:stopped', () => {
            window.engineML?.stopLogging();
        });

        // Engine overlay (floats on the map). Fed by the engine client itself --
        // it used to refresh only on Stratux situation events, so it froze
        // whenever Stratux GPS did.
        this._guard('Engine overlay', () => {
            if (typeof EngineOverlay !== 'undefined') {
                this.engineOverlay = new EngineOverlay(primaryView, this.engineClient);
            }
        });

        // Engine page (full-screen overlay, accessed via [ENG] button)
        this._guard('ENG page', () => {
            if (typeof EnginePage !== 'undefined') {
                this.enginePage = new EnginePage(document.body, this.enginePanel);
                this.cockpitMap.setEnginePage(this.enginePage);
                // Wire close callback so tab bar returns to map when ✕ is tapped
                this.enginePage.onClose = () => this.tabBar?.selectTab('map');
            }
        });

        // Flight recorder (records engine + GPS to Savvy CSV on device)
        this._guard('Flight recorder', () => {
            if (typeof FlightRecorder !== 'undefined') {
                this.flightRecorder = new FlightRecorder(this.engineClient, this.stratuxClient, nasrDb);
                this.flightRecorder.init();
                // Engine ML counts travel with the recording, so a close-out after a restart keeps them (#188)
                this.flightRecorder.mlCounts = () => window.engineML?.getFlightCounts?.() ?? null;
                window.flightRecorder = this.flightRecorder;
                // Update REC badge from flight recorder
                this.flightRecorder.onStatusChange = (status) => {
                    const recEl = this.dom.statusRec;
                    if (recEl) {
                        if (status.recording) {
                            recEl.textContent = `● REC ${status.rowCount}`;
                            recEl.hidden = false;
                        } else {
                            recEl.hidden = true;
                        }
                    }
                };
                // Also update REC badge every 2s while recording
                setInterval(() => {
                    const recEl = this.dom.statusRec;
                    if (recEl && this.flightRecorder.recording) {
                        recEl.textContent = `● REC ${this.flightRecorder.rowCount}`;
                        recEl.hidden = false;
                    } else if (recEl && !this.flightRecorder.recording) {
                        recEl.hidden = true;
                    }
                }, 2000);
            }
        });

        // Logbook (auto-creates entries from FlightSync)
        this._guard('Logbook', () => {
            if (typeof Logbook !== 'undefined') {
                this.logbook = new Logbook(nasrDb);
                this.cockpitMap.setLogbook(this.logbook);
                // Days since this aircraft's last logged flight, for the sticky-valve
                // check's advisory note (none when unknown). IndexedDB is async and
                // may stall: not awaited, and the monitor applies it whenever it lands.
                if (this.stickyValve && typeof StickyValveMonitor !== 'undefined') {
                    this.logbook.getEntries()
                        .then((entries) => {
                            const tail = (typeof CockpitConfig !== 'undefined') ? CockpitConfig.aircraft('tail') : null;
                            this.stickyValve.setDaysSinceFlight(StickyValveMonitor.daysSinceLastFlight(entries, tail, Date.now(), IfrCurrency.localFlightDate));
                        })
                        .catch((err) => console.warn('[StickyValve] days since flight unavailable:', err));
                }
            }
        });

        // After a restart (the WebView renderer died, or Android ended FlyTab):
        // log it, and carry on or close out the unfinished recording. Needs the
        // recorder and the logbook; not awaited.
        this._recoverAfterRestart();
        // ---- end of engine / recording / logbook ----

        // NASR data import — must complete before plan load so _applyPlan() can stamp type:'APT'
        await this._ensureNasrData(nasrDb);

        // Airport info panel (right-side sliding panel — v5)
        if (typeof AirportPopup !== 'undefined') {
            this.airportPopup = new AirportPopup(this.cockpitMap.map, nasrDb);
            // Init panel inside .map-area so it stays within the map bounds
            const mapAreaEl = document.querySelector('.map-area');
            if (mapAreaEl && this.airportPopup.initPanel) {
                this.airportPopup.initPanel(mapAreaEl);
            }
            this.cockpitMap.setAirportPopup(this.airportPopup);
            this.airportPopup.setGetRouteAirports(() => {
                const wps = this._currentTrip?.waypoints;
                if (!wps?.length) return {};
                return { departure: wps[0], destination: wps[wps.length - 1] };
            });

            this.airportPopup.onDirectTo((apt) => {
                this._directTo(apt);
                this.airportPopup.close();
            });

            if (this.vectorLayers) {
                this.airportPopup.setVectorLayers(this.vectorLayers);
                this.vectorLayers._onInternetMetarsFetched = () => this._updateWeatherAge(this._currentTrip);
                this.vectorLayers.onAirportClick((apt) => {
                    if (typeof _wireTapLastTouchAt !== 'undefined' && Date.now() - _wireTapLastTouchAt < 500) return;
                    if (this.routeTable?.isEditing()) {
                        this.routeTable.addWaypointSmart({ icao: apt.icao, name: apt.name || apt.icao, lat: apt.lat, lon: apt.lon });
                        return;
                    }
                    this.airportPopup.show(apt);
                });

                this.vectorLayers.onNavaidClick((nav) => {
                    if (typeof _wireTapLastTouchAt !== 'undefined' && Date.now() - _wireTapLastTouchAt < 500) return;
                    if (this.routeTable?.isEditing()) {
                        this.routeTable.addWaypointSmart({ icao: nav.id, name: nav.name || nav.id, lat: nav.lat, lon: nav.lon });
                        return;
                    }
                    this.airportPopup.showNavaid(nav);
                });

                this.vectorLayers.onFixClick((fix) => {
                    if (typeof _wireTapLastTouchAt !== 'undefined' && Date.now() - _wireTapLastTouchAt < 500) return;
                    if (this.routeTable?.isEditing()) {
                        this.routeTable.addWaypointSmart({ icao: fix.id, name: fix.id, lat: fix.lat, lon: fix.lon });
                    }
                });

                // Traffic tap fallback — when no aviation marker is hit
                this.vectorLayers._onTrafficTap = (containerPt) => this.cockpitMap._onTrafficTap(containerPt);   // true: a target was hit (airspace popup then skipped)
            }
        }

        // PlanSync — fetches flight plans from flywhere.app
        if (typeof PlanSync !== 'undefined') {
            this.planSync = new PlanSync();
        }

        // PreflightBrief — full-screen preflight brief overlay
        if (typeof PreflightBrief !== 'undefined') {
            this.preflightBrief = new PreflightBrief();
            window.preflightBrief = this.preflightBrief;
        }

        // Fuel overlay (tic mark entry + EDM comparison + priority chain)
        if (typeof FuelOverlay !== 'undefined') {
            this.fuelOverlay = new FuelOverlay(document.body);
            this.cockpitMap.setFuelOverlay(this.fuelOverlay);
            window.addEventListener('fuelstate:changed', () => {
                if (this.routeTable) this.routeTable.refresh();
            });
        }
        if (typeof WbOverlay !== 'undefined') {
            this.wbOverlay = new WbOverlay(document.body);
        }
        // Power by MP / RPM (MORE drawer): MP to set for a % power from altimeter, altitude and OAT, Lycoming
        // curve 13358. No fuel flow, no live data.
        this._guard('Power chart', () => {
            if (typeof PowerChartPanel !== 'undefined' && typeof PowerChart !== 'undefined'
                    && typeof AirspeedLimits !== 'undefined') {
                this.powerChart = new PowerChartPanel(document.body);
            }
        });
        // Vne / Va pill on the map, under the engine box (created above), and the card it
        // opens: TAS-limited Vne as KIAS from altimeter/altitude/OAT, Va for the saved W&B weights.
        this._guard('Vne pill', () => {
            const view = document.getElementById('primaryView');
            if (view && typeof VnePanel !== 'undefined' && typeof VnePill !== 'undefined'
                    && typeof AirspeedLimits !== 'undefined') {
                this.vnePanel = new VnePanel(view);
                this.vnePill = new VnePill(view, this.vnePanel);
            }
        });

        // Synthetic per-tank fuel gauges — mounted inside map-area so position:absolute
        // is relative to the map, not the viewport (avoids overlapping top rail)
        if (typeof FuelTanksDisplay !== 'undefined') {
            const mapArea = document.querySelector('.map-area') || document.body;
            this.fuelTanksDisplay = new FuelTanksDisplay(mapArea);
            this.fuelTanksDisplay.init();
        }

        // Flight sync (monitors capture_v5 recording, syncs CSVs to iPad — legacy)
        if (typeof FlightSync !== 'undefined' && typeof FlightRecorder === 'undefined') {
            this.flightSync = new FlightSync();
            window.flightSync = this.flightSync;
            setInterval(() => {
                if (!this.flightSync) return;
                const engineData = this.enginePanel?.lastData || null;
                this.flightSync.update(engineData);
            }, 2000);
        }

        // Flight Upload panel
        if (typeof FlightUpload !== 'undefined') {
            this.flightUpload = new FlightUpload();
        }

        // Flight Data page (engine plots from recorded CSVs)
        // (guarded: a failure here must not stop the route table and tab bar below)
        if (typeof FlightPlots !== 'undefined') {
            this._guard('Flight Data', () => { this.flightPlots = new FlightPlots(); });
        }

        // Route table (bottom sheet, replaces navlog)
        if (typeof RouteTable !== 'undefined') {
            this.routeTable = new RouteTable(primaryView, this.cockpitMap.map);
            this.routeTable.setNasrDb(nasrDb);
            this.routeTable.onRouteChanged((plan) => {
                this.applyRouteEdit(plan, { fromRouteTable: true });
            });
            this.stratuxClient.addEventListener('stratux:situation', (e) => this._scheduleRouteLive(e.detail));
        }

        // Direct-To (map D→ button; Dana 2026-10-18)
        if (typeof DirectToPanel !== 'undefined') {
            this.directToPanel = new DirectToPanel(this, nasrDb);
            this.cockpitMap.onDirectToTap = () => this.directToPanel.open();
        }

        // TFRs from tfr.faa.gov through the NOTAM proxy: exact areas, altitudes, times.
        // Downloaded on the ground around us and the route, kept for the flight.
        this._guard('TFRs (tfr.faa.gov)', () => {
            if (typeof FaaTfrClient === 'undefined') return;
            this.faaTfr = new FaaTfrClient({
                baseUrl: () => (typeof CockpitConfig !== 'undefined' && CockpitConfig.notamBase) || null,
                points: () => {
                    const pts = [];
                    const sit = this.stratuxClient?.situation;
                    // A position only with a fix: a Stratux without one reports 0,0,
                    // which pulled the box off the US (review 2026-10-29).
                    if (Number.isFinite(sit?.lat) && Number.isFinite(sit?.lon) && sit.lat && sit.lon && sit.gps_fix_quality > 0) pts.push([sit.lat, sit.lon]);
                    else if (this.cockpitMap?.map) { const c = this.cockpitMap.map.getCenter(); pts.push([c.lat, c.lng]); }
                    for (const wp of this.routeTable?._waypoints || []) {
                        if (Number.isFinite(wp?.lat) && Number.isFinite(wp?.lon)) pts.push([wp.lat, wp.lon]);
                    }
                    return pts;
                },
                // In flight (Stratux WiFi) there is no internet: keep what was downloaded.
                canFetch: () => !['flight', 'offline'].includes(this.networkMode?.mode),
            });
            this.cockpitMap.setFaaTfrClient(this.faaTfr);
            if (this.vectorLayers) this.vectorLayers.extraAreasAt = (lat, lon) => this.cockpitMap.tfrAreasAt(lat, lon);
            this.faaTfr.start();
            // Back on the ground with internet: download at once.
            this.networkMode?.addEventListener?.('mode:changed', (e) => {
                if (!['flight', 'offline'].includes(e.detail?.mode)) this.faaTfr.refresh();
            });
            // A route outside the downloaded box: download for it now, not in up to
            // 15 min (until then the NOTAM-text TFRs show, isCurrent() is false).
            window.addEventListener('activeroute:plan', () => {
                this.cockpitMap.redrawFaaTfrs?.();
                this.faaTfr.ensureCovered().catch(() => {});      // refresh() asks only with internet
            });
        });

        // Radio frequency tool (map FREQ button)
        this._guard('Radio frequencies', () => {
            const mapAreaEl = document.querySelector('.map-area');
            if (typeof FreqPanel === 'undefined' || !mapAreaEl) return;
            const getSituation = () => this.stratuxClient?.situation ?? null;
            const callView = typeof RadioCallView === 'undefined' ? null : (el) => {
                const view = new RadioCallView(el, {
                    getSituation,
                    nasrDb,
                    getDestIdent: () => ActiveRoute.getDestWp()?.icao || null,
                    getPhase: () => window.engineML?.lastResult?.phase ?? null,
                    getConfig: () => ({
                        tail: CockpitConfig.aircraft('tail'),
                        type: CockpitConfig.get('radioCalls.aircraftType') || CockpitConfig.aircraft('type'),
                        sayExperimental: CockpitConfig.get('radioCalls.sayExperimental') !== false,
                        sayNovember: CockpitConfig.get('radioCalls.sayNovember') === true,
                    }),
                    onFrequency: (mhz, label) => this.freqPanel.keepFrequency(mhz, label),
                });
                this.stratuxClient?.addEventListener('stratux:situation', (e) => view.noteSituation(e.detail));
                return view;
            };
            this.freqPanel = new FreqPanel(mapAreaEl, { getSituation, callView });
            this.freqPanel.onCurrentChange = (mhz) => this.cockpitMap.setFreqButton(mhz);
            this.cockpitMap.onFreqTap = () => this.freqPanel.toggle();
            this.cockpitMap.setFreqButton(this.freqPanel.current);
        });

        // FIS-B weather client (METARs, TAFs, PIREPs, SIGMETs, winds aloft)
        if (typeof FisbClient !== 'undefined') {
            this.fisbClient = new FisbClient(this.stratuxClient, nasrDb);
            this.fisbClient.start();

            // Wire FIS-B to airport popup for live weather
            if (this.airportPopup) {
                this.airportPopup.setFisbClient(this.fisbClient);
            }

            // Wire FIS-B winds to route table
            if (this.routeTable) {
                this.routeTable.setFisbClient(this.fisbClient);
            }

            // Wire Engine ML to route table status card
            if (this.routeTable && this.engineML) {
                this.routeTable.setEngineML(this.engineML);
            }

            // Wire FIS-B METARs to airport weather colors on map
            if (this.vectorLayers) {
                this.vectorLayers.setFisbClient(this.fisbClient);
            }
        }

        // Wire FIS-B client to map for PIREP overlay
        if (this.fisbClient && this.cockpitMap?.setFisbClient) {
            this.cockpitMap.setFisbClient(this.fisbClient);
        }

        // FIS-B NEXRAD renderer (canvas overlay on map)
        if (typeof FisbNexrad !== 'undefined' && this.fisbClient) {
            this.fisbNexrad = new FisbNexrad(this.fisbClient);
            this.cockpitMap.setFisbNexrad(this.fisbNexrad);

            // Dedicated full-screen CONUS radar page (own map). Drawer entry wired in a later task.
            if (typeof RadarPage !== 'undefined') {
                this.radarPage = new RadarPage(this.fisbNexrad, this.stratuxClient);
            }
        }

        // Convective Intelligence Engine — must be after fisbClient and fisbNexrad are assigned
        if (typeof ConvectiveIntelligenceEngine !== 'undefined' &&
            typeof HRRRPreflightStore !== 'undefined' &&
            this.fisbNexrad && this.fisbClient) {
            const preflightStore = new HRRRPreflightStore();
            this.convectiveEngine = new ConvectiveIntelligenceEngine({
                fisbNexrad: this.fisbNexrad,
                fisbClient: this.fisbClient,
                engineClient: this.engineClient,
                stratuxClient: this.stratuxClient,
                preflightStore,
            });
            if (typeof ConvectiveDisplay !== 'undefined' && typeof ConvectiveAlerts !== 'undefined') {
                const convDisplay = new ConvectiveDisplay(this.cockpitMap?.map);
                const convAlerts  = new ConvectiveAlerts();
                this.convectiveEngine.init(convDisplay, convAlerts);
                if (this.cockpitMap?.map) {
                    convAlerts.mount(this.cockpitMap.map.getContainer());
                }
            }
            this.convectiveEngine.loadPreflight().catch(e => DiagLog.log('convective', `Preflight load error: ${e.message}`));
            if (CockpitConfig.get('convective.enabled')) {
                this.convectiveEngine.setActive(true);
            }
        }

        // Radar loop (animated NEXRAD — uses FIS-B frames)
        if (typeof RadarLoop !== 'undefined') {
            this.radarLoop = new RadarLoop();
            if (this.fisbNexrad) {
                this.radarLoop.setNexrad(this.fisbNexrad);
                this.radarLoop.setFisbRenderer(this.fisbNexrad);
            }
            this.cockpitMap.setRadarLoop(this.radarLoop);
        }

        // FIS-B weather display (PIREPs, SIGMETs, weather strip)
        if (typeof FisbWeatherDisplay !== 'undefined' && this.fisbClient) {
            this.fisbWeather = new FisbWeatherDisplay(this.fisbClient, this.cockpitMap.map);
            this.fisbWeather.init();
            this.cockpitMap.setFisbWeather(this.fisbWeather);
            this._startAdvisoryRefresh();
        }

        // FIS-B Status overlay (reception health, tower list, product grid)
        if (typeof FisbStatus !== 'undefined' && this.fisbClient) {
            this.fisbStatus = new FisbStatus(this.stratuxClient, this.fisbClient);
        }

        // FIS-B Logger — persists weather events to _weather.ndjson alongside engine CSV
        if (typeof FisbLogger !== 'undefined' && this.fisbClient) {
            this.fisbLogger = new FisbLogger(this.fisbClient);
            this.fisbLogger.init();
            // A recording resumed after a restart announced itself (flightsync:started)
            // during startup, before this logger existed: start weather logging now.
            if (this.flightRecorder?.recording) this.fisbLogger._onFlightStart();
        }

        // Lightning strikes (Blitzortung WebSocket)
        if (typeof LightningLayer !== 'undefined') {
            this.lightning = new LightningLayer();
            this.cockpitMap.setLightning(this.lightning);
        }

        // Approach charts (georeferenced plate viewer + map overlay)
        if (typeof ApproachCharts !== 'undefined') {
            this.approachCharts = new ApproachCharts(document.body);
            this.approachCharts.setNasrDb(nasrDb);
            this.approachCharts._loadPromise = this.approachCharts.loadIndex();
            this.approachCharts.setMap(this.cockpitMap.map);
            if (this.airportPopup) {
                this.airportPopup.setApproachCharts(this.approachCharts);
            }
            this.stratuxClient.addEventListener('stratux:situation', (e) => {
                if (!this.approachCharts) return;
                // Same rule as the map marker: nothing on the plate without a 3D fix.
                if (typeof GpsFix !== 'undefined' && GpsFix.has3DFix(e.detail)) {
                    this.approachCharts.updateOwnship(e.detail.lat, e.detail.lon, e.detail.true_course);
                } else {
                    this.approachCharts.updateOwnship(null, null);
                }
            });
            document.addEventListener('cifp:load-procedure', (e) => {
                if (e.detail) this._loadProcedureIntoPlanner(e.detail);
            });
        }


        // IFR clearance (CD phone + CRAFT readback)
        if (typeof IfrClearance !== 'undefined') {
            this.ifrClearance = new IfrClearance(document.body, nasrDb);
            if (this.airportPopup) {
                this.airportPopup.setIfrClearance(this.ifrClearance);
            }
            if (this.cockpitMap) {
                this.cockpitMap.setIfrClearance(this.ifrClearance);
            }
        }

        // Data status (chart cycle verification)
        if (typeof DataStatus !== 'undefined') {
            this.dataStatus = new DataStatus(document.body);
            this.cockpitMap.setDataStatus(this.dataStatus);
        }

        // Checklist
        if (typeof Checklist !== 'undefined') {
            this.checklist = new Checklist(document.body);
            this.cockpitMap.setChecklist(this.checklist);
        }

        // Config editor
        if (typeof ConfigEditor !== 'undefined') {
            this.configEditor = new ConfigEditor(document.body);
            this.cockpitMap.setConfigEditor(this.configEditor);
        }

        // Weather briefing (MOS timeline)
        if (typeof WxBriefing !== 'undefined') {
            const wxCfg = (typeof CockpitConfig !== 'undefined') ? CockpitConfig.raw : {};
            this.wxBriefing = new WxBriefing(nasrDb, wxCfg);
            this.wxBriefing.init();
            document.addEventListener('notam:goto', (e) => {
                const { lat, lon, zoom } = e.detail;
                this.wxBriefing?.hide();
                this.cockpitMap?.map?.flyTo([lat, lon], zoom ?? 9, { animate: true, duration: 0.8 });
            });
        }

        // Track log
        this.trackLog = new TrackLog(this.stratuxClient, this.cockpitMap);
        this.trackLog.init();

        // Build planning adapters. The lib's window namespace lands asynchronously;
        // route-planner-panel.js waits on the 'flytab-planning:ready' event before
        // instantiating the planner.
        this._planningAdapters = await this._buildPlanningAdapters();

        // Route planner panel
        if (typeof RoutePlannerPanel !== 'undefined') {
            this.routePlannerPanel = new RoutePlannerPanel(
                document.getElementById('routePlannerPanel'),
                nasrDb,
                this._planningAdapters,
            );
            this.routePlannerPanel.init();
        }

        // Route Planner (preview): the redesign, beside the current planner
        // (MORE → Route Planner (preview)). Shares the current planner's engine.
        // Without the current planner (it is being replaced) it builds its own engine.
        if (typeof RoutePlannerV2 !== 'undefined') {
            this.routePlannerPreview = new RoutePlannerV2(
                document.getElementById('routePlannerPreview'),
                nasrDb,
                this._planningAdapters,
                this.routePlannerPanel || null,
            );
            this.routePlannerPreview.init();
        }

        // Device status (headless — only shown on demand)
        this.deviceStatus = new DeviceStatus(
            document.createElement('div'), this.stratuxClient, this.enginePanel
        );
        this.deviceStatus.init();

        // ── Power Tradeoff Panel ─────────────────────────────────────────────
        if (typeof PowerTradeoff !== 'undefined') {
            this.powerTradeoff = new PowerTradeoff();
            this.powerTradeoff.init();
        }

        // ── v5 UI: Instrument Strip ──────────────────────────────────────────
        if (typeof InstrumentStrip !== 'undefined') {
            this.instrumentStrip = new InstrumentStrip(this.stratuxClient, this.engineClient);
            if (this.fuelOverlay) this.instrumentStrip.setFuelOverlay(this.fuelOverlay);
            if (this.powerTradeoff) this.instrumentStrip.setPowerTradeoff(this.powerTradeoff);
            if (this.vectorLayers) this.instrumentStrip.setVectorLayers(this.vectorLayers);
            const stripEl = this.instrumentStrip.init();
            // Place instrument strip inside route-table-sheet (after handle) so they stack together
            const rtSheet = document.querySelector('.route-table-sheet');
            const stripContainer = rtSheet || document.getElementById('instrumentStrip');
            if (stripContainer && stripEl) {
                const wrapper = document.getElementById('instrumentStrip');
                if (rtSheet && wrapper) {
                    // Move the instrumentStrip div inside the route-table-sheet
                    rtSheet.appendChild(wrapper);
                }
                wrapper.appendChild(stripEl);
            }
        }

        // ── Everywhere Search ────────────────────────────────────────────────
        if (typeof EverywhereSearch !== 'undefined') {
            this.everywhereSearch = new EverywhereSearch(nasrDb, this.stratuxClient);
            if (this.approachCharts) this.everywhereSearch.setApproachCharts(this.approachCharts);
            if (this.routeTable)     this.everywhereSearch.setRouteTable(this.routeTable);
            if (this.airportPopup)   this.everywhereSearch.setAirportPopup(this.airportPopup);
            if (this.cockpitMap)     this.everywhereSearch.setCockpitMap(this.cockpitMap);
            this.everywhereSearch.setGetActiveTrip(() => this._currentTrip);
        }

        // ── v5 UI: Left Rail ─────────────────────────────────────────────────
        this._buildLeftRail();

        // ── v5 UI: Layer Panel ───────────────────────────────────────────────
        if (typeof LayerPanel !== 'undefined') {
            this.layerPanel = new LayerPanel(
                this.cockpitMap.map,
                this.vectorLayers,
                this.cockpitMap,
                this.trackLog
            );
            this.layerPanel.init();
            this.layerPanel.setGetRouteBbox(() => this._getRouteBbox());
        }

        // ── v5 UI: Tab Bar ───────────────────────────────────────────────────
        if (typeof TabBar !== 'undefined') {
            this.tabBar = new TabBar({
                enginePage: this.enginePage,
                checklist: this.checklist,
                logbook: this.logbook,
                approachCharts: this.approachCharts,
                fuelOverlay: this.fuelOverlay,
                dataStatus: this.dataStatus,
                fisbStatus: this.fisbStatus,
                configEditor: this.configEditor,
                ifrClearance: this.ifrClearance,
                wxBriefing: this.wxBriefing,
                trackLog: this.trackLog,
                airportPopup: this.airportPopup,
                stratuxIp: Settings.stratuxIp,
                planSync: this.planSync,
                radarLoop: this.radarLoop,
                radarPage: this.radarPage,
                flightUpload: this.flightUpload,
                flightPlots: this.flightPlots,
                routeTable: this.routeTable,
                layerPanel: this.layerPanel,
                everywhereSearch: this.everywhereSearch,
                wbOverlay: this.wbOverlay,
                powerChart: this.powerChart,
                fisbWeather: this.fisbWeather,
            });
            this.tabBar.init();
        }

        // Pre-flight data readiness check (auto-triggers if active plan exists)
        if (typeof PreflightCheck !== 'undefined') {
            this.preflightCheck = new PreflightCheck(nasrDb);
            // Expose on window.app so DataStatus "Details" button can reach it
            window.app = this;
            // Delay slightly so cockpit UI settles before the overlay appears
            setTimeout(() => this.preflightCheck.autoTrigger(), 1500);
        }

        // Load active plan
        await this._loadActivePlan();

        // Resize map after layout settles
        setTimeout(() => this.cockpitMap.resize(), 200);
    }

    /** Left rail removed — controls now in tab bar */
    _buildLeftRail() {}

    async _ensureNasrData(nasrDb) {
        // NanoHTTPD (localhost:9090) is the sole local data source.
        // Re-import only if NanoHTTPD has a newer cycle than the DB.
        // Never downgrade: if NanoHTTPD is older than DB, keep DB.
        try {
            await nasrDb.open();
        } catch (err) {
            // Stuck or failed (open() times out): importing would parse ~18 MB only
            // to fail writing it. Carry on without; a restart usually clears it.
            DiagLog.log('error', `NASR database unavailable — ${err?.message || err}; skipping NASR check/import`);
            return;
        }
        try {
            const [localFile, dbCycle, testApt] = await Promise.all([
                fetch('http://localhost:9090/nasr/cycle_info.json', { signal: AbortSignal.timeout(2000) })
                    .then(r => r.ok ? r.json() : null).catch(() => null),
                nasrDb.getCycleInfo().catch(() => null),
                nasrDb.getAirport('KJFK').catch(() => null),
            ]);
            const fileDate   = localFile?.effective_date;
            const dbDate     = dbCycle?.effective_date;
            const fileSuaCnt    = localFile?.sua_count ?? null;
            const dbSuaCnt      = dbCycle?.sua_count ?? null;
            const fileBundleVer = localFile?.bundle_version ?? null;
            const dbBundleVer   = dbCycle?.bundle_version ?? null;
            const dateMatch     = fileDate && fileDate === dbDate;
            const suaMatch      = fileSuaCnt === null || (dbSuaCnt !== null && fileSuaCnt === dbSuaCnt);
            const bundleMatch   = fileBundleVer === null || (dbBundleVer !== null && fileBundleVer <= dbBundleVer);
            if (testApt && dateMatch && suaMatch && bundleMatch) {
                // DB is current - unless this cycle's FAA remarks never got in (an older FlyTab
                // imported the bundle, or the remarks write failed): import once more. Bounded per
                // bundle by NasrDB.REMARKS_MAX_ATTEMPTS, so a persistent failure can't repeat forever.
                if (!(await nasrDb.remarksNeedImport?.(dbCycle))) return;
                DiagLog.log('nasr', 'NASR current but its FAA remarks are not loaded — importing again');
            }
            if (testApt && !fileDate) return;                           // NanoHTTPD not ready; keep DB
            if (testApt && fileDate && dbDate && fileDate < dbDate) return; // NanoHTTPD older than DB; don't downgrade
        } catch { /* fall through to import */ }

        DiagLog.log('nasr', 'NASR DB empty or stale — importing');
        console.log('[FlyTab] NASR DB empty or stale — trying to import...');

        try {
            // Import from NanoHTTPD (the locally synced bundle)
            let bundle;
            try {
                const localResp = await fetch('http://localhost:9090/nasr/bundle.json', {
                    signal: AbortSignal.timeout(60000),
                });
                if (localResp.ok) bundle = await localResp.json();
            } catch { /* local not available */ }
            if (!bundle) {
                // NanoHTTPD unavailable — fall back to home server
                const bases = (typeof CockpitConfig !== 'undefined') ? CockpitConfig.homeBases : [];
                if (!bases.length) throw new Error('No home server configured');

                let resp = null;
                for (const base of bases) {
                    try {
                        resp = await fetch(`${base}/nasr/bundle.json`, {
                            cache: 'no-store',
                            signal: AbortSignal.timeout(60000),
                        });
                        if (resp.ok) break;
                    } catch { resp = null; }
                }
                if (!resp?.ok) throw new Error('Home server not reachable');
                bundle = await resp.json();
            }

            const count = await nasrDb.importNasrBundle(bundle);
            DiagLog.log('nasr', `NASR imported: ${count} records`);
            console.log(`[FlyTab] NASR imported: ${count} records`);
            if (this.vectorLayers) {
                this.vectorLayers._updateDynamicLayers();
            }
            this._updateNasrBadge();
        } catch (err) {
            DiagLog.log('error', 'NASR import failed — data must be synced from home server', err?.message || String(err));
            console.warn('[FlyTab] NASR import failed:', err?.message);
        }
    }

    // === Route Bbox (for Cache Tiles) ==========

    /** Returns bounding box for the current route + ~1° buffer, or null if no plan loaded. */
    _getRouteBbox() {
        const wps = this._currentTrip?.waypoints;
        if (!wps?.length) return null;
        const lats = wps.map(w => w.lat).filter(v => Number.isFinite(v));
        const lons = wps.map(w => w.lon).filter(v => Number.isFinite(v));
        if (!lats.length) return null;
        const PAD = 1.0; // ~60 nm buffer
        const latMin = Math.min(...lats) - PAD;
        const latMax = Math.max(...lats) + PAD;
        const lonMin = Math.min(...lons) - PAD;
        const lonMax = Math.max(...lons) + PAD;
        const dep = wps[0].icao || wps[0].name || '';
        const dest = wps[wps.length - 1].icao || wps[wps.length - 1].name || '';
        const label = dep && dest ? `${dep} → ${dest}` : 'Route';
        return { latMin, latMax, lonMin, lonMax, label, id: 'route', sub: label };
    }

    // === Plan Loading ==========

    async _loadActivePlan() {
        // FlyTab: plans are stored locally — load from localStorage
        // Phase 2 will add Capacitor Filesystem + flywhere.app sync
        try {
            const raw = localStorage.getItem('flypi_active_plan');
            if (raw) {
                await this._applyPlan(JSON.parse(raw));
                DiagLog.log('plan', 'Plan loaded from local storage');
                return;
            }
        } catch { /* no local plan */ }

        // No plan found — show load button
        DiagLog.log('plan', 'No plan found — showing Load Package button');
        const loadBtn = document.getElementById('cockpitLoadBtn');
        if (loadBtn) loadBtn.style.display = '';
    }

    _updateOrientation() {
        document.getElementById('cockpitContainer')
            ?.classList.toggle('landscape', window.innerWidth > window.innerHeight);
    }

    // ── Which route planner (replacing the current one with the new one) ──
    // docs/superpowers/plans/2026-10-16-route-planner-replacement.md, step 2.

    /**
     * 'legacy' (the current planner) or 'new' (the Route Planner that was the
     * preview): what EDIT, a new route, Direct-To, Load procedure, plan sync's
     * Replan and the route table's REV open. cockpit-config.json `routePlanner`
     * (the config editor changes it on the tablet; read each time, no restart).
     */
    routePlannerMode() {
        const v = (typeof CockpitConfig !== 'undefined' && CockpitConfig.get) ? CockpitConfig.get('routePlanner') : null;
        return v === 'new' ? 'new' : 'legacy';
    }

    /** The planner the entry points use (whichever exists if the chosen one doesn't). */
    activeRoutePlanner() {
        if (this.routePlannerMode() === 'new') return this.routePlannerPreview || this.routePlannerPanel || null;
        return this.routePlannerPanel || this.routePlannerPreview || null;
    }

    /** The planner on screen, or null. */
    openRoutePlannerInstance() {
        const c = document.getElementById('cockpitContainer');
        if (!c?.classList.contains('route-editing')) return null;
        return c.classList.contains('route-preview') ? (this.routePlannerPreview || null) : (this.routePlannerPanel || null);
    }

    /** EDIT, a new route (route table), Direct-To, Load procedure: the planner chosen. */
    openRoutePlanner(plan) {
        if (this.activeRoutePlanner() === this.routePlannerPreview && this.routePlannerPreview) {
            return this.openRoutePlannerPreview(plan);
        }
        return this._openLegacyPlanner(plan);
    }

    /**
     * Direct-To from the present position (D→ panel). target: a route
     * waypoint, or any point ({ icao, name, type?, lat, lon }). On a route:
     * routeTable.directTo (a point off the route is inserted as the next
     * waypoint). No route: a two-point route from a present-position point
     * ("PPOS") to the target. Returns { ok, msg }.
     */
    async directTo(target) {
        const pos = this.cockpitMap?.ownPosition?.();
        if (!pos) return { ok: false, msg: 'No GPS position — direct-to needs a fix' };
        const rt = this.routeTable;
        if (!rt) return { ok: false, msg: 'Route table not available' };
        if ((rt._waypoints?.length || 0) >= 2) {
            return rt.directTo(target, pos) ? { ok: true } : { ok: false, msg: 'Direct-To failed — try again' };
        }
        if (!Number.isFinite(target?.lat) || !Number.isFinite(target?.lon)) return { ok: false, msg: 'That point has no position' };
        const id = target.icao || target.name || 'WPT';
        await this.applyRouteEdit({
            name: `Direct ${id}`,
            waypoints: [
                { icao: 'PPOS', name: 'Present position', lat: pos.lat, lon: pos.lon },
                { icao: id, name: target.name || id, lat: target.lat, lon: target.lon, ...(target.type ? { type: target.type } : {}) },
            ],
        });
        // Another apply was running: ours is queued behind it (latest wins).
        for (let t = 0; this._applyingPlan && t < 100; t++) await new Promise((r) => setTimeout(r, 50));
        const wps = rt._waypoints || [];
        if (wps.length < 2 || wps[0].icao !== 'PPOS') return { ok: false, msg: 'Direct-To failed — try again' };
        return rt.directTo(wps[1], pos) ? { ok: true } : { ok: false, msg: 'Direct-To failed — try again' };
    }

    /** Direct-To from the airport popup. The new planner's open is async: set it after. */
    async _directTo(apt) {
        const p = this.activeRoutePlanner();
        const opening = this.openRoutePlanner();
        if (p === this.routePlannerPreview) await opening;
        p?.setDirectTo(apt);
    }

    /**
     * An approach/arrival from the charts: into the planner on screen, or open the
     * one chosen first (open loads the plan, which would replace the fixes).
     */
    async _loadProcedureIntoPlanner(detail) {
        let p = this.openRoutePlannerInstance();
        if (!p) {
            p = this.activeRoutePlanner();
            if (!p) return;
            const opening = this.openRoutePlanner();
            if (p === this.routePlannerPreview) await opening;
        }
        p.insertApproach(detail);
        this.approachCharts?.hide();
    }

    /**
     * Plan sync → Replan with current winds. Current planner: as before (a hidden
     * recompute). New planner: open it with the plan -- open loads the current
     * winds and checks the route; the pilot sees it and decides to Apply.
     */
    async replanWithCurrentWinds(plan) {
        const p = this.activeRoutePlanner();
        if (!p) return;
        if (p === this.routePlannerPreview) { await this.openRoutePlannerPreview(plan); return; }
        await p.open(plan);
        await p._onRecomputeTap();
    }

    _openLegacyPlanner(plan) {
        // From the preview (Direct-To, MORE): close it properly -- its sheet,
        // a question waiting, its map hold -- not just hide it (review, 2026-10-16).
        if (document.getElementById('cockpitContainer')?.classList.contains('route-preview')) {
            this.routePlannerPreview?.close();
            this.cockpitMap?.releaseFollowHold?.();
        }
        document.getElementById('cockpitContainer')?.classList.remove('route-preview');
        document.getElementById('cockpitContainer')?.classList.add('route-editing');
        document.body.classList.add('route-editing-mode');
        this._updateOrientation();
        const opening = this.routePlannerPanel?.open(plan || this._currentTrip);
        setTimeout(() => this.cockpitMap?.map?.invalidateSize(), 300);
        return opening;
    }

    /**
     * The route table's REV: reverse the active route and apply it, through the
     * route planner (legs and winds recomputed) without opening it.
     */
    async reverseActiveRoute() {
        const trip = this._currentTrip;
        const planner = this.activeRoutePlanner();
        if (!trip?.waypoints || trip.waypoints.length < 2 || !planner) {
            this.showToast('No route to reverse');
            return;
        }
        // A route change still being applied: reversing the old one now would
        // race it (2026-10-15 review, L5).
        if (this._reversingRoute || this._applyingPlan || this._pendingPlanEdit) {
            this.showToast('Route still updating — tap REV again in a moment');
            return;
        }
        this._reversingRoute = true;
        this.showToast('Reversing route…');
        try {
            // Success is announced by the planner ("Route reversed … UNDO").
            const r = await planner.reverseAndApply(trip);
            if (!r || r.error) this.showToast(`Could not reverse the route${r?.error ? ': ' + r.error : ''}`);
        } catch (err) {
            DiagLog.log('error', `reverseActiveRoute: ${err?.message || err}`);
            this.showToast('Could not reverse the route');
        } finally {
            this._reversingRoute = false;
        }
    }

    /** MORE → Route Planner (preview): the redesigned planner, same route and settings. */
    openRoutePlannerPreview(plan) {
        if (!this.routePlannerPreview) return Promise.resolve(this._openLegacyPlanner(plan));
        // The current planner was open: close it (an Apply of its own still
        // running would otherwise end by closing this one).
        const c = document.getElementById('cockpitContainer');
        if (c?.classList.contains('route-editing') && !c.classList.contains('route-preview')) this.routePlannerPanel?.close();
        document.getElementById('cockpitContainer')?.classList.add('route-editing', 'route-preview');
        document.body.classList.add('route-editing-mode');
        this._updateOrientation();
        setTimeout(() => this.cockpitMap?.map?.invalidateSize(), 300);
        return this.routePlannerPreview.open(plan || this._currentTrip);
    }

    /**
     * The clearance copied into the CLR pad -- C (clearance limit) and R (route)
     * -- as the route in the Route Planner (preview), to check and Apply.
     */
    async routeFromClearance() {
        // A second tap while the first is loading interleaved the two (review, 2026-10-16).
        if (this._loadingClearance) return false;
        const v = (id) => (document.getElementById(id)?.value || '').trim().toUpperCase();
        const limit = v('clr-c');
        const route = v('clr-r');
        if (!limit && !route) { this.showToast('No clearance in the CLR pad yet'); return false; }
        if (!this.routePlannerPreview) return false;
        this._loadingClearance = true;
        try {
            if (!document.getElementById('cockpitContainer')?.classList.contains('route-preview')) {
                await this.openRoutePlannerPreview(this._currentTrip);
            }
            await this.routePlannerPreview.loadClearance({ limit, route });
            return true;
        } finally {
            this._loadingClearance = false;
        }
    }

    closeRoutePlanner() {
        const preview = document.getElementById('cockpitContainer')?.classList.contains('route-preview');
        document.getElementById('cockpitContainer')?.classList.remove('route-editing', 'route-preview', 'landscape');
        document.body.classList.remove('route-editing-mode');
        this.routeTable?.refreshIfStale();      // the sheet is shown again (PR B review #7)
        if (preview) this.routePlannerPreview?.close();
        this.routePlannerPanel?.close();
        this.cockpitMap?.releaseFollowHold?.();   // a bubble tap held own-ship follow
        setTimeout(() => this.cockpitMap?.map?.invalidateSize(), 300);
    }

    async applyRouteEdit(plan, { fromRouteTable = false } = {}) {
        if (!plan) return;
        plan.edited_at = new Date().toISOString();

        // Latest-wins guard: if a plan apply is already in progress, store the latest
        // request and return — the running loop will pick it up when done.
        // #74: a plan sitting in _pendingPlanEdit right now was itself never applied —
        // it is about to be silently replaced by this one. routePlannerPanel's own
        // local state (updated synchronously in _doApply(), independent of whether
        // its plan actually made it through this queue) can disagree with routeTable
        // during exactly this window. Not fixed here — a breadcrumb for whoever next
        // has to debug a report of the table and panel briefly disagreeing.
        if (this._pendingPlanEdit) {
            const dropped = this._pendingPlanEdit.plan?.waypoints?.length ?? '?';
            const incoming = plan.waypoints?.length ?? '?';
            if (typeof DiagLog !== 'undefined') {
                DiagLog.log('route', `applyRouteEdit: dropping queued edit (${dropped} wp) for a newer one (${incoming} wp) — #74 latest-wins race`);
            }
        }
        this._pendingPlanEdit = { plan, opts: { fromRouteTable } };
        if (this._applyingPlan) return;

        this._applyingPlan = true;
        try {
            while (this._pendingPlanEdit) {
                const { plan: p, opts: o } = this._pendingPlanEdit;
                this._pendingPlanEdit = null;
                await this._applyPlan(p, { skipRouteTable: o.fromRouteTable });
            }
        } finally {
            this._applyingPlan = false;
        }
    }

    async _applyPlan(plan, { skipRouteTable = false } = {}) {
        if (!plan) return;

        // Normalize waypoints from route or legs
        let wps = plan.waypoints || [];
        if (wps.length === 0 && plan.flight_plan) {
            const fp = plan.flight_plan;
            // Build from route array (ICAO strings)
            if (fp.route?.length) {
                wps = fp.route.map(icao => ({ icao, name: icao }));
            } else if (fp.legs?.length) {
                // Build from legs: departure + all "to" waypoints
                const ids = [fp.legs[0].from, ...fp.legs.map(l => l.to)].filter(Boolean);
                wps = ids.map(icao => ({ icao, name: icao }));
            }
            // Map leg performance data onto waypoints by matching leg.to → wp.icao
            // (positional mapping breaks if any waypoint fails to resolve and gets filtered out)
            if (fp.legs?.length && wps.length > 0) {
                const legByDest = {};
                for (const leg of fp.legs) {
                    if (leg.to) legByDest[leg.to.toUpperCase()] = leg;
                }
                for (const wp of wps) {
                    const leg = legByDest[wp.icao?.toUpperCase()];
                    if (!leg) continue;
                    wp.alt = leg.altitude || fp.altitude;
                    wp.gs = leg.gsKt;
                    wp.tas = leg.tasKt;
                    // Preserve full segments array for route table phase computation
                    wp._segments = leg.segments || [];
                    // Wind
                    if (leg.windDir != null && leg.windSpd != null) {
                        wp.wind = { dir: leg.windDir, spd: leg.windSpd };
                    }
                    // Engine data from cruise segment (for backwards compat)
                    const cruiseSeg = (leg.segments || []).find(s => s.phase === 'CRZ')
                                   || (leg.segments || [])[leg.segments?.length - 1];
                    if (cruiseSeg) {
                        wp.rpm = cruiseSeg.rpm;
                        wp.mp = cruiseSeg.mp;
                        wp.percent_power = cruiseSeg.percent_power;
                        wp.gph = wp.gph || cruiseSeg.gph;
                    }
                }
            }
        }

        // Resolve lat/lon and elev_ft from NASR database (airports → navaids → fixes).
        // Always look up elev_ft even when lat/lon already exist — cockpit-edited plans
        // may have coordinates but no field elevation, which is needed for CLB/DES segments.
        // Parallelized with Promise.all + 5-second timeout guard. On timeout the app
        // continues with existing waypoint coords — route is still rendered, just without
        // freshly-resolved elevations or type stamps.
        if (this._nasrDb) {
            const nasr = this._nasrDb;
            const resolveAll = Promise.all(wps.map(async (wp) => {
                if (!wp.icao) return;
                try {
                    // Always check airport first to set type='APT' — even if coords are
                    // already resolved, the type may be missing on pre-existing waypoints.
                    const apt = await nasr.getAirport(wp.icao);
                    if (apt) {
                        if (!Number.isFinite(wp.lat)) wp.lat = apt.lat;
                        if (!Number.isFinite(wp.lon)) wp.lon = apt.lon;
                        wp.elev_ft = wp.elev_ft ?? apt.elev_ft ?? null;
                        wp.name = wp.name || apt.name;
                        wp.type = 'APT'; // authoritative — NASR confirmed this is an airport
                    } else if (!Number.isFinite(wp.lat) || !Number.isFinite(wp.lon)) {
                        // Coords missing or non-finite — try navaid then fix in local NASR
                        let found = await nasr.getNavaid(wp.icao);
                        if (!found) found = await nasr.getFix(wp.icao);
                        if (found) {
                            if (!Number.isFinite(wp.lat)) wp.lat = found.lat;
                            if (!Number.isFinite(wp.lon)) wp.lon = found.lon;
                            wp.elev_ft = wp.elev_ft ?? found.elev_ft ?? null;
                            wp.name = wp.name || found.name;
                        } else {
                            // Last resort: try AWC navaid API (handles navaids/fixes not in local NASR bundle)
                            try {
                                const awcResp = await fetch(`https://aviationweather.gov/api/data/navaid?ids=${encodeURIComponent(wp.icao)}&format=json`,
                                    { signal: AbortSignal.timeout(5000) });
                                if (awcResp.ok) {
                                    const awcData = await awcResp.json();
                                    const awcNav = Array.isArray(awcData) ? awcData[0] : awcData;
                                    if (Number.isFinite(awcNav?.lat) && Number.isFinite(awcNav?.lon)) {
                                        wp.lat = awcNav.lat;
                                        wp.lon = awcNav.lon;
                                        wp.elev_ft = awcNav.elev ?? null;
                                        wp.name = wp.name || awcNav.name || wp.icao;
                                        console.log(`_applyPlan: resolved "${wp.icao}" via AWC navaid API`);
                                    } else {
                                        console.warn(`_applyPlan: could not resolve waypoint "${wp.icao}" (not in NASR or AWC)`);
                                    }
                                }
                            } catch { /* offline or timeout — waypoint will be filtered */ }
                        }
                    }
                } catch { /* NASR not ready yet */ }
            }));
            const timeout = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('NASR lookup timeout after 5s')), 5000)
            );
            try {
                await Promise.race([resolveAll, timeout]);
            } catch (err) {
                DiagLog.log('error', `_applyPlan: ${err.message}`);
                // Continue with whatever coords are already on the waypoints
            }
        }

        // Filter out unresolved waypoints so the route polyline doesn't break
        const _wpsBeforeFilter = wps;
        wps = wps.filter(w => Number.isFinite(w.lat) && Number.isFinite(w.lon));

        // Warn if any waypoints were dropped (unresolved)
        const droppedCount = _wpsBeforeFilter.length - wps.length;
        if (droppedCount > 0) {
            const resolvedIcaos = new Set(wps.map(w => w.icao));
            const dropped = _wpsBeforeFilter
                .filter(w => !resolvedIcaos.has(w.icao))
                .map(w => w.icao)
                .join(', ');
            this.showToast(`⚠ ${droppedCount} waypoint${droppedCount > 1 ? 's' : ''} not found: ${dropped}`);
        }

        // trip — normalized top-level plan object with resolved waypoints
        const normalized = { ...plan, waypoints: wps };
        this._currentTrip = normalized;
        this._shownFuelStopOverlays = new Set(); // reset on new plan — stops may differ

        // Sync embedded aircraft profile to Pi config (merge, don't overwrite Pi-only fields)
        if (plan.aircraft && plan.aircraft.id) {
            this._syncAircraftToPi(plan.aircraft);
        }

        // Hide load button once a plan is loaded
        const loadBtn = document.getElementById('cockpitLoadBtn');
        if (loadBtn) loadBtn.style.display = 'none';

        // Persist route bbox for cache.html
        const bbox = this._getRouteBbox();
        if (bbox) localStorage.setItem('flypi_route_bbox', JSON.stringify(bbox));
        else localStorage.removeItem('flypi_route_bbox');
        const routeBtn = document.getElementById('lpRouteCacheBtn');
        const routeSub = document.getElementById('lpRouteCacheSub');
        if (routeBtn) routeBtn.disabled = !bbox;
        if (routeSub && bbox) routeSub.textContent = `${bbox.label} +60 nm buffer`;

        // Update components (filter out waypoints with no coordinates)
        if (this.instrumentStrip) this.instrumentStrip.setActivePlan(normalized);
        if (this.routeTable && !skipRouteTable) this.routeTable.loadPlan(normalized);
        if (this.cockpitMap && wps.length >= 2) this.cockpitMap.setRoute(wps);
        // routePlannerPanel syncs via open() when the pilot explicitly opens it;
        // no live-sync needed while the panel is closed.

        // #74 sanity check: while the panel IS open, its own _route pills and
        // routeTable's just-resolved waypoints describe the same trip and should
        // agree in count. Not a hard invariant — a pill can legitimately resolve to
        // a different count than routeTable's post-NASR list (an id that failed to
        // resolve, dropped by the filter above) — so this only logs, it never blocks
        // or alters anything. A persistent mismatch here is the state-drift class of
        // bug this issue describes; a one-off is more likely a normal resolution
        // difference. AWY pills are metadata on the following fix, not their own
        // waypoint, so they're excluded to match how _pillsToWaypoints() counts.
        const onScreen = this.openRoutePlannerInstance();
        if (onScreen) {
            const panelCount = onScreen._route.filter(p => p.type !== 'awy').length;
            const tableCount = normalized.waypoints.length;
            if (panelCount !== tableCount && typeof DiagLog !== 'undefined') {
                DiagLog.log('route', `#74 state check: routePlannerPanel shows ${panelCount} waypoints, routeTable resolved ${tableCount}`);
            }
        }

        if (this.approachCharts) {
            const icaoList = wps.map(wp => wp.icao).filter(Boolean);
            this.approachCharts.setRouteAirports(icaoList);
        }

        // Update FIS-B weather strip and status page with route airports
        if (this.fisbWeather || this.fisbStatus) {
            const icaoList = wps.map(wp => wp.icao).filter(Boolean);
            if (this.fisbWeather) this.fisbWeather.setRouteAirports(icaoList);
            if (this.fisbStatus) this.fisbStatus.setRouteAirports(icaoList);
        }


        if (this.ifrClearance) {
            this.ifrClearance._flightPlan = normalized;
        }

        if (this.wxBriefing) {
            this.wxBriefing.setFlightPlan(normalized);
        }

        if (this.convectiveEngine && normalized?.waypoints) {
            this.convectiveEngine.setRoute(normalized.waypoints);
        }

        this._updateWeatherAge(plan);

        // Save the resolved plan (with lat/lon stamped on all waypoints) to localStorage.
        // This replaces the pre-resolution save in applyRouteEdit so a round-trip load
        // does not need to re-resolve NASR (faster boot, survives offline/timeout).
        try { localStorage.setItem('flypi_active_plan', JSON.stringify(normalized)); } catch {}

        // Seed IndexedDB weather cache from plan's weather_cache so airport popups can look it up
        const wc = plan.weather_cache || plan.weather;
        if (wc?.metars && this._nasrDb) {
            for (const [icao, metar] of Object.entries(wc.metars)) {
                this._nasrDb.putWeather(icao, {
                    metar,
                    taf: wc.tafs?.[icao] || null,
                    fetched_at: metar.fetched_at || wc.fetched_at,
                    source: 'plan',
                }).catch(() => {});
            }

            // Color airport markers from plan weather (visible airports already on map)
            if (this.vectorLayers) {
                this.vectorLayers.refreshWeatherColors(wc.metars);
            }
        }
    }

    _updateWeatherAge(plan) {
        const wc = plan?.weather_cache || plan?.weather;
        const planMs = wc?.fetched_at ? new Date(wc.fetched_at).getTime() : 0;
        const internetMs = this.vectorLayers?._internetFetchedAt || 0;
        const mostRecentMs = Math.max(planMs, internetMs);
        if (!mostRecentMs) return;

        const age = Date.now() - mostRecentMs;
        const ageMin = Math.round(age / 60000);
        let ageStr, className;

        if (ageMin < 60) {
            ageStr = `WX ${ageMin}m`;
            className = 'wx-fresh';
        } else if (ageMin < 180) {
            ageStr = `WX ${Math.round(ageMin / 60)}h`;
            className = 'wx-aging';
        } else {
            ageStr = `WX ${Math.round(ageMin / 60)}h old`;
            className = 'wx-stale';
        }

        this.dom.statusWeather.textContent = ageStr;
        this.dom.statusWeather.className = `status-item ${className}`;
    }

    // === Wake Lock ==========

    // One lock at most. Requests can overlap (return to FlyTab + flight start):
    // an older lock is released when a newer one arrives, and a release that
    // comes while a request is pending wins, so the screen really can time out.
    async _acquireWakeLock() {
        if (!('wakeLock' in navigator)) return;
        this._wakeLockWanted = true;
        try {
            const lock = await navigator.wakeLock.request('screen');
            if (!this._wakeLockWanted) { lock.release().catch(() => {}); return; }
            const old = this._wakeLock;
            this._wakeLock = lock;
            if (old && old !== lock) old.release().catch(() => {});
        } catch { /* denied or not supported — silently ignore */ }
    }

    _releaseWakeLock() {
        this._wakeLockWanted = false;
        if (this._wakeLock) {
            this._wakeLock.release().catch(() => {});
            this._wakeLock = null;
        }
    }

    // === Thermal Monitor ==========

    _initThermalMonitor() {
        if (typeof ThermalMonitor === 'undefined') return;
        this.thermalMonitor = new ThermalMonitor();
        const badge = document.getElementById('statusThermal');
        if (badge) this.thermalMonitor.start(badge);

        // Hot tablet (surface >= 50 °C): on the ground, let the screen time out so
        // it can cool. Never during a flight (recording: engine start until 60 s
        // after shutdown): a dark screen gets FlyTab paused -- no engine alerts, no
        // recording (A5). The warning says what to do in each case.
        this._thermalHot = false;
        this._thermalWakeLockReleased = false;
        this.thermalMonitor.isInFlight = () => !!this.flightRecorder?.recording;
        const origUpdate = this.thermalMonitor._updateWarning.bind(this.thermalMonitor);
        this.thermalMonitor._updateWarning = (data) => {
            this._thermalHot = data.surfaceTemp >= 50;
            origUpdate(data);
            this._applyThermalWakeLock();
        };
        // A flight starting or ending changes the answer before the next 30 s poll.
        const refresh = () => {
            const d = this.thermalMonitor.lastData;
            if (d) this.thermalMonitor._updateWarning(d);
            else this._applyThermalWakeLock();
        };
        window.addEventListener('flightsync:started', refresh);
        window.addEventListener('flightsync:stopped', refresh);
    }

    _applyThermalWakeLock() {
        const inFlight = !!this.flightRecorder?.recording;
        const release = this._thermalHot && !inFlight;
        if (release && !this._thermalWakeLockReleased) {
            this._releaseWakeLock();
            this._thermalWakeLockReleased = true;
            DiagLog.log('thermal', 'Wake lock released — tablet hot on the ground, screen can turn off');
        } else if (!release && this._thermalWakeLockReleased) {
            this._acquireWakeLock();
            this._thermalWakeLockReleased = false;
            DiagLog.log('thermal', this._thermalHot
                ? 'Wake lock re-acquired — flight started, screen kept on although hot'
                : 'Wake lock re-acquired — tablet cooled');
        }
    }

    // === Clock ==========

    _startClock() {
        // Create local time element if the HTML doesn't have it yet
        if (!this.dom.statusTimeLocal && this.dom.statusTime) {
            const el = document.createElement('span');
            el.id = 'statusTimeLocal';
            el.className = 'status-item status-time-local';
            this.dom.statusTime.insertAdjacentElement('afterend', el);
            this.dom.statusTimeLocal = el;
        }

        const updateClock = () => {
            const now = new Date();
            if (this.dom.statusTime)
                this.dom.statusTime.textContent = now.toISOString().slice(11, 16) + 'Z';
            if (this.dom.statusTimeLocal) {
                const hh = String(now.getHours()).padStart(2, '0');
                const mm = String(now.getMinutes()).padStart(2, '0');
                this.dom.statusTimeLocal.textContent = hh + ':' + mm + 'L';
            }
        };
        updateClock();
        this._clockInterval = setInterval(updateClock, 10000);
        window.addEventListener('beforeunload', () => {
            clearInterval(this._clockInterval);
            if (this.fisbLogger) { this.fisbLogger.destroy(); this.fisbLogger = null; }
        });
    }

    // === Aircraft Config Sync ==========

    /**
     * Map Supabase aircraft profile to Pi format and merge with existing config.
     * Preserves Pi-only fields (V-speeds, phase power, DMMS) that Supabase doesn't have.
     */
    async _syncAircraftToPi(profile) {
        try {
            // Fetch existing Pi config to preserve Pi-only fields
            // FlyTab: read existing config from local storage
            let existing = {};
            try {
                const cached = localStorage.getItem('flypi_cfg_aircraft_config_json');
                if (cached) existing = JSON.parse(cached);
            } catch { /* no existing config */ }

            const existingPerf = existing.performance || {};

            // Map Supabase fields to Pi format, merge with existing
            // Supabase performance JSONB → Pi performance fields
            const supaPerf = profile.performance || {};
            const merged = {
                ...existing,
                id: profile.id,
                tail: profile.tail_number || existing.tail,
                type: profile.type_code || existing.type,
                engine_type: profile.engine_type || existing.engine_type,
                engine_model: profile.engine_model || existing.engine_model,
                synced_from_supabase_at: new Date().toISOString(),
                performance: {
                    ...existingPerf,
                    cruise_speed_kt: profile.cruise_ias ?? existingPerf.cruise_speed_kt,
                    cruise_gph: profile.fuel_burn_gph ?? existingPerf.cruise_gph,
                    fuel_capacity_gal: profile.fuel?.capacity_gal ?? existingPerf.fuel_capacity_gal,
                    // V-speeds, climb, descent, power from Supabase performance JSONB
                    ...(supaPerf.vs0_kt != null && { vs0_kt: supaPerf.vs0_kt }),
                    ...(supaPerf.vs1_kt != null && { vs1_kt: supaPerf.vs1_kt }),
                    ...(supaPerf.vfe_kt != null && { vfe_kt: supaPerf.vfe_kt }),
                    ...(supaPerf.vno_kt != null && { vno_kt: supaPerf.vno_kt }),
                    ...(supaPerf.vne_kt != null && { vne_kt: supaPerf.vne_kt }),
                    ...(supaPerf.cruise_pwr_pct != null && { cruise_pwr_pct: supaPerf.cruise_pwr_pct }),
                    ...(supaPerf.cruise_rpm != null && { cruise_rpm: supaPerf.cruise_rpm }),
                    ...(supaPerf.cruise_mp != null && { cruise_mp: supaPerf.cruise_mp }),
                    ...(supaPerf.max_hp != null && { max_hp: supaPerf.max_hp }),
                    ...(supaPerf.climb_speed_kt != null && { climb_speed_kt: supaPerf.climb_speed_kt }),
                    ...(supaPerf.climb_fpm != null && { climb_fpm: supaPerf.climb_fpm }),
                    ...(supaPerf.climb_gph != null && { climb_gph: supaPerf.climb_gph }),
                    ...(supaPerf.climb_pwr_pct != null && { climb_pwr_pct: supaPerf.climb_pwr_pct }),
                    ...(supaPerf.climb_rpm != null && { climb_rpm: supaPerf.climb_rpm }),
                    ...(supaPerf.climb_mp != null && { climb_mp: supaPerf.climb_mp }),
                    ...(supaPerf.descent_speed_kt != null && { descent_speed_kt: supaPerf.descent_speed_kt }),
                    ...(supaPerf.descent_fpm != null && { descent_fpm: supaPerf.descent_fpm }),
                    ...(supaPerf.descent_gph != null && { descent_gph: supaPerf.descent_gph }),
                    ...(supaPerf.descent_pwr_pct != null && { descent_pwr_pct: supaPerf.descent_pwr_pct }),
                    ...(supaPerf.descent_rpm != null && { descent_rpm: supaPerf.descent_rpm }),
                    ...(supaPerf.descent_mp != null && { descent_mp: supaPerf.descent_mp }),
                    ...(supaPerf.pattern_speed_kt != null && { pattern_speed_kt: supaPerf.pattern_speed_kt }),
                    ...(supaPerf.approach_speed_kt != null && { approach_speed_kt: supaPerf.approach_speed_kt }),
                    ...(supaPerf.dmms_factor != null && { dmms_factor: supaPerf.dmms_factor }),
                    ...(supaPerf.min_runway_ft != null && { min_runway_ft: supaPerf.min_runway_ft }),
                },
            };

            // FlyTab: save merged config to localStorage
            try {
                localStorage.setItem('flypi_cfg_aircraft_config_json', JSON.stringify(merged));
            } catch { /* storage full */ }

            // Refresh in-memory config, with the pilot's Configuration overrides
            // (flypi_user_aircraft) on top, as CockpitConfig.load() applies them --
            // without them a plan sync silently reverted every saved aircraft setting
            // (Instrument Approach Speed, cruise/climb/descent burn ...) until restart.
            // _deepMerge, not _mergeUserOverrides: that also rewrites the stored
            // override diffed against its base, and this base is the synced config,
            // not the bundle -- a saved value equal to flywhere's would be deleted.
            if (typeof CockpitConfig !== 'undefined') {
                let user = null;
                try { user = JSON.parse(localStorage.getItem('flypi_user_aircraft') || 'null'); } catch { /* corrupt: ignore */ }
                CockpitConfig._aircraft = (user && typeof user === 'object' && !Array.isArray(user))
                    ? CockpitConfig._deepMerge(merged, user)
                    : merged;
            }
        } catch (err) {
            console.warn('Aircraft config merge failed:', err);
        }
    }

    // === GPS & FIS-B Status ==========

    _startDeviceStatusMonitor() {
        const update = () => {
            const connected = this.stratuxClient?.connected;
            const stale = this.stratuxClient?.stale;
            // Only use situation/deviceStatus when Stratux is live — never show
            // stale last-session values as if they were current data.
            // ...and only a FRESH situation: the traffic WS reopening clears stale
            // (StratuxClient._setConnected) while .situation is still the old fix.
            const raw = (connected && !stale) ? this.stratuxClient?.situation : null;
            const sit = raw && (typeof raw.timestamp !== 'number' || Date.now() - raw.timestamp < 3000) ? raw : null;
            const status = connected ? this.stratuxClient?.deviceStatus : null;

            // GPS: green if fix (quality >= 1), amber if engine bridge active, show solution type + source
            if (this.dom.statusGps) {
                const bridgeActive = this.engineGpsBridge?.active === true;
                const src = bridgeActive ? 'ENG'
                    : (this.gpsSource?.label ?? (this.gpsSource?.source === 'internal' ? 'INT' : 'STX'));
                const q = sit?.gps_fix_quality ?? 0;
                // A real solution only (GpsFix): dead reckoning (6) is an estimate,
                // not a fix -- the map hides own-ship for it, so the badge can't be green.
                const gpsOk = !bridgeActive && (typeof GpsFix !== 'undefined' ? GpsFix.has3DFix(sit) : q >= 1);
                this.dom.statusGps.classList.toggle('active', gpsOk);
                this.dom.statusGps.classList.toggle('active-degraded', bridgeActive);
                if (gpsOk) {
                    const sats = sit.gps_sats != null ? `${sit.gps_sats}sv` : '';
                    const sol = GPS_SOLUTION_LABELS[q] || 'FIX';
                    const acc = sit._accuracy != null ? `±${Math.round(sit._accuracy)}m` : '';
                    this.dom.statusGps.textContent = `${src} ${sol} ${sats || acc}`.trim();
                } else if (bridgeActive) {
                    this.dom.statusGps.textContent = 'ENG GPS';
                } else if (this.cockpitMap?.ownshipHeld) {
                    // Own-ship shown dimmed at its last fix while position isn't arriving.
                    this.dom.statusGps.textContent = `${src} GPS STALE`;
                } else if (q === 6) {
                    this.dom.statusGps.textContent = `${src} DEAD RECKONING`;
                } else {
                    this.dom.statusGps.textContent = `${src} GPS`;
                }
            }

            // "Use the home Stratux" (this session only): always shown while on, so
            // it can't go unnoticed before departure; after a fallback it says so.
            if (this.dom.statusHomeStx) {
                const hm = this.stratuxClient?.homeMode ?? 'off';
                this.dom.statusHomeStx.hidden = hm === 'off';
                this.dom.statusHomeStx.textContent = hm === 'fallback'
                    ? `HOME STX OFF → ${String(Settings.stratuxIp).split('.').slice(-2).join('.')}`
                    : 'HOME STX';
            }

            // FIS-B: green while FIS-B is being received (FisbClient.isReceiving):
            // FlyTab got FIS-B in the last 2 min, or a fresh Stratux /getTowers has a
            // ground station heard in the last minute.
            if (this.dom.statusFisb) {
                const receiving = (typeof FisbClient !== 'undefined') && FisbClient.isReceiving({
                    now: Date.now(),
                    lastRxAt: this.fisbClient?.lastRxAt ?? 0,
                    connected: !!connected,
                    towers: this.stratuxClient?.towerData,
                    towersAt: this.stratuxClient?.towerDataAt ?? 0,
                });
                this.dom.statusFisb.classList.toggle('active', receiving);
                if (receiving && this.fisbClient) {
                    const mc = this.fisbClient.metarCount;
                    const tc = this.fisbClient.tafCount;
                    this.dom.statusFisb.textContent = `FIS-B ${mc}M ${tc}T`;
                } else if (receiving) {
                    const metars = status.UAT_METAR_total || 0;
                    this.dom.statusFisb.textContent = `FIS-B ${metars}`;
                } else {
                    this.dom.statusFisb.textContent = 'FIS-B';
                }
            }

            // Pi contract mismatch (#113) — discoverable but easy to ignore is the
            // point: a badge, not a modal. This is a preflight problem, not an
            // in-flight one. Engine data keeps displaying either way; see the
            // matching banner on the ENG page for the full detail + what to do.
            if (this.dom.statusPiContract) {
                const old = !!this.engineClient?.piContractOld;
                this.dom.statusPiContract.hidden = !old;
                if (old) {
                    const piV = this.engineClient.piVersion || '?';
                    this.dom.statusPiContract.textContent = `PI v${piV}`;
                    this.dom.statusPiContract.title = `Pi contract ${this.engineClient.piContract} < required ${EngineClient.MIN_PI_CONTRACT}. Run: bash deploy-pi.sh`;
                }
            }
        };
        update();
        this._deviceStatusInterval = setInterval(update, 5000);
        // Position health changes (hold start/end) refresh the badge at once rather
        // than at the next 5 s tick, so badge and banner agree.
        this._refreshStatusBadges = update;
    }

    // === Connectivity Monitor ==========

    _startConnectivityMonitor() {
        const el = this.dom.statusSync;
        if (!el) return;

        // On startup: detect if page was served from cache (transferSize=0 means no bytes from network)
        const navEntry = performance.getEntriesByType('navigation')[0];
        this._servedFromCache = navEntry ? navEntry.transferSize === 0 : false;
        this._updateVersionBadge();

        // FlyTab: use NetworkMode for connectivity detection instead of polling Pi
        let wasConnected = null;
        const check = async () => {
            // Check if we have any network via NetworkMode (already running)
            const mode = this.networkMode?.mode ?? 'offline';
            this._piConnected = (mode === 'flight' || mode === 'home');
            const hasNetwork = mode !== 'offline';

            if (wasConnected !== hasNetwork) {
                DiagLog.log('net', `Network mode: ${mode}`);
                wasConnected = hasNetwork;
                this._updateVersionBadge();
            }
            el.textContent = mode === 'flight' ? 'FLT' :
                             mode === 'home' ? 'HOME' :
                             mode === 'internet' ? 'NET' : 'OFFL';
            // Only show active (green) when Pi/Stratux is reachable — not for generic internet
            el.classList.toggle('active', mode === 'flight' || mode === 'home');
            el.classList.toggle('status-sync-internet', mode === 'internet');
        };

        // On online/offline events, re-probe and show NetworkMode's answer. Never
        // force OFFL from the browser flag: Android fires 'offline' when it decides
        // the Stratux WiFi has no internet — i.e. while we are connected in flight.
        const recheck = () => {
            check();
            this.networkMode?.detect?.().then(check, check);
        };
        window.addEventListener('online',  () => { DiagLog.log('net', 'Browser online event');  recheck(); });
        window.addEventListener('offline', () => { DiagLog.log('net', 'Browser offline event'); recheck(); });

        check();
        this._connectivityInterval = setInterval(check, 10000);
    }

    _updateVersionBadge() {
        const el = document.getElementById('statusVersion');
        if (!el) return;
        if (this._piConnected) {
            el.textContent = FLYTAB_VERSION + ' LIVE';
            el.className = 'status-item status-version version-live';
        } else {
            el.textContent = FLYTAB_VERSION;
            el.className = 'status-item status-version';
        }
    }

    async _uploadDiagnostics() {
        // FlyTab: diagnostics stored locally only — no Pi upload
        // Phase 3 will add post-flight sync to home computer
        try {
            const entries = DiagLog.entries;
            if (!entries.length) return;
            // Store in localStorage for now
            try {
                localStorage.setItem('flytab_diag_latest', JSON.stringify({
                    uploaded_at: new Date().toISOString(),
                    app_version: FLYTAB_VERSION,
                    entries,
                }));
            } catch { /* storage full */ }
        } catch (err) {
            DiagLog.log('error', 'Diag save failed', err?.message);
        }
    }

    /** Delete Weather Cache entries fetched more than 30 h ago (see init). */
    async _pruneWeatherCache() {
        try {
            const n = await this._nasrDb?.clearOldWeather(30 * 3600 * 1000);
            if (n) DiagLog.log('info', `Weather cache: ${n} entries older than 30 h removed`);
        } catch (err) {
            DiagLog.log('error', `Weather cache prune failed: ${err?.message || err}`);
        }
    }

    // === NASR Age Badge ==========

    /**
     * The FAA data badge: the most urgent of NASR (what the app has loaded),
     * CIFP, approach plates and A/FD (what the tablet recorded at sync), each
     * expiring at the 0901Z changeover (FaaCurrency). It covered NASR only and
     * read "NASR 0d" all of expiry day (round 2 review, 2026-10-17). Refreshed
     * every 10 minutes: an app left running crossed expiry showing days left.
     */
    async _updateNasrBadge() {
        const el = this.dom.statusNasr;
        if (!el || !this._nasrDb) return;
        if (!this._faaBadgeTimer && typeof setInterval === 'function' && this.constructor === FlyTabApp) {
            this._faaBadgeTimer = setInterval(() => this._updateNasrBadge(), 10 * 60 * 1000);
        }

        try {
            const cycleInfo = await this._nasrDb.getCycleInfo();
            const products = FaaCurrency.products(FaaCurrency.deviceManifest(), cycleInfo, Date.now());
            const { text, cls } = FaaCurrency.badge(products);
            el.textContent = text;
            el.className = `status-item status-nasr ${cls}`;
            el.title = products.map(p => `${p.label}: ${FaaCurrency.describe(p)}`).join('\n');
        } catch {
            el.textContent = 'FAA ??';
            el.className = 'status-item status-nasr nasr-expired';
        }
    }

    // === Alerts ==========

    showAlert(message, severity = 'blue', duration = null) {
        const banner = document.createElement('div');
        banner.className = `alert-banner alert-${severity}`;
        banner.textContent = message;
        banner.addEventListener('click', () => banner.remove());
        document.body.appendChild(banner);

        if (duration || severity === 'blue') {
            setTimeout(() => banner.remove(), duration || 10000);
        }
    }

    /**
     * Load cached advisories immediately, then schedule 5-minute refresh.
     * _fetchAdvisories() is also called by _onModeChanged when coming back online.
     */
    _startAdvisoryRefresh() {
        if (typeof WeatherClient === 'undefined') return;
        this._advisoryClient = new WeatherClient(null);

        // Serve stale cache instantly (works offline)
        const cached = this._advisoryClient.loadCachedAdvisories();
        if (cached) {
            this.fisbWeather?.injectAdvisories(cached.sigmets, cached.airmets);
        }

        this._fetchAdvisories();
        setInterval(() => this._fetchAdvisories(), 5 * 60000);
    }

    /** Fetch fresh SIGMETs/AIRMETs from the internet and inject into the weather display. */
    async _fetchAdvisories() {
        if (!this.fisbWeather || !this._advisoryClient) return;
        try {
            const fresh = await this._advisoryClient.fetchAndCacheAdvisories();
            this.fisbWeather.injectAdvisories(fresh.sigmets, fresh.airmets);
        } catch (e) {
            console.warn(`[Advisory] Fetch failed: ${e.message}`);
        }
    }

    // === Fuel Stop Proximity ==========

    /** Check if the aircraft is within 10nm of any fuel stop waypoint. */
    _checkFuelStopProximity(situation) {
        if (!situation || !this._currentTrip?.waypoints) return;
        const lat = situation.lat;
        const lon = situation.lon;
        if (!lat || !lon) return;

        const wps = this._currentTrip.waypoints;
        for (let i = 1; i < wps.length - 1; i++) {
            const wp = wps[i];
            // Use the same fuel-stop determination as route-table.js (isFuelStop) —
            // not a raw wp.type==='APT' check, which fired for ANY intermediate
            // airport waypoint (e.g. one used only as a routing point) and ignored
            // the pilot's explicit "No, not a fuel stop" override (wp.is_fuel_stop).
            if (!isFuelStop(wp, i, wps)) continue;
            if (!wp.lat || !wp.lon) continue;
            const key = `${wp.icao || wp.name}_${i}`;
            if (this._shownFuelStopOverlays.has(key)) continue;
            const dist = NasrDB.haversineNm(lat, lon, wp.lat, wp.lon);
            if (dist <= 10) {
                this._shownFuelStopOverlays.add(key);
                this._showFuelStopOverlay(wp);
                break; // one overlay at a time
            }
        }
    }

    /**
     * Show the full-screen fuel stop overlay.
     * @param {object} wp - The fuel stop waypoint (from this._currentTrip.waypoints)
     */
    _showFuelStopOverlay(wp) {
        // Tear down any prior, still-open instance's window listener + poll interval
        // before replacing its DOM — without this, a second fuel-stop waypoint
        // reached while a prior instance is still open (un-dismissed) leaks the old
        // instance's 'fueltankstate:changed' listener and checkClosed interval for
        // the rest of the session.
        this._fuelStopOverlayCleanup?.();
        this._fuelStopOverlayCleanup = null;
        document.getElementById('fuelStopOverlay')?.remove();

        // Route table computes _flights and per-waypoint fuel data during updateLive().
        // _flightIndex on a fuel stop waypoint = index of the Flight departing from it.
        const flights    = this.routeTable?._flights || [];
        const nextFlight = flights[wp._flightIndex ?? 1];
        const prevFlight = nextFlight ? flights[nextFlight.index - 1] : null;

        const fuelCap  = CockpitConfig.aircraft('performance.fuel_capacity_gal') ?? 50;
        const fuelAtStop = (wp._fuelRem != null && wp._fuelRem > 0) ? wp._fuelRem : null;

        const icao    = wp.icao || wp.name || '?';
        const aptName = (wp.name && wp.name !== icao) ? wp.name : null;

        const hasPreset = wp.fuel_add_gal != null;
        const presetGal = hasPreset ? (wp._fuelAdded ?? wp.fuel_add_gal) : null;

        const fmtEte = (min) => FlyTabApp.fmtEteHm(min);
        const fmtDist = (nm) => (nm != null ? `${nm}` : '\u2014');

        const nextDest  = nextFlight?.dest  ?? '\u2014';
        const nextDistS = fmtDist(nextFlight?._totDist);
        const nextEteS  = fmtEte(nextFlight?._totEte);
        const nextFuelS = nextFlight?._totFuel != null ? nextFlight._totFuel.toFixed(1) : '\u2014';
        const nextNum   = nextFlight ? nextFlight.index + 1 : 2;

        const fillToGal = (fuelAtStop != null && hasPreset)
            ? (fuelAtStop + presetGal).toFixed(1)
            : fuelCap.toFixed(1);

        const cellStyle = 'text-align:center;';
        const valStyle  = 'font-size:22px;font-weight:700;color:var(--instrument-value);';
        const lblStyle  = 'font-size:11px;color:var(--text-label);margin-top:2px;';

        const flightCard = (f, label) => `
            <div style="background:var(--bg-surface);border-radius:8px;padding:12px;margin-bottom:12px;">
                <div style="font-size:12px;color:var(--text-label);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">${label}</div>
                <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">
                    <div style="${cellStyle}"><div style="${valStyle}">${fmtDist(f._totDist)}</div><div style="${lblStyle}">nm</div></div>
                    <div style="${cellStyle}"><div style="${valStyle}">${fmtEte(f._totEte)}</div><div style="${lblStyle}">ETE</div></div>
                    <div style="${cellStyle}"><div style="${valStyle}">${f._totFuel.toFixed(1)}</div><div style="${lblStyle}">gal est</div></div>
                </div>
            </div>`;

        const overlay = document.createElement('div');
        overlay.id = 'fuelStopOverlay';
        overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:9998;background:var(--bg-primary);display:flex;flex-direction:column;overflow-y:auto;';

        overlay.innerHTML = `
            <div style="padding:16px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:12px;background:var(--bg-surface);flex-shrink:0;">
                <span style="font-size:28px;">\u26fd</span>
                <div style="flex:1;">
                    <div style="font-size:20px;font-weight:700;color:var(--text-primary);">Fuel Stop \u2014 ${icao}</div>
                    ${aptName ? `<div style="font-size:14px;color:var(--text-secondary);">${aptName}</div>` : ''}
                </div>
                <button id="fso-close-btn" style="min-width:44px;min-height:44px;background:none;border:none;font-size:24px;color:var(--text-secondary);cursor:pointer;padding:8px;">\u2715</button>
            </div>
            <div style="padding:16px;flex:1;">
                ${prevFlight ? flightCard(prevFlight, `Flight ${prevFlight.index + 1} \u2014 ${prevFlight.dep} \u2192 ${prevFlight.dest}`) : ''}
                <div style="background:var(--bg-surface);border-radius:8px;padding:12px;margin-bottom:12px;">
                    <div style="font-size:12px;color:var(--text-label);text-transform:uppercase;letter-spacing:0.05em;margin-bottom:8px;">Fuel</div>
                    ${hasPreset
                        ? `<div style="font-size:14px;color:var(--text-secondary);margin-bottom:8px;">Planned refuel: ~${presetGal.toFixed(1)}\u2009gal (fill to ~${fillToGal}\u2009gal) \u2014 measure actual tic marks below</div>`
                        : ''
                    }
                    <div id="fso-measure-status" style="font-size:14px;color:var(--color-danger);font-weight:700;margin-bottom:8px;">Not yet measured</div>
                    <button id="fso-measure-btn"
                        style="width:100%;min-height:var(--touch-min, 56px);padding:12px;background:var(--accent);color:var(--text-on-dark);border:none;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer;">
                        \u270f Measure &amp; Record Fuel
                    </button>
                </div>
                ${nextFlight ? flightCard(nextFlight, `Flight ${nextNum} \u2014 ${icao} \u2192 ${nextDest}`) : ''}
                <button id="fso-continue-btn"
                    style="width:100%;padding:16px;background:var(--accent);color:var(--text-on-dark);border:none;border-radius:8px;font-size:18px;font-weight:700;cursor:pointer;margin-top:4px;">
                    Start Flight ${nextNum} \u2014 Continue to ${nextDest}
                </button>
            </div>
        `;

        document.body.appendChild(overlay);

        // ✕ dismisses for this occurrence only — it must NOT clear the proximity
        // guard. _checkFuelStopProximity runs on ~every GPS situation update and
        // the aircraft stays within the 10nm radius for minutes; re-arming the
        // guard here caused the very next update to immediately re-show the
        // overlay, which read to the pilot as an unclosable screen.
        overlay.querySelector('#fso-close-btn').addEventListener('click', () => {
            this._fuelStopOverlayCleanup?.();
            this._fuelStopOverlayCleanup = null;
            overlay.remove();
        });

        const overlayShownAt = Date.now();
        const measureStatusEl = overlay.querySelector('#fso-measure-status');
        const refreshMeasureStatus = () => {
            const state = (typeof FuelTankState !== 'undefined') ? FuelTankState.getState() : null;
            const measuredSinceOpen = state?.initialized_at &&
                new Date(state.initialized_at).getTime() >= overlayShownAt;
            if (measuredSinceOpen) {
                measureStatusEl.textContent = `Measured: ${(state.left_gal + state.right_gal).toFixed(1)} gal`;
                measureStatusEl.style.color = 'var(--color-success)';
            } else {
                measureStatusEl.textContent = 'Not yet measured';
                measureStatusEl.style.color = 'var(--color-danger)';
            }
            return measuredSinceOpen;
        };
        refreshMeasureStatus();
        const onTankStateChanged = () => refreshMeasureStatus();
        window.addEventListener('fueltankstate:changed', onTankStateChanged);

        // checkClosedInterval is captured by reference so the cleanup function below
        // always clears whichever interval is currently outstanding (or none, if the
        // measure button was never tapped / the poll already finished naturally).
        let checkClosedInterval = null;
        this._fuelStopOverlayCleanup = () => {
            window.removeEventListener('fueltankstate:changed', onTankStateChanged);
            if (checkClosedInterval != null) {
                clearInterval(checkClosedInterval);
                checkClosedInterval = null;
            }
        };

        overlay.querySelector('#fso-measure-btn').addEventListener('click', () => {
            // Fail safe: if fuelOverlay isn't available, do nothing rather than hiding
            // #fuelStopOverlay and then throwing on .show() — that would leave the
            // pilot stuck on a blank/invisible screen with no way back short of an
            // app restart, in a safety-critical fuel workflow.
            if (typeof this.fuelOverlay === 'undefined' || !this.fuelOverlay) return;

            // Hide (not remove) so #fuelStopOverlay's state/listeners survive while
            // fuel-overlay.js's full-screen Fuel Entry UI is on top — both are
            // position:fixed, and fuel-overlay.js's z-index (9000) is below this
            // overlay's (9998), so it would otherwise render invisibly underneath.
            overlay.style.display = 'none';
            // requireFreshTics: this is the in-flight fuel-stop door. fuel-overlay.js's
            // show() restores the PREVIOUS (departure) measurement into the tic fields,
            // and both of its write paths — APPLY TIC MEASUREMENT and RECORD FUEL STOP —
            // call FuelTankState.init(), which re-stamps initialized_at. That timestamp is
            // the ONLY thing refreshMeasureStatus() above compares against overlayShownAt,
            // so an untouched restored reading would flip this overlay's gate to
            // "Measured: <departure gallons>" with nothing measured. With the flag set,
            // both paths refuse a reading the pilot did not enter or confirm this session.
            // The preflight call sites (tab-bar.js MORE → Fuel Entry, instrument-strip.js)
            // deliberately pass nothing and keep the permissive re-apply behaviour.
            this.fuelOverlay.show({ requireFreshTics: true });
            checkClosedInterval = setInterval(() => {
                if (!this.fuelOverlay.visible) {
                    clearInterval(checkClosedInterval);
                    checkClosedInterval = null;
                    if (document.body.contains(overlay)) {
                        overlay.style.display = 'flex';
                        refreshMeasureStatus();
                    }
                }
            }, 300);
        });

        overlay.querySelector('#fso-continue-btn').addEventListener('click', () => {
            if (!refreshMeasureStatus()) {
                measureStatusEl.textContent = 'Measure fuel before continuing';
                return;
            }
            this._fuelStopOverlayCleanup?.();
            this._fuelStopOverlayCleanup = null;
            overlay.remove();
            this.showToast(`Flight ${nextNum} active \u2014 ${nextDest} ${nextDistS}nm`);
        });
    }

    /**
     * Tear down the fuel-stop proximity overlay, if open. This is a raw
     * document.body overlay (not a tracked TabBar component), so TabBar calls
     * this on every tab switch \u2014 otherwise the overlay silently persists on
     * top of whatever page the pilot navigates to, blocking it entirely.
     */
    closeFuelStopOverlay() {
        this._fuelStopOverlayCleanup?.();
        this._fuelStopOverlayCleanup = null;
        document.getElementById('fuelStopOverlay')?.remove();
    }

    // === Toast Notifications ==========

    /**
     * What happened to the previous run, in the diagnostic log and one toast:
     * WebView renderer deaths recorded natively (MainActivity.handleRendererGone,
     * via AppHealth), and what became of an unfinished recording
     * (FlightRecorder.recoverUnfinished). 2026-10-14: a renderer crash in flight
     * took FlyTab down and split the recording.
     */
    async _recoverAfterRestart() {
        const health = window.Capacitor?.Plugins?.AppHealth;
        const takeEvents = async () => {
            if (!health?.takeRendererEvents) return [];
            try { return (await health.takeRendererEvents())?.events || []; }
            catch (err) { DiagLog.log('error', `AppHealth: ${err?.message || err}`); return []; }
        };
        const recover = async () => {
            if (!this.flightRecorder) return null;
            try { return await this.flightRecorder.recoverUnfinished(); }
            catch (err) { DiagLog.log('error', `Recording recovery failed: ${err?.message || err}`); return null; }
        };
        const [events, recovery] = await Promise.all([takeEvents(), recover()]);
        for (const e of events) DiagLog.log('error', FlyTabApp.describeRendererEvent(e), { priority: e.priority });
        const msg = FlyTabApp.restartMessage(events[events.length - 1] || null, recovery);
        if (msg) this.showToast(msg);
    }

    /** Minutes → "Hh Mm" (thin space) or "Mm"; '—' for null. The total is rounded
     *  first, so 119.6 min is "2h 0m" (floor/round on the parts showed "1h 60m"). */
    static fmtEteHm(min) {
        if (min == null) return '\u2014';
        return FuelEngine.formatHm(min, 'min', 'hThinM');
    }

    /** One AppHealth renderer event, for the diagnostic log. */
    static describeRendererEvent(e) {
        const t = new Date(e.at), p = (n) => String(n).padStart(2, '0');
        const when = `${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
        const what = e.didCrash ? 'crashed' : 'was closed by Android';
        const then = {
            RESTART: 'FlyTab restarted itself',
            CLOSE_IN_BACKGROUND: 'FlyTab was in the background and closed',
            GIVE_UP: 'FlyTab stopped restarting itself (repeated crashes)',
        }[e.action] || `action ${e.action}`;
        return `WebView renderer ${what} at ${when} — ${then}`;
    }

    /** The pilot's toast after a restart, or '' when there's nothing to say. */
    static restartMessage(lastEvent, recovery) {
        const parts = [];
        if (lastEvent) {
            const t = new Date(lastEvent.at), p = (n) => String(n).padStart(2, '0');
            const when = `${p(t.getHours())}:${p(t.getMinutes())}`;
            const what = lastEvent.didCrash ? 'crashed' : 'was closed by Android';
            parts.push({
                RESTART: `FlyTab restarted itself after its display engine ${what} at ${when}.`,
                GIVE_UP: `FlyTab's display engine kept crashing (last at ${when}), so FlyTab stopped restarting itself.`,
            }[lastEvent.action] || `FlyTab's display engine ${what} at ${when}, so FlyTab closed.`);
        }
        if (recovery === 'resumed') parts.push('Recording resumed.');
        if (recovery === 'closed') parts.push('The previous recording was closed out; its logbook entry follows.');
        return parts.join(' ');
    }

    showToast(message, actions = []) {
        // The default only covers undefined: flight-upload passes (msg, null, 4000),
        // and null.map threw, so those toasts never showed.
        actions = Array.isArray(actions) ? actions : [];
        const existing = document.querySelector('.toast');
        if (existing) existing.remove();

        // Message and labels as text, not HTML: messages carry network text (SFTP server
        // errors, report text). No caller passes markup (checked 2026-11-01).
        const toast = document.createElement('div');
        toast.className = 'toast';
        toast.innerHTML = `
            <span></span>
            <div class="toast-actions">
                ${actions.map((a, i) => `<button class="toast-btn btn-primary" data-action="${i}"></button>`).join('')}
                <button class="toast-btn" data-action="dismiss">✕</button>
            </div>
        `;
        toast.querySelector('span').textContent = String(message ?? '');
        actions.forEach((a, i) => { toast.querySelector(`[data-action="${i}"]`).textContent = String(a.label ?? ''); });

        actions.forEach((action, i) => {
            const btn = toast.querySelector(`[data-action="${i}"]`);
            if (btn) btn.addEventListener('click', () => {
                action.action();
                toast.remove();
            });
        });
        toast.querySelector('[data-action="dismiss"]').addEventListener('click', () => toast.remove());

        document.body.appendChild(toast);
        return toast;
    }
}

// Route table live updates: at most one per this many ms (PR B / B3).
FlyTabApp.ROUTE_LIVE_MS = 1000;

// === Initialize on DOM ready ==========

const app = new FlyTabApp();
window.app = app;
window.DiagLog = DiagLog;
document.addEventListener('DOMContentLoaded', () => {
    app.init().catch(err => {
        console.error('[FlyTab] Init failed:', err);
        DiagLog.log('error', 'Init failed', err?.message || String(err));
        const view = document.getElementById('cockpitView');
        if (view) {
            view.style.display = 'flex';
            view.style.alignItems = 'center';
            view.style.justifyContent = 'center';
            view.style.flexDirection = 'column';
            view.style.padding = '40px 24px';
            view.style.color = 'var(--status-danger)';
            view.innerHTML = `
                <div style="font-size:22px;font-weight:700;margin-bottom:12px;">FlyTab — Init Error</div>
                <div style="font-size:14px;color:var(--text-secondary);max-width:320px;text-align:center;margin-bottom:20px;">${err?.message || String(err)}</div>
                <div style="font-size:13px;color:var(--text-muted);max-width:320px;text-align:center;margin-bottom:24px;">Diagnostic log available in console: <code>DiagLog.entries</code></div>
                <button onclick="location.reload()" style="padding:12px 28px;background:var(--bg-surface);color:var(--text-primary);border:1px solid var(--border);border-radius:8px;font-size:16px;cursor:pointer;">Reload</button>`;
        }
    });
});
