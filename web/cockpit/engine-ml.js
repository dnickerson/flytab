/**
 * FlyTab — Engine ML Bridge
 * Feeds engine data from EngineClient into the EngineML Capacitor plugin
 * at 1Hz, displays anomaly status and advisories on the engine panel/page.
 */

class EngineMLBridge {
    /** EngineML's fuel_remaining for "fuel on board unknown". EngineAdvisor.java reads
     *  any value < 0 as unknown and skips the route advisory; 0 is a real (empty)
     *  figure, so unknown must never be sent as 0. */
    static FUEL_UNKNOWN = -1;

    /** FuelState.measuredGallons() gallons (a real 0.0 included), or FUEL_UNKNOWN (-1)
     *  when nothing is measured (null: nothing tracked / capacity default only), the
     *  tracked figure is stale (UNCONFIRMED, reads high) or not finite. */
    static _measuredFuelGal() {
        try {
            const m = (typeof FuelState !== 'undefined' && typeof FuelState.measuredGallons === 'function')
                ? FuelState.measuredGallons() : null;
            return (m && !m.stale && Number.isFinite(m.gallons) && m.gallons >= 0)
                ? m.gallons : EngineMLBridge.FUEL_UNKNOWN;
        } catch (_) { return EngineMLBridge.FUEL_UNKNOWN; }
    }

    /** Samples further apart than this are not compared (frames come at 1 Hz, or every 2 s on HTTP fallback). */
    static MAX_SAMPLE_GAP_MS = 5000;

    // ML:ALERT needs a pattern anomalous for most of the last ALERT_WINDOW_SEC seconds
    // (2026-12-08; rule in _noteScore). One vote per wall-clock second; seconds with no
    // score count neither way.
    static ALERT_WINDOW_SEC = 30;
    static ALERT_MIN_SEC = 20;      // the oldest anomalous second must be this old (+1): anomalous for 20 s
    static ALERT_MIN_VOTES = 10;    // at least this many anomalous seconds (a 2 s HTTP-polled feed has 15 in 30 s)

    // Short badge labels for the model's feature names (anomaly_v2_metadata.json feature_cols).
    static FEATURE_LABELS = {
        'RPM': 'RPM', 'EGT 1': 'EGT1', 'EGT 2': 'EGT2', 'EGT 3': 'EGT3', 'EGT 4': 'EGT4',
        'CHT 1': 'CHT1', 'CHT 2': 'CHT2', 'CHT 3': 'CHT3', 'CHT 4': 'CHT4',
        'Oil Temp': 'OIL T', 'Oil Pressure': 'OIL P', 'Fuel Flow': 'FF',
    };

    /** Feature names left out of the ML score (MORE -> Configuration -> Engine ML). */
    static _excludedFeatures() {
        try {
            return (typeof Settings !== 'undefined' && Settings.mlExcludeOilPressure) ? ['Oil Pressure'] : [];
        } catch (_) { return []; }
    }

    constructor() {
        this._plugin = window.Capacitor?.Plugins?.EngineML;
        this._initialized = false;
        this._delegate = null;
        this._lastResult = null;
        this._advisoryEl = null;
        this._badgeEl = null;

        // Post-flight logging
        this._log = [];           // 1Hz ring buffer, max 10800 entries (3 hours)
        this._logMaxLen = 10800;
        this._logStartTime = null;
        this._logActive = false;

        // Multi-layer anomaly detection (Scenario 5)
        this._prevSample = null;              // previous engine sample for delta checks
        this._lastSampleAt = 0;               // Date.now() of the last current EDM sample
        this._lastDataCount = null;           // Pi data_count of that sample (one per EDM row)
        this._baseline = {};                  // rolling parameter averages
        this._baselineWindow = [];            // last 60 samples for baseline computation
        this._baselineWindowMax = 60;
        // Initial value before the first _onEngineData sample ever arrives (e.g. no
        // engine connection yet). 'cruise' matches the safe-default convention used
        // everywhere else in this file (see the fallback at line ~297 and
        // EngineMLPlugin.java's own call.getString("phase", "cruise")) — 'ground'
        // was a stale leftover from the pre-12-phase taxonomy and isn't a trained
        // phase (anomaly_v2_metadata.json has no threshold for it).
        this._flightPhase = 'cruise';
        // Last phase PhaseDetector.classify() actually produced. Left unset
        // (not pre-seeded to 'cruise') so the 'cruise' fallback in _onEngineData
        // only applies on a genuine cold-start-with-no-GPS-ever case (or when the
        // last computed phase was 'shutdown', which has no trained ML threshold),
        // not a mid-flight transient GPS gap — see Task 15 and its follow-up fix.
        this._lastComputedPhase = undefined;
        this._advisoryLog = [];               // ring buffer, last 20 advisories for debrief
        this._advisoryLogMax = 20;
        this._lastAdvisoryTime = {};          // type → timestamp, for per-type rate-limiting

        // Persistent ML alert (2026-12-08): second → { a: anomalous?, fe: included feature
        // errors of an anomalous second, or null } for the last ALERT_WINDOW_SEC.
        this._anomSeconds = new Map();
        this._alertActive = false;
        this._alertFeature = null;            // feature name with the largest error, while alerting
        this._alertShare = null;              // its share of the included errors, 0..1
        this._alertExcluded = [];             // features the plugin left out of that score

        // Physics rules state — Scenario 6 emergency trigger
        this._physicsAlarm = false; // true when physics rule fired this cycle

        // GPS-based phase smoothing — prevents model phase thrashing on turbulence
        this._altHistory = [];      // circular buffer of MSL altitudes, last 60s
        this._altHistoryMax = 60;
        // Field elevation (MSL) is no longer tracked here — Task 13 deleted this
        // file's own never-reset running-minimum estimator (it locked to leg 1's
        // departure airport and never cleared on a multi-leg day, corrupting the
        // landing-flare AGL guard below on leg 2+). Both consumers now read
        // this._phaseDetector.getFieldElevationFt(), the single reset-aware
        // estimate PhaseDetector already maintains for its own phase classification.
        this._hasLaunched = false;  // true once aircraft has left the ground

        // Long-press state for test mode trigger
        this._lpTimer = null;
        this._lpProgressTimer = null;
        this._lpProgress = 0;

        window.engineML = this;   // expose globally for logbook.js
    }

    /** Initialize the ML engine. Call once after app init. */
    async init() {
        if (!this._plugin) {
            console.log('[EngineML] Plugin not available (browser mode)');
            return;
        }

        try {
            const result = await this._plugin.initialize({});
            this._initialized = result.status === 'ok' || result.status === 'already_initialized';
            this._delegate = result.delegate;
            console.log(`[EngineML] Initialized — delegate: ${this._delegate}`);
            // Update badge now that plugin is ready
            if (this._badgeEl) {
                this._badgeEl.textContent = 'ML:—';
                this._badgeEl.style.color = 'var(--text-muted)';
            }
        } catch (err) {
            console.error('[EngineML] Init failed:', err);
            if (typeof DiagLog !== 'undefined') DiagLog.log('error', `EngineML init failed: ${err?.message || err}`);
        }
    }

    /**
     * Start listening to engine data events.
     * @param {EngineClient} engineClient
     * @param {StratuxClient} stratuxClient — for altitude/speed
     */
    start(engineClient, stratuxClient) {
        this._engineClient = engineClient;
        this._stratuxClient = stratuxClient;
        this._phaseDetectorReady = window.loadPhaseSpec()
            .then((spec) => { this._phaseDetector = new window.PhaseDetector(spec); })
            .catch((err) => {
                // DiagLog has log(), not error(): the old DiagLog?.error?.() call was a
                // silent no-op, so a missing phase spec never reached the log.
                if (typeof DiagLog !== 'undefined') DiagLog.log('error', `EngineML: failed to load phase_spec.json: ${err.message}`);
                this._phaseDetector = null; // _onEngineData falls back to a fixed phase below
            });

        // Always listen for engine data: phase tracking and the Layer 1 physics rules
        // run without the native plugin; ML inference (Layer 2) is skipped when
        // _initialized is false (see _onEngineData).
        engineClient.addEventListener('engine:data', (e) => {
            this._onEngineData(e.detail);
        });
    }

    get lastResult() { return this._lastResult; }
    get delegate() { return this._delegate; }
    get advisoryLog() { return [...this._advisoryLog]; }

    /** Set DOM elements for advisory display */
    setDisplayElements(badgeEl, advisoryEl) {
        this._badgeEl = badgeEl;
        this._advisoryEl = advisoryEl || null;
        if (badgeEl) {
            this._wireLongPress(badgeEl);
            // Show initial state immediately — OFF if plugin unavailable, waiting dash if ready
            badgeEl.textContent = this._initialized ? 'ML:—' : 'ML:OFF';
            badgeEl.style.color = 'var(--text-muted)';
        }
    }

    // ========== Long-press test mode trigger ==========

    _wireLongPress(el) {
        const DURATION = 2000;  // ms
        const TICK = 40;        // ms per progress update

        const start = (e) => {
            // Only primary touch/button
            if (e.type === 'mousedown' && e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            if (typeof DiagLog !== 'undefined') DiagLog.log('ml', `Long-press start (${e.type})`);
            this._lpProgress = 0;
            el.classList.add('ml-badge-pressing');

            this._lpTimer = setTimeout(() => {
                this._endPress(el, true);
                if (typeof DiagLog !== 'undefined') DiagLog.log('ml', 'Long-press fired — calling simulateAnomaly');
                this.simulateAnomaly();
            }, DURATION);

            this._lpProgressTimer = setInterval(() => {
                this._lpProgress = Math.min(100, this._lpProgress + (TICK / DURATION * 100));
                el.style.setProperty('--lp-pct', this._lpProgress + '%');
            }, TICK);
        };

        const cancel = (e) => {
            // If _lpTimer is null, the timeout already fired and handled itself — don't cancel.
            // This prevents touchend (finger lift at 2s) from racing against the setTimeout.
            if (!this._lpTimer) return;
            if (typeof DiagLog !== 'undefined') DiagLog.log('ml', `Long-press cancelled (${e?.type})`);
            this._endPress(el, false);
        };

        el.addEventListener('touchstart', start, { passive: false });
        el.addEventListener('touchend', cancel);
        el.addEventListener('touchcancel', cancel);
        el.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false }); // prevent scroll cancelling long-press
        el.addEventListener('mousedown', start);
        el.addEventListener('mouseup', cancel);
        el.addEventListener('mouseleave', cancel);
    }

    _endPress(el, fired) {
        clearTimeout(this._lpTimer);
        clearInterval(this._lpProgressTimer);
        this._lpTimer = null;
        this._lpProgressTimer = null;
        this._lpProgress = 0;
        el.classList.remove('ml-badge-pressing');
        el.style.removeProperty('--lp-pct');
        if (!fired) {
            el.classList.add('ml-badge-cancelled');
            setTimeout(() => el.classList.remove('ml-badge-cancelled'), 300);
        }
    }

    // ========== Anomaly Simulation ==========

    /**
     * Inject a fake engine frame with MAP -6" Hg and RPM -350 to trigger
     * the full anomaly detection pipeline (physics rules + ML confirmation).
     * Calls EmergencyGlide.trigger() with testMode: true.
     */
    async simulateAnomaly() {
        console.log('[EngineML] simulateAnomaly() — injecting synthetic engine frame');
        if (typeof DiagLog !== 'undefined') DiagLog.log('ml', `simulateAnomaly: emergencyGlide=${!!window.emergencyGlide} EmergencyGlide=${typeof EmergencyGlide}`);

        // Use last known real values as baseline, fall back to cruise defaults
        const base = window.enginePanel?.lastData ?? {};
        const num = (v, fallback) => { const n = Number(v); return isFinite(n) && n > 0 ? n : fallback; };

        const baseRpm = num(base.rpm ?? base.RPM, 2400);
        const baseMp  = num(base.MP ?? base.manifold_pressure ?? base.mp ?? base.MAP, 25);

        // Synthetic frame: MAP drop >5" Hg, RPM drop >300 (trips Layer 1 physics rules)
        const fakeFrame = {
            ...base,
            rpm:                 baseRpm - 350,
            manifold_pressure:   baseMp  - 6,
            mp:                  baseMp  - 6,
            MAP:                 baseMp  - 6,
            _simulated:          true,
        };

        // Build the plugin input (same flattening as _onEngineData)
        const d = fakeFrame;
        const sit = this._stratuxClient?.situation;

        let result = null;
        try {
            if (this._initialized && this._plugin) {
                result = await this._plugin.processSample({
                    rpm:            fakeFrame.rpm,
                    egt1:           num(d.egt1 ?? d.EGT1 ?? d['EGT 1'], 1400),
                    egt2:           num(d.egt2 ?? d.EGT2 ?? d['EGT 2'], 1400),
                    egt3:           num(d.egt3 ?? d.EGT3 ?? d['EGT 3'], 1400),
                    egt4:           num(d.egt4 ?? d.EGT4 ?? d['EGT 4'], 1400),
                    cht1:           num(d.cht1 ?? d.CHT1 ?? d['CHT 1'], 350),
                    cht2:           num(d.cht2 ?? d.CHT2 ?? d['CHT 2'], 350),
                    cht3:           num(d.cht3 ?? d.CHT3 ?? d['CHT 3'], 350),
                    cht4:           num(d.cht4 ?? d.CHT4 ?? d['CHT 4'], 350),
                    oil_temp:       num(d.oil_temp ?? d.oil_temp_f ?? d.Oil_Temp, 190),
                    oil_press:      num(d.oil_pressure ?? d.oil_press_psi ?? d.Oil_Press, 60),
                    fuel_flow:      num(d.fuel_flow_gph ?? d.gph ?? d.Fuel_Flow, 8),
                    altitude:       num(sit?.alt_msl ?? d.gps_altitude ?? d.altitude_ft, 3000),
                    mp:             fakeFrame.manifold_pressure,
                    carb_temp:      num(d.carb_temp ?? d.Carb_Temp, 40),
                    // F4 contract: -1 unknown, a real 0 as 0 (no simulated quantity).
                    fuel_remaining: EngineMLBridge._measuredFuelGal(),
                    ground_speed:   num(sit?.ground_speed, 100),
                    distance_nm:    0,
                    phase:          (this._lastComputedPhase && this._lastComputedPhase !== 'shutdown') ? this._lastComputedPhase : (this._flightPhase ?? 'cruise'),
                });
            }
        } catch (err) {
            console.warn('[EngineML] simulateAnomaly plugin.processSample failed:', err);
        }

        // Force Layer 2 anomaly confirmation even if plugin unavailable
        const simResult = result
            ? { ...result, anomaly: true, _simulated: true }
            : { anomaly: true, phase: 'sim', score: 1.0, _simulated: true };

        this._lastResult = simResult;
        this._updateDisplay(simResult);

        // Trigger emergency glide overlay in test mode
        if (typeof EmergencyGlide !== 'undefined' && window.emergencyGlide) {
            window.emergencyGlide.trigger({
                testMode:   true,
                engineRaw:  fakeFrame,
                engineData: fakeFrame,
                mlResult:   simResult,
            });
        } else {
            console.warn('[EngineML] EmergencyGlide not available');
        }

        console.log('[EngineML] simulateAnomaly complete', { test: true, result: simResult });
    }

    async _onEngineData(raw) {
        if (!raw) return;

        // Frozen EDM data: engine_monitor.py keeps resending its last parsed row
        // every second after the EDM goes quiet, flagging it with serial_warning
        // (or serial_connected false) -- EngineClient.edmCurrent, the same check
        // the ENG page and the map engine box use. Judging those frames would
        // repeat an old reading's advisories (e.g. low oil pressure every 5 s) and
        // feed the ML window copies of one sample, so they are skipped.
        // Launch/landing state is GPS-driven, so it keeps tracking through them;
        // phase classification needs real RPM/MP/fuel flow and waits.
        const d = raw.data ? { ...raw, ...raw.data } : raw;
        const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };
        const sit = this._stratuxClient?.situation;
        if (typeof EngineClient !== 'undefined' && !EngineClient.edmCurrent(raw)) {
            this._forgetPreviousSample();
            this._updateLaunchState(sit, d);
            return;
        }
        // serial_warning only appears after 5 s of silence. Before that the Pi is
        // already resending its last row; data_count (one per parsed EDM row) says
        // so from the first copy. A copy carries nothing new to judge.
        const count = Number.isFinite(raw.data_count) ? raw.data_count : null;
        if (count !== null && count === this._lastDataCount) return;
        this._lastDataCount = count;

        // A hole in the data (frozen EDM, Pi stale or disconnected, or the clock
        // stepped back): the MAP/RPM drop checks must not compare against a sample
        // from before it -- a power change made during the hole would read as a
        // sudden drop.
        const now = Date.now();
        if (this._lastSampleAt && (now - this._lastSampleAt > EngineMLBridge.MAX_SAMPLE_GAP_MS || now < this._lastSampleAt)) {
            this._forgetPreviousSample();
        }
        this._lastSampleAt = now;

        // Compute the causal flight phase once per sample via the shared PhaseDetector
        // (Tasks 1-6). If the spec hasn't loaded yet or GPS is momentarily unavailable,
        // retain the last phase PhaseDetector actually produced instead of resetting to
        // 'cruise' — a transient GPS dropout mid-climb must not snap phase to 'cruise'
        // (wrong CHT limit, wrong ML threshold). Only fall
        // back to 'cruise' when there's genuinely no prior phase yet, e.g. the very
        // first sample of the app session before GPS has ever been available. The
        // detector's own internal state (windows/latches) is left undisturbed during
        // the gap since classify() simply isn't called — it resumes correctly once GPS
        // returns. See Task 15.
        //
        // 'shutdown' is excluded from retention: it has no entry in
        // anomaly_v2_metadata.json's phase_thresholds (the ML model was never trained
        // on it), so passing phase='shutdown' into the plugin makes ThresholdAdapter
        // fall back to its hardcoded global default (0.88) — far looser than every
        // trained phase, including cruise (0.0745). A GPS gap spanning a shutdown→
        // restart boundary (e.g. leg 2 of a multi-leg day, engine started before
        // Stratux reacquires a fix) would otherwise silently disable ML anomaly
        // detection through taxi/runup/takeoff/initial climb. 'cruise' is used as the
        // safe default bucket here instead, matching EngineMLPlugin.java's own
        // call.getString("phase", "cruise") convention. See Task 15 follow-up.
        let phase = (this._lastComputedPhase && this._lastComputedPhase !== 'shutdown')
            ? this._lastComputedPhase
            : 'cruise';
        if (this._phaseDetector && sit?.lat != null && sit?.lon != null) {
            phase = this._phaseDetector.classify({
                rpm: d.rpm ?? d.RPM ?? 0,
                mp: d.MP ?? d.manifold_pressure ?? d.mp ?? d.MAP ?? 0,
                fuelFlow: d.fuel_flow_gph ?? d.gph ?? d.Fuel_Flow ?? 0,
                lat: sit.lat,
                lon: sit.lon,
                altitudeFt: sit.alt_msl ?? d.gps_altitude ?? d.altitude_ft ?? 0,
                speedKts: sit.ground_speed ?? d.ground_speed ?? d.speed_kts ?? 0,
            });
            this._lastComputedPhase = phase;
        }
        this._flightPhase = phase;
        this._updateLaunchState(sit, d);

        this._updateBaseline(d);

        // Layer 1: physics rules — run before ML (no latency), and whether or not
        // the ML plugin is up: they used to sit behind an early return on
        // !_initialized, so a failed or missing EngineML plugin silently took the
        // oil-pressure / CHT / MAP-drop / RPM-drop / fuel-flow checks with it.
        const physicsAdvisories = this._checkPhysicsRules(d);
        for (const adv of physicsAdvisories) {
            this._dispatchAdvisory(adv);
        }

        // This sample becomes the delta reference now, before the plugin call: an
        // await can take a while (and calls can overlap), so setting it afterwards
        // left the MAP/RPM drop checks comparing against an old sample, and let a
        // late call undo a reset made by _forgetPreviousSample.
        const prev = this._prevSample;
        this._prevSample = d;

        // Layers 2-3 (and the physics + ML emergency trigger) need the plugin.
        if (!this._initialized || !this._plugin) return;

        try {
            const result = await this._plugin.processSample({
                rpm: num(d.rpm ?? d.RPM),
                egt1: num(d.egt1 ?? d.EGT1 ?? d['EGT 1']),
                egt2: num(d.egt2 ?? d.EGT2 ?? d['EGT 2']),
                egt3: num(d.egt3 ?? d.EGT3 ?? d['EGT 3']),
                egt4: num(d.egt4 ?? d.EGT4 ?? d['EGT 4']),
                cht1: num(d.cht1 ?? d.CHT1 ?? d['CHT 1']),
                cht2: num(d.cht2 ?? d.CHT2 ?? d['CHT 2']),
                cht3: num(d.cht3 ?? d.CHT3 ?? d['CHT 3']),
                cht4: num(d.cht4 ?? d.CHT4 ?? d['CHT 4']),
                oil_temp: num(d.oil_temp ?? d.oil_temp_f ?? d.Oil_Temp),
                oil_press: num(d.oil_pressure ?? d.oil_press_psi ?? d.Oil_Press),
                fuel_flow: num(d.fuel_flow_gph ?? d.gph ?? d.Fuel_Flow),
                altitude: num(sit?.alt_msl ?? d.gps_altitude ?? d.altitude_ft ?? 0),
                mp: num(d.MP ?? d.manifold_pressure ?? d.mp ?? d.MAP ?? 0),
                carb_temp: num(d.carb_temp ?? d.Carb_Temp ?? 0),
                // Tablet fuel (FuelState.measuredGallons): -1 (unknown) when nothing is
                // measured (capacity default only) or the tracked figure is stale
                // (UNCONFIRMED, reads high); a real 0.0 is sent as 0. The Pi tracker
                // figure is never used.
                fuel_remaining: num(EngineMLBridge._measuredFuelGal()),
                ground_speed: num(sit?.ground_speed ?? d.ground_speed ?? d.speed_kts ?? 0),
                distance_nm: 0, // TODO: compute from route
                phase,
                exclude: EngineMLBridge._excludedFeatures(),
            });

            // no post-hoc override — result.phase now just echoes what was computed and sent

            this._lastResult = result;

            // Layer 2+3: persistent alert, its cause, and value-change advisories
            this._afterScore(result, d);

            this._updateDisplay(result);

            // ── Scenario 6: physics + ML joint trigger ────────────────────
            this._checkEmergencyTrigger(d, sit, result, prev);

            // Append to ring buffer
            if (this._logActive && result) {
                this._log.push({
                    t: Math.round((Date.now() - this._logStartTime) / 1000),
                    ph: result.phase,
                    sc: result.score != null ? Math.round(result.score * 1000) / 1000 : null,
                    an: result.anomaly ? 1 : 0,
                    lt: result.latencyMs,
                });
                if (this._log.length > this._logMaxLen) this._log.shift();
            }
        } catch (err) {
            // Don't spam console — plugin may not be ready
        }
    }

    /** Drop the sample the delta checks compare against (after a data gap). */
    _forgetPreviousSample() {
        this._prevSample = null;
    }

    // ========== Layer 1: Physics Rules ==========

    /**
     * Hard limit checks run every sample, no ML required.
     * Returns array of advisory objects (may be empty).
     */
    _checkPhysicsRules(d) {
        const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };
        const advisories = [];

        const rpm = num(d.rpm ?? d.RPM ?? 0);
        const mp = num(d.MP ?? d.manifold_pressure ?? d.mp ?? d.MAP ?? 0);
        const oilP = num(d.oil_pressure ?? d.oil_press_psi ?? d.Oil_Press ?? 0);
        const fuelFlow = num(d.fuel_flow_gph ?? d.gph ?? d.Fuel_Flow ?? 0);

        // Oil pressure critically low — only when engine is at idle or above (~600 RPM).
        // Below 600 RPM the oil sensor reads residual pressure on the ground even with
        // the engine off; 600 RPM aligns with Lycoming minimum idle and avoids startup noise.
        if (rpm > 600 && oilP > 0 && oilP < 25) {
            advisories.push({
                type: 'oil_pressure_critical',
                message: `Oil pressure critically low — ${Math.round(oilP)} PSI. Reduce power. Land as soon as practical.`,
                severity: 'act-now',
            });
        }

        // CHT exceedance >420°F — skip during climb (normal CHT rise expected)
        const chtLimit = 420;
        const chtClimbLimit = 440; // relaxed limit during climb
        // Task 17: use pending-OR-committed 'climb' for this check specifically,
        // not just the committed phase. PhaseDetector requires dwell_seconds.climb
        // (15) consecutive qualifying samples before actually COMMITTING to
        // 'climb', but the first ~15 seconds of a real climb are exactly the
        // highest-CHT-stress window of flight -- waiting for commit here would
        // apply the tighter 420°F limit and risk a spurious "act now" advisory.
        // Relaxing a few seconds early is the safe direction (both limits sit
        // well below the real 450°F max); this does NOT change the FSM's own
        // commit timing (no golden-parity impact), only what this check reads.
        // Falls back to the pre-Task-17 committed-phase check if the detector
        // isn't ready yet, so the relaxation degrades gracefully instead of
        // being lost entirely.
        const isClimb = this._phaseDetector
            ? this._phaseDetector.isPendingOrCommitted('climb')
            : this._flightPhase === 'climb';
        for (let i = 1; i <= 4; i++) {
            const cht = num(d[`cht${i}`] ?? d[`CHT${i}`] ?? 0);
            const limit = isClimb ? chtClimbLimit : chtLimit;
            if (cht > limit) {
                advisories.push({
                    type: `cht${i}_exceedance`,
                    message: `CHT #${i} exceeding limit — ${Math.round(cht)}°F (limit: ${limit}°F). Enrich mixture, reduce power, or increase airspeed.`,
                    severity: 'act-now',
                });
            }
        }

        // MAP sudden drop >3" Hg (unexplained power loss) — airborne only
        if (this._hasLaunched && this._prevSample && mp > 0) {
            const prevMp = num(this._prevSample.MP ?? this._prevSample.manifold_pressure ?? this._prevSample.mp ?? this._prevSample.MAP ?? 0);
            const delta = prevMp - mp;
            if (prevMp > 0 && delta > 3) {
                advisories.push({
                    type: 'map_sudden_drop',
                    message: `MAP dropped ${delta.toFixed(1)}" unexpectedly — now ${mp.toFixed(1)}" Hg. Check throttle, carb heat, mixture.`,
                    severity: 'act-now',
                });
            }
        }

        // RPM sudden drop >200 RPM — airborne only
        if (this._hasLaunched && this._prevSample && rpm > 500) {
            const prevRpm = num(this._prevSample.rpm ?? this._prevSample.RPM ?? 0);
            const delta = prevRpm - rpm;
            if (prevRpm > 500 && delta > 200) {
                advisories.push({
                    type: 'rpm_sudden_drop',
                    message: `RPM dropped ${Math.round(delta)} unexpectedly — now ${Math.round(rpm)} RPM. Check carb heat, mixture, ignition.`,
                    severity: 'act-now',
                });
            }
        }

        // Fuel flow collapse at cruise power
        if (rpm > 2000 && fuelFlow > 0 && fuelFlow < 2) {
            advisories.push({
                type: 'fuel_flow_collapse',
                message: `Fuel flow critically low at cruise power — ${fuelFlow.toFixed(1)} GPH at ${Math.round(rpm)} RPM. Check fuel selector, boost pump, mixture.`,
                severity: 'act-now',
            });
        }

        return advisories;
    }

    // ========== Persistent ML alert (2026-12-08) ==========

    /**
     * Count this result toward the alert: one vote per wall-clock second (the newest
     * scored sample of that second), kept for ALERT_WINDOW_SEC seconds. The alert is on
     * while the anomalous seconds are at least 2/3 of the scored seconds, at least
     * ALERT_MIN_VOTES of them, and the oldest is at least ALERT_MIN_SEC - 1 s old. Once 30 s
     * have been scored at a steady 1 Hz that is exactly 20 of the last 30 (in the first 30 s
     * of scores, or after a data hole, 2/3 of what was scored, e.g. 14 of 20); it also works on the Pi's 2 s HTTP
     * fallback feed (15 scored seconds in 30), where "20 of 30" never could. Results without a score
     * (window filling, busy, timeout, error) add no vote. Returns
     * { active, started, featureChanged }.
     */
    _noteScore(result, now = Date.now()) {
        const sec = Math.floor(now / 1000);
        const isScored = !!result && result.windowReady && result.mlState === 'ok' && Number.isFinite(result.score);
        if (isScored) {
            const a = !!result.anomaly;
            this._anomSeconds.set(sec, { a, fe: a ? EngineMLBridge._includedErrors(result) : null });
            if (a) this._alertExcluded = Array.isArray(result.excluded) ? [...result.excluded] : [];
        }
        for (const k of this._anomSeconds.keys()) {
            if (k <= sec - EngineMLBridge.ALERT_WINDOW_SEC || k > sec) this._anomSeconds.delete(k);
        }
        let n = 0, scoredN = 0, oldest = Infinity;
        for (const [k, v] of this._anomSeconds) {
            scoredN++;
            if (v.a) { n++; if (k < oldest) oldest = k; }
        }
        const was = this._alertActive;
        const prevFeature = this._alertFeature;
        this._alertActive = n >= EngineMLBridge.ALERT_MIN_VOTES
            && n * 3 >= scoredN * 2
            && sec - oldest >= EngineMLBridge.ALERT_MIN_SEC - 1;
        if (!this._alertActive) {
            this._alertFeature = null;
            this._alertShare = null;
            this._alertExcluded = [];
        } else {
            // Name the feature with the largest error summed over the anomalous seconds in
            // the window, so one odd second can't flip the name back and forth.
            const top = this._windowTopFeature();
            this._alertFeature = top ? top.name : null;
            this._alertShare = top ? top.share : null;
        }
        return {
            active: this._alertActive,
            started: this._alertActive && !was,
            featureChanged: this._alertActive && was && this._alertFeature !== prevFeature,
        };
    }

    /** A result's featureErrors without the excluded ones: Map name → error, or null if none. */
    static _includedErrors(result) {
        const excluded = new Set(Array.isArray(result?.excluded) ? result.excluded : []);
        const m = new Map();
        for (const f of (Array.isArray(result?.featureErrors) ? result.featureErrors : [])) {
            if (f && !excluded.has(f.name) && Number.isFinite(f.error) && f.error >= 0) m.set(f.name, f.error);
        }
        return m.size ? m : null;
    }

    /** Feature with the largest error summed over the window's anomalous seconds, and its share. */
    _windowTopFeature() {
        const sums = new Map();
        let total = 0;
        for (const v of this._anomSeconds.values()) {
            if (!v.a || !v.fe) continue;
            for (const [name, e] of v.fe) { sums.set(name, (sums.get(name) || 0) + e); total += e; }
        }
        let top = null;
        for (const [name, sum] of sums) if (!top || sum > top.sum) top = { name, sum };
        return top ? { name: top.name, share: total > 0 ? top.sum / total : null } : null;
    }

    /** Pilot-facing text for the current alert. */
    _alertMessage() {
        let msg = 'Engine ML: unusual pattern';
        if (this._alertFeature) {
            msg += `, mostly ${this._alertFeature}`;
            if (this._alertShare != null) msg += ` (${Math.round(this._alertShare * 100)}% of score)`;
        }
        if (this._alertExcluded.length) msg += `. ${this._alertExcluded.join(', ')} excluded.`;
        return msg;
    }

    /**
     * After each plugin result: update the persistent alert; when one starts or its top
     * feature changes, show one banner naming the cause; while it is on, also run the
     * value-change advisories (_analyzeMLAnomaly).
     */
    _afterScore(result, d) {
        const s = this._noteScore(result);
        if (this._alertActive && result?.anomaly) {
            const mlAdvisory = this._analyzeMLAnomaly(result, d);
            if (mlAdvisory) this._dispatchAdvisory(mlAdvisory);
        }
        // After the value-change advisory: the banner shows one text at a time, and the
        // cause of a new alert is the one the pilot must see.
        if (s.started || s.featureChanged) {
            this._dispatchAdvisory({
                type: `ml_pattern_${this._alertFeature || 'unknown'}`,
                message: this._alertMessage(),
                severity: 'caution',
            });
        }
        return s;
    }

    // ========== Layer 2: ML Anomaly Analysis ==========

    /**
     * When ML flags an anomaly, find the most-deviated parameter and generate advisory.
     * Returns advisory object or null.
     */
    _analyzeMLAnomaly(result, d) {
        if (!result.anomaly) return null;
        if (Object.keys(this._baseline).length < 5) return null; // need baseline data

        const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };

        const params = {
            cht1: num(d.cht1 ?? d.CHT1 ?? 0),
            cht2: num(d.cht2 ?? d.CHT2 ?? 0),
            cht3: num(d.cht3 ?? d.CHT3 ?? 0),
            cht4: num(d.cht4 ?? d.CHT4 ?? 0),
            egt1: num(d.egt1 ?? d.EGT1 ?? 0),
            egt2: num(d.egt2 ?? d.EGT2 ?? 0),
            egt3: num(d.egt3 ?? d.EGT3 ?? 0),
            egt4: num(d.egt4 ?? d.EGT4 ?? 0),
            oil_press: num(d.oil_pressure ?? d.oil_press_psi ?? d.Oil_Press ?? 0),
            fuel_flow: num(d.fuel_flow_gph ?? d.gph ?? d.Fuel_Flow ?? 0),
            rpm: num(d.rpm ?? d.RPM ?? 0),
            mp: num(d.MP ?? d.manifold_pressure ?? d.mp ?? d.MAP ?? 0),
        };

        // A sensor left out of the ML score gets no value-change advisory either.
        if (Array.isArray(result.excluded) && result.excluded.includes('Oil Pressure')) delete params.oil_press;

        let maxDeviation = 0;
        let maxParam = null;

        for (const [key, value] of Object.entries(params)) {
            const base = this._baseline[key];
            if (!base || base === 0 || value === 0) continue;
            const deviation = Math.abs(value - base) / base;
            if (deviation > maxDeviation) {
                maxDeviation = deviation;
                maxParam = key;
            }
        }

        // Require at least 5% deviation to generate advisory
        if (!maxParam || maxDeviation < 0.05) return null;

        return this._mapAdvisory(maxParam, params, this._baseline);
    }

    // ========== Layer 3: Advisory Templates ==========

    /**
     * Map the most-deviated parameter to a pre-written advisory text.
     */
    _mapAdvisory(paramKey, params, baseline) {
        const r1 = (v) => Math.round(v * 10) / 10;

        const chtMatch = paramKey.match(/^cht(\d)$/);
        if (chtMatch) {
            const cyl = chtMatch[1];
            const current = Math.round(params[paramKey]);
            const base = Math.round(baseline[paramKey]);
            if (current > base) {
                return {
                    type: `ml_cht${cyl}_rising`,
                    message: `CHT #${cyl} rising faster than baseline — ${current}°F (baseline: ${base}°F). Possible cooling restriction or lean misfire. Monitor.`,
                    severity: current > 400 ? 'act-now' : 'monitor',
                };
            } else {
                return {
                    type: `ml_cht${cyl}_drop`,
                    message: `CHT #${cyl} dropped below baseline — ${current}°F (baseline: ${base}°F). Possible misfire or fuel imbalance. Monitor.`,
                    severity: 'monitor',
                };
            }
        }

        const egtMatch = paramKey.match(/^egt(\d)$/);
        if (egtMatch) {
            const cyl = egtMatch[1];
            const current = Math.round(params[paramKey]);
            const base = Math.round(baseline[paramKey]);
            if (current > base) {
                return {
                    type: `ml_egt${cyl}_high`,
                    message: `EGT #${cyl} elevated — ${current}°F (baseline: ${base}°F). Check mixture. Enrich if needed.`,
                    severity: current > 1650 ? 'act-now' : 'monitor',
                };
            } else {
                return {
                    type: `ml_egt${cyl}_low`,
                    message: `EGT #${cyl} low vs baseline — ${current}°F (baseline: ${base}°F). Possible misfire or fouled plug on cylinder ${cyl}.`,
                    severity: 'monitor',
                };
            }
        }

        if (paramKey === 'fuel_flow') {
            const current = r1(params.fuel_flow);
            const base = r1(baseline.fuel_flow);
            if (current > base) {
                return {
                    type: 'ml_fuel_flow_high',
                    message: `Fuel flow elevated vs power setting — check mixture. Current: ${current} GPH, expected: ${base} GPH.`,
                    severity: 'monitor',
                };
            } else {
                return {
                    type: 'ml_fuel_flow_low',
                    message: `Fuel flow below baseline — ${current} GPH (expected: ${base} GPH). Check fuel selector, boost pump.`,
                    severity: 'monitor',
                };
            }
        }

        if (paramKey === 'oil_press') {
            const current = Math.round(params.oil_press);
            const base = Math.round(baseline.oil_press);
            return {
                type: 'ml_oil_press_trending',
                message: `Oil pressure trending low — ${current} PSI, baseline ${base} PSI. Monitor closely.`,
                severity: current < 40 ? 'act-now' : 'monitor',
            };
        }

        if (paramKey === 'rpm') {
            const current = Math.round(params.rpm);
            const base = Math.round(baseline.rpm);
            return {
                type: 'ml_rpm_anomaly',
                message: `RPM deviation detected — ${current} RPM (baseline: ${base} RPM). Check throttle, governor, magnetos.`,
                severity: 'monitor',
            };
        }

        if (paramKey === 'mp') {
            const current = r1(params.mp);
            const base = r1(baseline.mp);
            return {
                type: 'ml_map_anomaly',
                message: `Manifold pressure anomaly — ${current}" Hg (baseline: ${base}" Hg). Check throttle, turbo, wastegate.`,
                severity: 'monitor',
            };
        }

        return null;
    }

    // ========== Phase Tracking ==========

    /**
     * Maintain GPS-derived launch/field-elevation state consumed by the
     * "airborne only" physics rules (MAP/RPM sudden-drop, _checkPhysicsRules)
     * and the Scenario 6 emergency joint-trigger's landing-flare AGL guard
     * (_checkEmergencyTrigger). Flight *phase* itself is now owned entirely
     * by the causal PhaseDetector (Tasks 1-6, see _onEngineData) — this
     * method no longer computes or returns a phase string.
     *
     * Task 7 deviation from the brief: the brief's Step 3 said to delete
     * this function entirely as "the cosmetic GPS override." That's true of
     * the phase string it used to return (superseded by PhaseDetector), but
     * the side effects below are not cosmetic — _hasLaunched gates two
     * "act-now" physics advisories and the entire emergency-glide joint
     * trigger, and nothing else in the file ever sets _hasLaunched = true.
     * A literal full deletion would silently and permanently disable those
     * safety checks for the whole flight. Kept as state-tracking only;
     * flagged in task-7-report.md for review.
     */
    _updateLaunchState(sit, d) {
        const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };
        const altMSL = num(sit?.alt_msl ?? d.gps_altitude ?? d.altitude_ft ?? 0);
        const groundSpeed = num(sit?.ground_speed ?? d.ground_speed ?? d.speed_kts ?? 0);
        const rpm = num(d.rpm ?? d.RPM ?? 0);

        if (altMSL === 0 && groundSpeed === 0) return; // no GPS

        // Maintain 60-sample altitude history (read by _checkEmergencyTrigger's
        // AGL guard; falls back to sit.alt_msl directly when empty).
        this._altHistory.push(altMSL);
        if (this._altHistory.length > this._altHistoryMax) this._altHistory.shift();

        // Field elevation estimate now comes from the shared, reset-aware
        // PhaseDetector (Task 13) instead of a duplicate estimator here — see
        // the constructor comment. Falls back to raw MSL altitude (agl = 0)
        // when no estimate exists yet (spec not loaded, GPS unavailable this
        // sample, or not enough ground samples since the last reset), matching
        // this function's own prior `?? altMSL` fallback shape exactly.
        const fieldElev = this._phaseDetector?.getFieldElevationFt() ?? altMSL;
        const agl = altMSL - fieldElev;

        // NOTE: the original _computeGPSPhase had `if (this._altHistory.length < 10)
        // return null;` right here, before evaluating launch state. That guard gated
        // an altitude-rate-based phase computation that no longer exists in this
        // trimmed function (phase is now PhaseDetector's job entirely) — it is
        // intentionally NOT carried over, since there is nothing left for it to gate.
        // Effect: _hasLaunched can now go true on the very first sample instead of
        // only after 10 samples of _altHistory accumulate. This only differs from the
        // old behavior in one edge case — the app/plugin restarting while the
        // aircraft is already airborne (e.g. after a crash mid-flight) — where it now
        // arms _hasLaunched (and the airborne-only physics advisories + emergency-glide
        // trigger) sooner rather than later. That's fail-safe-direction, not a
        // regression, and was reviewed and accepted as intentional (Dana, task-7 review).

        // Not yet airborne / back on the ground and slowed
        if (groundSpeed < 30 && agl < 200) {
            this._hasLaunched = false;
            return;
        }

        this._hasLaunched = true;
    }

    // ========== Baseline Computation ==========

    /** Maintain rolling 60-sample average baseline for anomaly comparison. */
    _updateBaseline(d) {
        const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0; };

        const sample = {
            cht1: num(d.cht1 ?? d.CHT1 ?? 0),
            cht2: num(d.cht2 ?? d.CHT2 ?? 0),
            cht3: num(d.cht3 ?? d.CHT3 ?? 0),
            cht4: num(d.cht4 ?? d.CHT4 ?? 0),
            egt1: num(d.egt1 ?? d.EGT1 ?? 0),
            egt2: num(d.egt2 ?? d.EGT2 ?? 0),
            egt3: num(d.egt3 ?? d.EGT3 ?? 0),
            egt4: num(d.egt4 ?? d.EGT4 ?? 0),
            oil_press: num(d.oil_pressure ?? d.oil_press_psi ?? d.Oil_Press ?? 0),
            fuel_flow: num(d.fuel_flow_gph ?? d.gph ?? d.Fuel_Flow ?? 0),
            rpm: num(d.rpm ?? d.RPM ?? 0),
            mp: num(d.MP ?? d.manifold_pressure ?? d.mp ?? d.MAP ?? 0),
        };

        this._baselineWindow.push(sample);
        if (this._baselineWindow.length > this._baselineWindowMax) {
            this._baselineWindow.shift();
        }

        // Recompute rolling averages (skip zero values)
        const keys = Object.keys(sample);
        const newBaseline = {};
        for (const key of keys) {
            let sum = 0, count = 0;
            for (const s of this._baselineWindow) {
                if (s[key] > 0) { sum += s[key]; count++; }
            }
            newBaseline[key] = count > 0 ? sum / count : 0;
        }
        this._baseline = newBaseline;
    }

    // ========== Advisory Dispatch ==========

    /**
     * Log an advisory raised elsewhere (e.g. the sticky-valve check, which has
     * its own banner) in the post-flight advisory log, without the 15 s banner.
     */
    recordAdvisory(advisory) {
        if (!advisory) return;
        this._advisoryLog.push({ ...advisory, timestamp: Date.now() });
        if (this._advisoryLog.length > this._advisoryLogMax) this._advisoryLog.shift();
        document.dispatchEvent(new CustomEvent('engineml:advisory', { detail: advisory }));
    }

    /**
     * Rate-limit, log, dispatch advisory event, and update display.
     * Same advisory type won't fire more than once per 30 seconds.
     */
    _dispatchAdvisory(advisory) {
        if (!advisory) return;

        const now = Date.now();
        const rateLimitMs = advisory.severity === 'act-now' ? 5000 : 30000;
        const last = this._lastAdvisoryTime[advisory.type];
        if (last && (now - last) < rateLimitMs) return;

        this._lastAdvisoryTime[advisory.type] = now;

        // Append to post-flight ring buffer
        this._advisoryLog.push({ ...advisory, timestamp: now });
        if (this._advisoryLog.length > this._advisoryLogMax) this._advisoryLog.shift();

        // Update advisory display element if wired
        if (this._advisoryEl) {
            const isCritical = advisory.severity === 'act-now';
            this._advisoryEl.textContent = advisory.message;
            this._advisoryEl.classList.toggle('engine-advisory-banner--critical', isCritical);
            this._advisoryEl.classList.remove('engine-advisory-banner--fadeout');
            // Force reflow so animation restarts cleanly
            void this._advisoryEl.offsetWidth;
            this._advisoryEl.classList.add('engine-advisory-banner--fadeout');
            this._advisoryEl.style.display = 'block';
            clearTimeout(this._advisoryHideTimer);
            this._advisoryHideTimer = setTimeout(() => {
                this._advisoryEl.textContent = '';
                this._advisoryEl.style.display = 'none';
                this._advisoryEl.classList.remove('engine-advisory-banner--fadeout', 'engine-advisory-banner--critical');
            }, 15000);
        }

        console.log(`[EngineML] Advisory [${advisory.severity}]: ${advisory.message}`);
        document.dispatchEvent(new CustomEvent('engineml:advisory', { detail: advisory }));
    }

    // ========== Scenario 6: Emergency Trigger (Physics + ML) ==========

    /**
     * Physics rules check + joint confirmation with ML anomaly.
     * Both layers must fire to trigger the emergency glide overlay.
     *
     * Physics rules (any one sufficient):
     *   - MAP drop  >5 inches Hg since last sample
     *   - RPM drop  >300 RPM since last sample
     *   - Oil press  <20 PSI
     *
     * ML confirmation: result.anomaly === true. With Oil Pressure left out of the score
     * (Settings.mlExcludeOilPressure), the low-oil-pressure rule confirms with the score
     * that still includes it (scoreAll > threshold), so the exclusion can't weaken it.
     */
    _checkEmergencyTrigger(d, sit, result, prev = null) {
        if (!result) return;

        const num = (v) => { const n = Number(v); return isFinite(n) ? n : null; };

        const curMAP = num(d.MP ?? d.manifold_pressure ?? d.mp ?? d.MAP);
        const curRPM = num(d.rpm ?? d.RPM);
        // The previous current sample (null after a data hole) -- the same one the
        // Layer 1 delta checks use.
        const prevMAP = prev ? num(prev.MP ?? prev.manifold_pressure ?? prev.mp ?? prev.MAP) : null;
        const prevRPM = prev ? num(prev.rpm ?? prev.RPM) : null;
        const oilPress = num(d.oil_pressure ?? d.oil_press_psi ?? d.Oil_Press);

        // Evaluate physics rules
        let physicsAlarm = false;

        if (curMAP !== null && prevMAP !== null) {
            if ((prevMAP - curMAP) > 5) {
                physicsAlarm = true;
                console.warn(`[EngineML] Physics: MAP drop ${(prevMAP - curMAP).toFixed(1)}" detected`);
            }
        }
        if (curRPM !== null && prevRPM !== null) {
            if ((prevRPM - curRPM) > 300) {
                physicsAlarm = true;
                console.warn(`[EngineML] Physics: RPM drop ${Math.round(prevRPM - curRPM)} detected`);
            }
        }
        let mlConfirms = result.anomaly === true;
        if (oilPress !== null && oilPress > 0 && oilPress < 20) {
            physicsAlarm = true;
            console.warn(`[EngineML] Physics: Low oil pressure ${oilPress} PSI`);
            if (Number.isFinite(result.scoreAll) && Number.isFinite(result.threshold)
                && result.scoreAll > result.threshold) mlConfirms = true;
        }

        this._physicsAlarm = physicsAlarm;

        // Joint trigger: physics AND ML must both confirm — airborne only.
        // Runup→idle drops >300 RPM on the ground and the 60-sample ML window
        // flags the transition as anomalous once ThresholdAdapter tightens.
        if (physicsAlarm && mlConfirms && this._hasLaunched) {
            // AGL lower-bound guard: below 500 ft AGL, throttle retard during the landing
            // flare is indistinguishable from an engine failure by physics rules (same MAP
            // and RPM drop). _hasLaunched stays true while groundSpeed > 30 kts so the
            // existing ground guard doesn't catch the flare. Below 500 ft the pilot is
            // committed to the runway ahead regardless — the emergency overlay adds no
            // actionable value and a false squawk-7700 alert is dangerous noise.
            const altMSL = this._altHistory.length > 0
                ? this._altHistory[this._altHistory.length - 1]
                : (sit?.alt_msl ?? 0);
            // Deliberately NOT `getFieldElevationFt() ?? altMSL` collapsed into a
            // single fallback-then-subtract (that would silently turn "no estimate
            // yet" into agl = altMSL - altMSL = 0, which is BELOW the 500ft guard
            // and would wrongly suppress a real emergency trigger any time the
            // estimate isn't locked yet). Preserves the original ternary: no
            // estimate yet -> agl = altMSL (a large number for anyone airborne),
            // so the guard only suppresses once a real ground-elevation estimate
            // says the aircraft is genuinely low — never as a side effect of the
            // estimate simply not existing yet.
            const fieldElevFt = this._phaseDetector?.getFieldElevationFt() ?? null;
            const agl = fieldElevFt !== null ? (altMSL - fieldElevFt) : altMSL;
            if (agl < 500) {
                console.log(`[EngineML] Emergency suppressed — AGL ${Math.round(agl)} ft < 500 ft (landing flare guard)`);
                return;
            }

            console.warn('[EngineML] EMERGENCY: physics + ML joint confirmation — power loss');
            if (typeof EmergencyGlide !== 'undefined' && window.emergencyGlide) {
                window.emergencyGlide.trigger({ engineRaw: d, sit, mlResult: result });
            }
        }
    }

    // ========== Flight Logging ==========

    startLogging() {
        this._log = [];
        this._logStartTime = Date.now();
        this._logActive = true;
        console.log('[EngineML] Logging started');
    }

    stopLogging() {
        this._logActive = false;
        console.log(`[EngineML] Logging stopped — ${this._log.length} samples`);
    }

    /** Clears the in-memory log once it has been persisted to a logbook entry —
     *  otherwise the "Current Session (Live)" card keeps showing a finished
     *  flight as in-progress until the next startLogging() call. Must not be
     *  called from stopLogging(): logbook.js reads getFlightSummary()/getFullLog()
     *  after awaiting airport lookups, so clearing here first would race and
     *  silently drop the ML summary for every logged flight. */
    clearLog() {
        this._log = [];
    }

    /** Returns compact summary for logbook custom_fields. Returns null if no data. */
    getFlightSummary() {
        return EngineMLBridge.summaryFromCounts(this.getFlightCounts());
    }

    /**
     * The summary's raw counts, or null if no data. FlightRecorder keeps them in
     * its marker, so a recording closed out after a restart (when this log is
     * empty) still gets its summary, and a resumed one adds the two parts (#188).
     */
    getFlightCounts() {
        if (!this._log.length) return null;
        const phases = {};
        let anomalyCount = 0;
        let latSum = 0;
        let latCount = 0;
        for (const s of this._log) {
            phases[s.ph] = (phases[s.ph] || 0) + 1;
            if (s.an) anomalyCount++;
            if (s.lt != null) { latSum += s.lt; latCount++; }
        }
        return {
            samples: this._log.length,
            duration_s: this._log[this._log.length - 1].t,
            anomaly_count: anomalyCount,
            latency_sum_ms: latSum,
            latency_n: latCount,
            phases,
            advisory_count: this._advisoryLog.length,
        };
    }

    /** getFlightCounts() -> the logbook's engineml_summary, or null. */
    static summaryFromCounts(c) {
        if (!c || !(c.samples > 0)) return null;
        const total = c.samples;
        return {
            samples: total,
            duration_s: c.duration_s,
            anomaly_count: c.anomaly_count,
            anomaly_pct: Math.round(c.anomaly_count / total * 100),
            avg_latency_ms: c.latency_n ? Math.round(c.latency_sum_ms / c.latency_n) : null,
            phase_dist: Object.fromEntries(
                Object.entries(c.phases || {}).map(([k, v]) => [k, Math.round(v / total * 100)])
            ),
            advisory_count: c.advisory_count,
        };
    }

    /** Returns a shallow copy of the ring buffer for IDB storage. */
    getFullLog() {
        return [...this._log];
    }

    /** Reset all adapted thresholds (call after maintenance or phase bug fix). */
    async resetThresholds() {
        if (!this._plugin) return;
        try {
            await this._plugin.resetThresholds({});
            console.log('[EngineML] Adapted thresholds reset');
        } catch (err) {
            console.error('[EngineML] resetThresholds failed:', err);
        }
    }

    /** Saves ML log CSV to NanoHTTPD filesystem (Documents/FlyTab/flights/). */
    async exportLogCSV(filename = 'engineml_log.csv') {
        if (!this._log.length) return;
        const rows = ['t_s,phase,score,anomaly,latency_ms'];
        for (const s of this._log) {
            rows.push(`${s.t},${s.ph ?? ''},${s.sc ?? ''},${s.an},${s.lt ?? ''}`);
        }
        const content = rows.join('\n') + '\n';
        await fetch(`http://localhost:9090/flights/${filename}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'text/csv' },
            body: content,
        });
    }

    _updateDisplay(result) {
        if (!result) return;

        // ML inference turned off for this session: a TFLite run never returned
        // (EngineMLPlugin / InferenceGate). Say so -- with no score, the branches
        // below would show a healthy green "ML:<phase>". Rule-based advisories
        // don't depend on it and keep running.
        if (result.mlState === 'disabled') {
            if (!this._mlDisabledLogged) {
                this._mlDisabledLogged = true;
                if (typeof DiagLog !== 'undefined') DiagLog.log('error', 'ML inference turned off: a model run never returned. Anomaly scores are off until FlyTab restarts; rule-based engine advisories continue.');
            }
            if (this._badgeEl) {
                this._badgeEl.textContent = 'ML:OFF';
                this._badgeEl.style.color = 'var(--color-caution-on-light)';
                this._badgeEl.style.animation = '';
            }
            document.dispatchEvent(new CustomEvent('engineml:result', { detail: result }));
            return;
        }

        // No score this sample: the previous run was still going (busy), it timed
        // out, or it failed. Keep what the badge shows -- only a real score may
        // paint it green (a busy sample used to overwrite ML:ALERT with green).
        // Repeated failures show ML:ERR.
        if (result.windowReady && result.mlState && result.mlState !== 'ok') {
            if (result.mlState === 'error') {
                this._mlErrorCount = (this._mlErrorCount || 0) + 1;
                if (this._mlErrorCount === EngineMLBridge.ERROR_BADGE_AFTER && typeof DiagLog !== 'undefined') {
                    DiagLog.log('error', `ML inference failed ${EngineMLBridge.ERROR_BADGE_AFTER} samples in a row`);
                }
                if (this._mlErrorCount >= EngineMLBridge.ERROR_BADGE_AFTER && this._badgeEl) {
                    this._badgeEl.textContent = 'ML:ERR';
                    this._badgeEl.style.color = 'var(--color-caution-on-light)';
                    this._badgeEl.style.animation = '';
                }
            }
            document.dispatchEvent(new CustomEvent('engineml:result', { detail: result }));
            return;
        }
        if (result.mlState === 'ok') this._mlErrorCount = 0;

        // Update badge (on engine panel or status bar)
        if (this._badgeEl) {
            if (!result.windowReady) {
                this._badgeEl.textContent = `ML:${result.phase || '...'}`;
                this._badgeEl.style.color = 'var(--text-muted)';
            } else if (result._simulated ? result.anomaly : this._alertActive) {
                // Persistent alert (see _noteScore), named after its top feature when known.
                const label = !result._simulated && this._alertFeature
                    ? (EngineMLBridge.FEATURE_LABELS[this._alertFeature] || this._alertFeature)
                    : 'ALERT';
                this._badgeEl.textContent = `ML:${label}`;
                this._badgeEl.title = result._simulated ? '' : this._alertMessage();
                this._badgeEl.style.color = 'var(--status-danger)';
                this._badgeEl.style.animation = 'thermal-flash 1s infinite';
            } else {
                this._badgeEl.textContent = `ML:${result.phase || 'OK'}`;
                const ex = Array.isArray(result.excluded) && result.excluded.length
                    ? `${result.excluded.join(', ')} excluded from the ML score` : '';
                this._badgeEl.title = ex;
                this._badgeEl.style.color = 'var(--status-ok)';
                this._badgeEl.style.animation = '';
            }
        }

        document.dispatchEvent(new CustomEvent('engineml:result', { detail: result }));
    }
}

// Consecutive failed inferences (mlState "error") before the badge shows ML:ERR.
EngineMLBridge.ERROR_BADGE_AFTER = 5;
