/**
 * FlyTab — Fuel Overlay
 * Full-screen overlay for tic mark entry, tic vs tracked-fuel comparison, and fuel source management.
 * Same pattern as EnginePage: show/hide with buildDOM, reads from FuelEngine + FuelState.
 */

class FuelOverlay {
    /** K-factor outlier gate (Ruling 15d, PR #214 finding 4 + re-review ruling).
     *  Default: a leg whose tracked ÷ actual is more than KF_OUTLIER_FRAC off 1.0 is
     *  excluded. The gate is centred on the MEDIAN ratio of the candidate legs
     *  instead only when the median can be trusted: ≥ KF_MEDIAN_MIN_LEGS candidates
     *  AND (|median − 1| ≤ KF_OUTLIER_FRAC, OR (≥ KF_MEDIAN_SHIFT_MIN_LEGS
     *  candidates AND ≥ KF_MEDIAN_SHIFT_AGREE of them within KF_OUTLIER_FRAC of the
     *  median)). So a correction larger than 25 % needs ≥ 4 consistent legs, and two
     *  bad legs (e.g. APPLY-TIC top-offs) cannot become the median and push out a
     *  good one. */
    static KF_OUTLIER_FRAC = 0.25;
    static KF_MEDIAN_MIN_LEGS = 3;
    static KF_MEDIAN_SHIFT_MIN_LEGS = 4;
    static KF_MEDIAN_SHIFT_AGREE = 0.75;
    /** K-factor: the New K-Factor guidance needs at least this much actual burn over
     *  the counted legs (Ruling 16). */
    static KF_MIN_ACTUAL_GAL = 30;
    /** K-factor: a leg whose comms-gap burn (gap_burn_since_init_gal) exceeds
     *  max(KF_GAP_MIN_GAL, KF_GAP_FRAC × the leg's actual burn) is excluded. */
    static KF_GAP_MIN_GAL = 0.2;
    static KF_GAP_FRAC = 0.02;
    /** K-factor: a SET / CONFIRM re-entry this soon after the init a tic made, that put
     *  back the tic's gallons (within KF_REENTRY_SAME_GAL), is not a tracker reset: the
     *  CONFIRM FUEL STATE box left open over APPLY TIC did exactly that (tablet,
     *  2026-12-21: re-entries 4–69 s after the tic, within 0.06 gal). */
    static KF_REENTRY_MS = 5 * 60 * 1000;
    static KF_REENTRY_SAME_GAL = 0.15;
    /** A fuel stop dated more than this long before FUEL ADDED's date/time were filled
     *  in (show()) was entered after the fact: the tic reading on screen is not what
     *  the tanks held at that stop, so it is never used and tracked fuel is left alone. */
    static PAST_STOP_MS = 30 * 60 * 1000;
    /** A past stop is attached to the first tic measurement taken at or after its
     *  date/time (the reading after fuelling), if that is within this long. */
    static PAST_STOP_LINK_MS = 2 * 60 * 60 * 1000;
    /** A stop record and the history entry written in the same RECORD call (saved
     *  before measurement_id existed) are matched by time, this close. */
    static STOP_MATCH_MS = 5000;
    /** MEASUREMENT HISTORY ✕: how long DELETE? waits for the confirming tap, and the
     *  shortest gap after arming that counts as a second tap (not a double tap). */
    static DELETE_CONFIRM_MS = 4000;
    static DELETE_DOUBLE_TAP_MS = 400;

    constructor(container) {
        this._container = container;
        this._el = null;
        this._visible = false;
        this._dom = {};
        this._leftTic = 0;
        this._rightTic = 0;
        this._maxTic = 17;
        this._ticStep = 0.5;
        this._coefficients = FuelEngine.DEFAULT_COEFFICIENTS;
        this._shownAt = 0;
        this._applying = false;
        // Re-entrancy latch for _recordFuelStop(). That method is synchronous, so two
        // taps cannot overlap today; the latch is kept as a defensive guard in case an
        // await is ever reintroduced. A double tap is refused by the same-stop check
        // (same airport, date, time and gallons) instead.
        this._recording = false;
        // True once the pilot has moved a slider, typed in a tic field or tapped a
        // ± button since the current show(). show() restores the PREVIOUS
        // measurement into the tic fields, so a fuel stop recorded without touching
        // them would write the departure figure back as if it had just been measured;
        // _recordFuelStop() then saves the stop without using the reading.
        this._ticsTouchedSinceShow = false;
        // Which door the overlay was opened from. show() takes no argument from the
        // preflight call sites (MORE → Fuel Entry in tab-bar.js, the instrument-strip
        // fuel readout), where re-applying a restored reading is a legitimate
        // re-confirmation and must keep working. app.js's in-flight fuel-stop overlay
        // opens it with show({ requireFreshTics: true }): there the restored reading is
        // the DEPARTURE reading, and BOTH write paths into canonical FuelTankState —
        // _applyMeasurement() and _recordFuelStop() — must never write it (APPLY
        // refuses; RECORD saves the stop without it).
        this._requireFreshTics = false;
        // When show() filled in FUEL ADDED's date/time (ms); see PAST_STOP_MS.
        this._addFilledAt = Date.now();
        // When a MEASUREMENT HISTORY ✕ was last armed (see _wireConfirmDelete).
        this._delArmedAt = 0;
        this._buildDOM();
    }

    /* ------------------------------------------------------------------
     * DOM
     * ----------------------------------------------------------------*/
    _buildDOM() {
        // Load config
        try {
            if (typeof CockpitConfig !== 'undefined') {
                const tp = CockpitConfig.get('tic_polynomial')
                    || CockpitConfig.aircraft('tic_polynomial');
                if (tp) {
                    this._maxTic = tp.max_tic || 17;
                    if (tp.coefficients) this._coefficients = tp.coefficients;
                }
            }
        } catch (_) { /* use defaults */ }

        this._el = document.createElement('div');
        this._el.className = 'fuel-overlay';
        this._el.style.display = 'none';

        this._el.innerHTML = /* html */`
        <div class="fo-container">
            <div class="fo-header">
                <div class="fo-title">FUEL MEASUREMENT</div>
                <button class="btn-close ep-close fo-close" id="fo-close">✕</button>
            </div>

            <!-- A) TIC MARK INPUT -->
            <div class="fo-section-title">TIC MARK INPUT</div>
            <div class="fo-tic-row">
                <div class="fo-tank">
                    <div class="fo-tank-label">LEFT TANK</div>
                    <input type="range" class="fo-slider" id="fo-left-slider"
                           min="0" max="${this._maxTic}" step="${this._ticStep}" value="0">
                    <div class="fo-fine-row">
                        <button class="fo-fine-btn" id="fo-left-minus">\u2212</button>
                        <input type="number" class="fo-tic-input" id="fo-left-input"
                               min="0" max="${this._maxTic}" step="${this._ticStep}" value="0">
                        <button class="fo-fine-btn" id="fo-left-plus">+</button>
                    </div>
                    <div class="fo-gal-display" id="fo-left-gal">0.0 gal</div>
                </div>
                <div class="fo-tank">
                    <div class="fo-tank-label">RIGHT TANK</div>
                    <input type="range" class="fo-slider" id="fo-right-slider"
                           min="0" max="${this._maxTic}" step="${this._ticStep}" value="0">
                    <div class="fo-fine-row">
                        <button class="fo-fine-btn" id="fo-right-minus">\u2212</button>
                        <input type="number" class="fo-tic-input" id="fo-right-input"
                               min="0" max="${this._maxTic}" step="${this._ticStep}" value="0">
                        <button class="fo-fine-btn" id="fo-right-plus">+</button>
                    </div>
                    <div class="fo-gal-display" id="fo-right-gal">0.0 gal</div>
                </div>
            </div>
            <div class="fo-total-row">
                TOTAL: <span id="fo-total-gal" class="fo-total-val">0.0</span> gal
            </div>
            <div class="fo-dropped-burn-row" id="fo-dropped-burn-row" style="display:none;">
                <div>Possible under-tracked burn during a comms gap: <span id="fo-dropped-burn-val">0.0</span> gal</div>
                <div class="fo-manual-row">
                    <input type="number" class="fo-manual-input" id="fo-dropped-burn-input"
                           min="0" max="${this._droppedBurnMaxGal()}" step="0.1" value="0"
                           aria-label="Correction amount, gallons">
                    <button class="fo-manual-btn fo-set-btn" id="fo-dropped-burn-apply">APPLY CORRECTION</button>
                </div>
                <div class="fo-add-status" id="fo-dropped-burn-status"></div>
            </div>

            <!-- B) TIC vs TRACKED COMPARISON (tracked = tablet FuelTankState) -->
            <div class="fo-edm-section" id="fo-edm-section" style="display:none;">
                <div class="fo-section-title">TIC vs TRACKED</div>
                <div class="fo-edm-row">
                    <div class="fo-edm-item">
                        <div class="fo-edm-label">TIC</div>
                        <div class="fo-edm-val" id="fo-edm-tic">--</div>
                    </div>
                    <div class="fo-edm-item">
                        <div class="fo-edm-label" id="fo-edm-tracked-label">TRACKED</div>
                        <div class="fo-edm-val" id="fo-edm-tracked">--</div>
                    </div>
                    <div class="fo-edm-item">
                        <div class="fo-edm-label">VARIANCE</div>
                        <div class="fo-edm-val" id="fo-edm-var">--</div>
                    </div>
                    <div class="fo-edm-item">
                        <div class="fo-edm-label">ACCURACY</div>
                        <div class="fo-edm-badge" id="fo-edm-grade">--</div>
                    </div>
                </div>
                <div class="fo-edm-d180" id="fo-edm-d180" style="display:none;"></div>
            </div>

            <!-- C) ACTIVE FUEL SOURCE -->
            <div class="fo-section-title">ACTIVE FUEL SOURCE</div>
            <div class="fo-source-chain" id="fo-source-chain">
                <span class="fo-source-chip" data-src="manual">MANUAL</span>
                <span class="fo-source-sep">\u203A</span>
                <span class="fo-source-chip" data-src="tank_state">TRACKED</span>
                <span class="fo-source-sep">\u203A</span>
                <span class="fo-source-chip" data-src="capacity">CAPACITY</span>
            </div>
            <div class="fo-source-display" id="fo-source-display">-- gal (--)</div>
            <div class="fo-manual-row">
                <input type="number" class="fo-manual-input" id="fo-manual-input"
                       placeholder="Manual gal" min="0" max="200" step="0.1">
                <button class="fo-manual-btn fo-set-btn" id="fo-manual-set">SET</button>
                <button class="fo-manual-btn fo-clear-btn" id="fo-manual-clear">CLEAR</button>
            </div>

            <!-- D) APPLY -->
            <button class="fo-apply-btn" id="fo-apply">APPLY TIC MEASUREMENT</button>
            <!-- Reuses .fo-add-status styling (hidden while empty) so a refused APPLY
                 explains itself instead of silently doing nothing. -->
            <div class="fo-add-status" id="fo-apply-status"></div>

            <!-- E) FUEL ADDED -->
            <div class="fo-section-title">FUEL ADDED</div>
            <div class="fo-add-fields">
                <div class="fo-add-row">
                    <input type="text" class="fo-add-input fo-add-airport" id="fo-add-airport"
                           placeholder="Airport (e.g. KPAO)" maxlength="10" autocomplete="off"
                           autocorrect="off" autocapitalize="characters" spellcheck="false">
                    <input type="date" class="fo-add-input" id="fo-add-date">
                    <input type="time" class="fo-add-input" id="fo-add-time">
                </div>
                <div class="fo-add-row">
                    <input type="number" class="fo-add-input" id="fo-add-gal"
                           placeholder="Total gal added" min="0" max="100" step="0.1">
                    <input type="number" class="fo-add-input" id="fo-add-price"
                           placeholder="$/gal (optional)" min="0" max="20" step="0.01">
                </div>
                <div class="fo-add-row">
                    <input type="number" class="fo-add-input" id="fo-add-gal-l"
                           placeholder="L tank gal (optional)" min="0" max="100" step="0.1">
                    <input type="number" class="fo-add-input" id="fo-add-gal-r"
                           placeholder="R tank gal (optional)" min="0" max="100" step="0.1">
                </div>
                <button class="fo-apply-btn fo-add-record-btn" id="fo-add-record">RECORD FUEL STOP</button>
                <div class="fo-add-status" id="fo-add-status"></div>
            </div>

            <!-- F) MEASUREMENT HISTORY -->
            <div class="fo-section-title">MEASUREMENT HISTORY</div>
            <div class="fo-hist-wrapper">
                <table class="fo-hist-table">
                    <thead>
                        <tr>
                            <th>DATE / TIME</th>
                            <th>TIC (gal)</th>
                            <th>TRACKED (gal)</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody id="fo-hist-body"></tbody>
                </table>
            </div>

            <!-- G) K-FACTOR CALCULATOR -->
            <div class="fo-section-title">K-FACTOR CALCULATOR</div>
            <div class="fo-kfactor-panel" id="fo-kfactor-panel">
                <div class="fo-kfactor-row">
                    <div class="fo-kfactor-item">
                        <div class="fo-kfactor-label">ACTUAL USED (tic + fuel stops)</div>
                        <div class="fo-kfactor-val" id="fo-kf-filled">-- gal</div>
                    </div>
                    <div class="fo-kfactor-item">
                        <div class="fo-kfactor-label">TRACKED USED (fuel flow)</div>
                        <div class="fo-kfactor-val" id="fo-kf-used">-- gal</div>
                    </div>
                    <div class="fo-kfactor-item">
                        <div class="fo-kfactor-label">K-FACTOR RATIO</div>
                        <div class="fo-kfactor-val fo-kfactor-ratio" id="fo-kf-ratio">--</div>
                    </div>
                </div>
                <div class="fo-kfactor-guidance" id="fo-kf-guidance"></div>
                <div class="fo-kfactor-excluded" id="fo-kf-excluded" style="display:none;"></div>
                <div class="fo-kfactor-note">
                    Ratio = Tracked used ÷ Actual used, over the legs between tic measurements. Tracked burn
                    is integrated from the D-180 fuel-flow reading.
                    Dynon's rule (FlightDEK-D180 Installation Guide, p. 6-14):
                    if GALS USED reads higher than you expect, increase the K-factor. So
                    New K-factor = Current K-factor × Ratio. A leg counts only with fuel tracked the whole way
                    (no SET or CONFIRM in between, not unconfirmed) and tracked within 25% of actual; the
                    change is suggested once the counted legs add up to 30 gal.
                </div>
            </div>
        </div>`;

        this._container.appendChild(this._el);

        // Cache DOM refs
        this._dom = {
            leftSlider: this._el.querySelector('#fo-left-slider'),
            leftInput: this._el.querySelector('#fo-left-input'),
            leftGal: this._el.querySelector('#fo-left-gal'),
            rightSlider: this._el.querySelector('#fo-right-slider'),
            rightInput: this._el.querySelector('#fo-right-input'),
            rightGal: this._el.querySelector('#fo-right-gal'),
            totalGal: this._el.querySelector('#fo-total-gal'),
            droppedBurnRow: this._el.querySelector('#fo-dropped-burn-row'),
            droppedBurnVal: this._el.querySelector('#fo-dropped-burn-val'),
            droppedBurnInput: this._el.querySelector('#fo-dropped-burn-input'),
            droppedBurnApply: this._el.querySelector('#fo-dropped-burn-apply'),
            droppedBurnStatus: this._el.querySelector('#fo-dropped-burn-status'),
            edmSection: this._el.querySelector('#fo-edm-section'),
            edmTic: this._el.querySelector('#fo-edm-tic'),
            edmTracked: this._el.querySelector('#fo-edm-tracked'),
            edmTrackedLabel: this._el.querySelector('#fo-edm-tracked-label'),
            edmD180: this._el.querySelector('#fo-edm-d180'),
            edmVar: this._el.querySelector('#fo-edm-var'),
            edmGrade: this._el.querySelector('#fo-edm-grade'),
            sourceChain: this._el.querySelector('#fo-source-chain'),
            sourceDisplay: this._el.querySelector('#fo-source-display'),
            manualInput: this._el.querySelector('#fo-manual-input'),
            // Fuel-add section
            addAirport: this._el.querySelector('#fo-add-airport'),
            addDate: this._el.querySelector('#fo-add-date'),
            addTime: this._el.querySelector('#fo-add-time'),
            addGal: this._el.querySelector('#fo-add-gal'),
            addGalL: this._el.querySelector('#fo-add-gal-l'),
            addGalR: this._el.querySelector('#fo-add-gal-r'),
            addPrice: this._el.querySelector('#fo-add-price'),
            addRecord: this._el.querySelector('#fo-add-record'),
            addStatus: this._el.querySelector('#fo-add-status'),
            applyStatus: this._el.querySelector('#fo-apply-status'),
            histBody:  this._el.querySelector('#fo-hist-body'),
            kfFilled:  this._el.querySelector('#fo-kf-filled'),
            kfUsed:    this._el.querySelector('#fo-kf-used'),
            kfRatio:   this._el.querySelector('#fo-kf-ratio'),
            kfGuidance: this._el.querySelector('#fo-kf-guidance'),
            kfExcluded: this._el.querySelector('#fo-kf-excluded'),
        };

        // Wire close
        wireTap(this._el.querySelector('#fo-close'), () => this.hide());

        // Wire left tank controls
        // Every one of these fires only on real pilot interaction, so each marks the
        // reading as entered during THIS session (see _ticsTouchedSinceShow). The ±
        // buttons mark even when the value is clamped or lands back where it started —
        // that is what lets a pilot confirm a reading that legitimately equals the
        // restored one.
        this._dom.leftSlider.addEventListener('input', (e) => {
            this._ticsTouchedSinceShow = true;
            this._leftTic = parseFloat(e.target.value);
            this._dom.leftInput.value = this._leftTic;
            this._updateDisplay();
        });
        this._dom.leftInput.addEventListener('input', (e) => {
            this._ticsTouchedSinceShow = true;
            const raw = parseFloat(e.target.value) || 0;
            this._leftTic = Math.min(this._maxTic, Math.max(0, Math.round(raw / this._ticStep) * this._ticStep));
            this._dom.leftSlider.value = this._leftTic;
            this._updateDisplay();
        });
        wireTap(this._el.querySelector('#fo-left-minus'), () => {
            this._ticsTouchedSinceShow = true;
            this._leftTic = Math.max(0, Math.round((this._leftTic - this._ticStep) / this._ticStep) * this._ticStep);
            this._dom.leftSlider.value = this._leftTic;
            this._dom.leftInput.value = this._leftTic;
            this._updateDisplay();
        });
        wireTap(this._el.querySelector('#fo-left-plus'), () => {
            this._ticsTouchedSinceShow = true;
            this._leftTic = Math.min(this._maxTic, Math.round((this._leftTic + this._ticStep) / this._ticStep) * this._ticStep);
            this._dom.leftSlider.value = this._leftTic;
            this._dom.leftInput.value = this._leftTic;
            this._updateDisplay();
        });

        // Wire right tank controls (same _ticsTouchedSinceShow contract as the left)
        this._dom.rightSlider.addEventListener('input', (e) => {
            this._ticsTouchedSinceShow = true;
            this._rightTic = parseFloat(e.target.value);
            this._dom.rightInput.value = this._rightTic;
            this._updateDisplay();
        });
        this._dom.rightInput.addEventListener('input', (e) => {
            this._ticsTouchedSinceShow = true;
            const raw = parseFloat(e.target.value) || 0;
            this._rightTic = Math.min(this._maxTic, Math.max(0, Math.round(raw / this._ticStep) * this._ticStep));
            this._dom.rightSlider.value = this._rightTic;
            this._updateDisplay();
        });
        wireTap(this._el.querySelector('#fo-right-minus'), () => {
            this._ticsTouchedSinceShow = true;
            this._rightTic = Math.max(0, Math.round((this._rightTic - this._ticStep) / this._ticStep) * this._ticStep);
            this._dom.rightSlider.value = this._rightTic;
            this._dom.rightInput.value = this._rightTic;
            this._updateDisplay();
        });
        wireTap(this._el.querySelector('#fo-right-plus'), () => {
            this._ticsTouchedSinceShow = true;
            this._rightTic = Math.min(this._maxTic, Math.round((this._rightTic + this._ticStep) / this._ticStep) * this._ticStep);
            this._dom.rightSlider.value = this._rightTic;
            this._dom.rightInput.value = this._rightTic;
            this._updateDisplay();
        });

        // Wire manual override
        wireTap(this._el.querySelector('#fo-manual-set'), () => {
            const val = parseFloat(this._dom.manualInput.value);
            if (val > 0) {
                FuelState.setManualOverride(val);
                this._updateSourceDisplay();
                window.dispatchEvent(new CustomEvent('fuelstate:changed'));
            }
        });
        wireTap(this._el.querySelector('#fo-manual-clear'), () => {
            FuelState.clearManualOverride();
            this._dom.manualInput.value = '';
            this._updateSourceDisplay();
            window.dispatchEvent(new CustomEvent('fuelstate:changed'));
        });

        // Wire dropped-burn correction (applied on the tablet's FuelTankState only).
        wireTap(this._el.querySelector('#fo-dropped-burn-apply'), () => {
            this._applyDroppedBurnCorrection();
        });

        // Wire apply
        wireTap(this._el.querySelector('#fo-apply'), () => {
            this._applyMeasurement();
        });

        // Gallons typed into FUEL ADDED change what the tic should read (tracked +
        // pumped), so the TIC vs TRACKED block re-grades as they are typed.
        this._dom.addGal.addEventListener('input', () => this._updateTrackedComparison());

        // Wire fuel-add record button
        wireTap(this._el.querySelector('#fo-add-record'), () => {
            this._recordFuelStop();
        });
    }

    /* ------------------------------------------------------------------
     * Show / Hide
     * ----------------------------------------------------------------*/
    /**
     * @param {object}  [opts]
     * @param {boolean} [opts.requireFreshTics=false]
     *        Set by the in-flight fuel-stop path only (app.js _showFuelStopOverlay's
     *        "Measure & Record Fuel" button). When set, APPLY as well as RECORD refuse
     *        to write canonical FuelTankState from a reading the pilot did not enter or
     *        confirm during this session. Left unset by the preflight call sites
     *        (tab-bar.js MORE → Fuel Entry, instrument-strip.js), where re-applying the
     *        restored reading is the intended way to re-confirm it.
     */
    show(opts = {}) {
        // A restored reading is NOT a reading taken now. Recording a fuel stop needs a
        // measurement the pilot entered or confirmed during this session, so every
        // show() starts untouched — including the show() the fuel-stop overlay's
        // "Measure & Record Fuel" button triggers (app.js _showFuelStopOverlay).
        this._ticsTouchedSinceShow = false;
        this._requireFreshTics = !!(opts && opts.requireFreshTics);

        // Restore previous tic values
        const prev = Settings.fuelMeasurement;
        if (prev) {
            this._leftTic = prev.left_tic ?? 0;
            this._rightTic = prev.right_tic ?? 0;
        }
        this._dom.leftSlider.value = this._leftTic;
        this._dom.leftInput.value = this._leftTic;
        this._dom.rightSlider.value = this._rightTic;
        this._dom.rightInput.value = this._rightTic;

        // Restore manual override display
        const manual = Settings.fuelManualOverride;
        if (manual != null && manual > 0) {
            this._dom.manualInput.value = manual;
        }

        this._refreshDroppedBurnRow();

        // Auto-fill fuel-add date/time with current local time
        const now = new Date();
        // When the date/time were filled in: a stop dated well before this is a past
        // stop (see PAST_STOP_MS). Compared with this, not with the time RECORD is
        // tapped, so a form left open while fuelling still records a stop at the pump.
        this._addFilledAt = now.getTime();
        const pad = n => String(n).padStart(2, '0');
        this._dom.addDate.value =
            `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        this._dom.addTime.value =
            `${pad(now.getHours())}:${pad(now.getMinutes())}`;

        // Auto-fill airport from active plan destination (if available)
        if (!this._dom.addAirport.value) {
            try {
                const plan = window.app?.activePlan || window.app?.flightPlan;
                if (plan?.waypoints?.length) {
                    const dest = plan.waypoints[plan.waypoints.length - 1];
                    this._dom.addAirport.value = (dest.icao || dest.name || '').toUpperCase();
                }
            } catch (_) { /* no plan */ }
        }

        // Clear previous status
        this._dom.addStatus.textContent = '';
        if (this._dom.applyStatus) this._dom.applyStatus.textContent = '';

        this._updateDisplay();
        this._updateSourceDisplay();
        this._renderHistory();
        this._renderKFactor();
        this._el.style.display = 'flex';
        this._visible = true;
        this._shownAt = Date.now();
    }

    hide() {
        this._el.style.display = 'none';
        this._visible = false;
    }

    get visible() { return this._visible; }

    /* ------------------------------------------------------------------
     * Display updates
     * ----------------------------------------------------------------*/
    _updateDisplay() {
        const leftGal = FuelEngine.ticToGallons(this._leftTic, this._coefficients);
        const rightGal = FuelEngine.ticToGallons(this._rightTic, this._coefficients);
        const total = leftGal + rightGal;
        const cap = (typeof FuelTankState !== 'undefined') ? FuelTankState.perSideCapGal(18) : 18;

        this._dom.leftGal.textContent = leftGal.toFixed(1) + ' gal';
        this._dom.leftGal.classList.toggle('fo-gal-implausible', leftGal > cap);
        this._dom.rightGal.textContent = rightGal.toFixed(1) + ' gal';
        this._dom.rightGal.classList.toggle('fo-gal-implausible', rightGal > cap);
        this._dom.totalGal.textContent = total.toFixed(1);

        // Tic vs tracked comparison
        this._updateTrackedComparison();
    }

    /**
     * Surface any dropped-burn estimate from FuelTankState (comms-gap tracking) and
     * pre-fill the correction input with it. Called on show() and again after
     * _applyDroppedBurnCorrection() so the row reflects what's actually left to
     * reconcile rather than the value it had when the overlay was opened.
     */
    _refreshDroppedBurnRow() {
        try {
            const tankState = (typeof FuelTankState !== 'undefined') ? FuelTankState.getState() : null;
            const dropped = tankState?.dropped_burn_estimate_gal ?? 0;
            const localPending = dropped > 0.05;

            if (localPending) {
                this._dom.droppedBurnVal.textContent = dropped.toFixed(2);
                this._dom.droppedBurnRow.style.display = '';
                this._dom.droppedBurnInput.disabled = false;
                // Don't clobber a value the pilot is actively editing.
                if (document.activeElement !== this._dom.droppedBurnInput) {
                    this._dom.droppedBurnInput.value = dropped.toFixed(1);
                }
                this._dom.droppedBurnApply.textContent = 'APPLY CORRECTION';
            } else {
                this._dom.droppedBurnRow.style.display = 'none';
            }
        } catch (_) { /* FuelTankState unavailable */ }
    }

    /**
     * The tablet's tracked fuel on board: FuelTankState left + right, rounded to
     * 0.1 gal like a measurement's total_gal. Null when nothing is tracked. A manual
     * override is deliberately NOT used here: it is a pilot entry, not a measurement.
     * `stale` reuses FuelState.getCurrentFuel()'s rule (FuelTankState.needsConfirmation()).
     * `since` is the FuelTankState init this figure counts from (initialized_at);
     * `droppedApplied` the dropped-burn corrections applied since then (0 when the
     * stored state predates that field). `flowBurn` is the fuel-flow burn since that
     * init: burned_since_init_gal − droppedApplied. It counts burn charged to a tank
     * already floored at 0, which the tank total cannot show. Null when the stored
     * state predates burned_since_init_gal. `gapBurn` is the comms-gap burn estimated
     * since that init, applied or not (gap_burn_since_init_gal); null when the stored
     * state predates that field.
     * `staleReason` says why `stale` (null when not): 'flow_lost' (fuel-flow data lost
     * or stuck with the engine running: flow_lost_at), 'unbooked' (running time not yet
     * booked as burn: engine.pending_gap_ms > 0), 'age' (no sample for
     * FuelTankState.STALE_MS, nothing else wrong) or 'other' (e.g. no valid tank).
     * `engineState` is the engine model's state ('off' | 'running' | 'unknown'), null
     * when the stored state has no engine model.
     * @returns {{gal: number, stale: boolean, since: (string|null), droppedApplied: number,
     *            flowBurn: (number|null), gapBurn: (number|null),
     *            staleReason: (string|null), engineState: (string|null)}|null}
     */
    _trackedTotal() {
        try {
            if (typeof FuelTankState === 'undefined') return null;
            const st = FuelTankState.getState();
            if (!st) return null;
            const gal = Math.round((st.left_gal + st.right_gal) * 10) / 10;
            if (!Number.isFinite(gal)) return null;
            let stale = false;
            try { stale = !!FuelTankState.needsConfirmation(); } catch (_) { stale = false; }
            const since = st.initialized_at ?? null;
            const droppedApplied = (typeof st.dropped_applied_since_init_gal === 'number' &&
                Number.isFinite(st.dropped_applied_since_init_gal)) ? st.dropped_applied_since_init_gal : 0;
            const burned = st.burned_since_init_gal;
            const flowBurn = (typeof burned === 'number' && Number.isFinite(burned))
                ? Math.max(0, burned - droppedApplied) : null;
            const g = st.gap_burn_since_init_gal;
            const gapBurn = (typeof g === 'number' && Number.isFinite(g)) ? Math.max(0, g) : null;
            const engineState = (st.engine && typeof st.engine.state === 'string') ? st.engine.state : null;
            let staleReason = null;
            if (stale) {
                const lastMs = st.last_sample_at ? new Date(st.last_sample_at).getTime() : NaN;
                const staleMs = Number.isFinite(FuelTankState.STALE_MS) ? FuelTankState.STALE_MS : 45 * 60 * 1000;
                if (st.flow_lost_at) staleReason = 'flow_lost';
                else if (st.engine && Number(st.engine.pending_gap_ms) > 0) staleReason = 'unbooked';
                else if (st.requires_confirm && (st.active_tank === 'L' || st.active_tank === 'R') &&
                    Number.isFinite(lastMs) && Date.now() - lastMs > staleMs) staleReason = 'age';
                else staleReason = 'other';
            }
            return { gal, stale, since, droppedApplied, flowBurn, gapBurn, staleReason, engineState };
        } catch (_) { return null; }
    }

    /** Valid gallons in FUEL ADDED (a number > 0), else 0. */
    _addedGallons() {
        const v = parseFloat(this._dom.addGal ? this._dom.addGal.value : '');
        return (Number.isFinite(v) && v > 0) ? v : 0;
    }

    /**
     * TIC | TRACKED | VARIANCE (TIC − TRACKED) | ACCURACY, plus a smaller
     * "D-180: <x> gal" line when the D-180's own fuel figure is fresh. Hidden when
     * there is no tracked tank state to compare with. With gallons in FUEL ADDED the
     * tic is graded against tracked + those gallons (what a fuel stop should read),
     * labelled "TRACKED + x ADDED".
     */
    _updateTrackedComparison() {
        const tracked = this._trackedTotal();
        if (!tracked) {
            this._dom.edmSection.style.display = 'none';
            return;
        }
        this._dom.edmSection.style.display = '';
        const added = this._addedGallons();
        const ref = Math.round((tracked.gal + added) * 10) / 10;
        const m = FuelEngine.createMeasurement(
            this._leftTic, this._rightTic, this._coefficients, null, ref
        );
        this._dom.edmTic.textContent = m.total_gal.toFixed(1) + ' gal';
        if (this._dom.edmTrackedLabel) {
            this._dom.edmTrackedLabel.textContent =
                added > 0 ? `TRACKED + ${added.toFixed(1)} ADDED` : 'TRACKED';
        }
        this._dom.edmTracked.textContent = ref.toFixed(1) + ' gal' +
            (tracked.stale ? ' (UNCONFIRMED)' : '');
        if (m.variance_gal != null) {
            this._dom.edmVar.textContent = (m.variance_gal > 0 ? '+' : '') + m.variance_gal.toFixed(1) + ' gal';
            const grade = m.accuracy || 'check';
            this._dom.edmGrade.textContent = grade.toUpperCase();
            this._dom.edmGrade.className = 'fo-edm-badge fo-grade-' + grade;
        } else {
            // Tracked 0.0 gal: createMeasurement() grades only against a positive figure.
            this._dom.edmVar.textContent = '--';
            this._dom.edmGrade.textContent = '--';
            this._dom.edmGrade.className = 'fo-edm-badge';
        }

        const d180 = this._resolveD180Fuel();
        if (d180 != null) {
            // Label at 700, the number a data value at 900 (.fo-edm-d180-val).
            this._dom.edmD180.innerHTML =
                `<span class="fo-edm-d180-lbl">D-180:</span> <span class="fo-edm-d180-val">${d180.toFixed(1)} gal</span>`;
            this._dom.edmD180.style.display = '';
        } else {
            this._dom.edmD180.textContent = '';
            this._dom.edmD180.style.display = 'none';
        }
    }

    _updateSourceDisplay() {
        const { gallons, source, stale } = FuelState.getCurrentFuel();
        const label = source === 'tank_state' ? 'TRACKED' : source.toUpperCase();
        this._dom.sourceDisplay.textContent =
            `${gallons.toFixed(1)} gal (${label})` + (stale ? ' \u00B7 UNCONFIRMED' : '');

        // Highlight active chip in priority chain
        const chips = this._dom.sourceChain.querySelectorAll('.fo-source-chip');
        chips.forEach(chip => {
            chip.classList.toggle('fo-source-active', chip.dataset.src === source);
        });
    }

    /**
     * Returns an error message if either tank's CURRENT tic-derived gallons
     * exceeds capacity, else null. A single shared check so _applyMeasurement()
     * and _recordFuelStop() can't drift apart. Both run it immediately before
     * their (synchronous) write, so it validates the value actually written.
     */
    _ticCapacityError() {
        const leftGal = FuelEngine.ticToGallons(this._leftTic, this._coefficients);
        const rightGal = FuelEngine.ticToGallons(this._rightTic, this._coefficients);
        const cap = (typeof FuelTankState !== 'undefined') ? FuelTankState.perSideCapGal(18) : 18;
        if (leftGal > cap || rightGal > cap) {
            return `Tic reading implies ${Math.max(leftGal, rightGal).toFixed(1)} gal in one tank, more than it can hold (${cap.toFixed(0)} gal)`;
        }
        return null;
    }

    /* ------------------------------------------------------------------
     * Apply measurement
     * ----------------------------------------------------------------*/
    _applyMeasurement() {
        // Guard against tap-through: ignore if overlay just opened (< 600ms ago)
        if (Date.now() - this._shownAt < 600) return;
        // Re-entrancy latch. APPLY is synchronous (no network wait), so this is
        // defensive: it refuses a re-entrant call made from inside the write path.
        if (this._applying) return;

        // Opened from the in-flight fuel-stop overlay: APPLY writes canonical
        // FuelTankState (init() → fresh initialized_at) exactly as RECORD does, and that
        // timestamp is the only thing app.js's Continue gate checks. show() restored the
        // DEPARTURE reading into the tic fields, so tapping this button without touching
        // a control would report "Measured: <departure gallons>" over tanks that have
        // since burned down — the same defect as the record path, on the larger button.
        // Refuse here, before any write, so FuelState,
        // FuelTankState and initialized_at are all left byte-identical.
        // A reading that genuinely equals the restored one is confirmed the same way as
        // for RECORD: any ± nudge or slider touch sets the flag, so a + then − round trip
        // (or − then + at max tic, where + is clamped) counts and a correct entry is
        // never made impossible.
        // Preflight (MORE → Fuel Entry, instrument strip) leaves _requireFreshTics false,
        // so re-applying a restored reading there keeps working unchanged.
        if (this._requireFreshTics && !this._ticsTouchedSinceShow) {
            this._setApplyStatus(
                'Enter this stop’s tic-mark reading above (nudge ± to confirm an unchanged value) before applying',
                'error');
            return;
        }

        const capError = this._ticCapacityError();
        if (capError) {
            this._setApplyStatus(`${capError} — check the tic reading before applying`, 'error');
            return;
        }

        this._applying = true;
        try {
            // Both figures are taken BEFORE FuelTankState.init() below overwrites the
            // tracked state with this tic reading.
            const m = this._createRecordedMeasurement();
            FuelState.saveMeasurement(m);
            if (typeof FuelTankState !== 'undefined') {
                const existing = FuelTankState.getState();
                FuelTankState.init(m.left_gal, m.right_gal, existing?.active_tank ?? 'L', 'tic');
                m.tank_init_at = FuelTankState.getState()?.initialized_at ?? null;
                // Belt-and-suspenders: re-dispatch so the gauge widget re-renders even
                // if the synchronous dispatch inside init() was swallowed by the WebView.
                window.dispatchEvent(new CustomEvent('fueltankstate:changed'));
            }
            window.dispatchEvent(new CustomEvent('fuelstate:changed'));
            this._updateSourceDisplay();
            this._syncMeasurement(m);
            this._renderHistory();
            this.hide();
        } catch (err) {
            console.error('[FuelOverlay] applyMeasurement failed:', err);
        } finally {
            this._applying = false;
        }
    }

    /**
     * A measurement record for the current tic reading. tracked_gal is the tablet's
     * tracked total (null when nothing is tracked) and must be read before the tic
     * re-initialises FuelTankState; edm_gal is the D-180's own fuel figure when
     * fresh, else null. variance_gal / variance_pct / accuracy grade the tic
     * against tracked_gal + `addedGal` (the gallons pumped, for a fuel stop: the tic
     * is taken after fuelling, tracked_gal before it).
     * For the K-factor (all read with tracked_gal, before the re-init):
     *   tracked_since  — FuelTankState.initialized_at that tracked_gal counts from
     *   tracked_stale  — tracked_gal was unconfirmed (needsConfirmation())
     *   tracked_stale_reason — why (see _trackedTotal staleReason), null when not stale
     *   tracked_engine_state — the engine model's state then ('off' | 'running' | 'unknown')
     *   dropped_applied_since_init_gal — applied dropped-burn gallons inside tracked_gal
     *   flow_burn_since_init_gal — fuel-flow burn since tracked_since
     *                    (burned_since_init_gal − dropped_applied_since_init_gal;
     *                    null when the stored state predates burned_since_init_gal)
     *   gap_burn_since_init_gal — comms-gap burn estimated since tracked_since,
     *                    applied or not (null when the stored state predates it)
     * (null / null / 0 / null / null when nothing is tracked). The caller adds tank_init_at,
     * the init this measurement creates, after FuelTankState.init().
     * @param {number} [addedGal=0] - gallons pumped (RECORD FUEL STOP), else 0
     */
    _createRecordedMeasurement(addedGal = 0) {
        const tracked = this._trackedTotal();
        const ref = tracked ? Math.round((tracked.gal + (addedGal > 0 ? addedGal : 0)) * 10) / 10 : null;
        const m = FuelEngine.createMeasurement(
            this._leftTic, this._rightTic, this._coefficients, this._resolveD180Fuel(), ref);
        m.tracked_gal = tracked ? tracked.gal : null;
        m.tracked_since = tracked ? tracked.since : null;
        m.tracked_stale = tracked ? tracked.stale : null;
        m.tracked_stale_reason = tracked ? tracked.staleReason : null;
        m.tracked_engine_state = tracked ? tracked.engineState : null;
        m.dropped_applied_since_init_gal = tracked ? tracked.droppedApplied : 0;
        m.flow_burn_since_init_gal = tracked ? tracked.flowBurn : null;
        m.gap_burn_since_init_gal = tracked ? tracked.gapBurn : null;
        m.tank_init_at = null;
        return m;
    }

    /**
     * The Dynon D-180's own fuel-remaining figure (data.Fuel_Remaining) from a fresh
     * engine panel (polled within FuelState.EDM_FRESHNESS_MS) whose frame carries a
     * current EDM row (EngineClient.edmCurrent: the Pi keeps resending its last row
     * after the EDM goes quiet), else null. Synchronous: no file-server or CSV
     * lookup, so APPLY TIC never waits on the network.
     */
    _resolveD180Fuel() {
        try {
            const panel = window.enginePanel;
            if (panel && panel.lastData && panel.lastPollTime &&
                (Date.now() - panel.lastPollTime) < FuelState.EDM_FRESHNESS_MS &&
                (typeof EngineClient === 'undefined' || EngineClient.edmCurrent(panel.lastData))) {
                const val = FuelEngine.extractEdmFuel(panel.lastData);
                if (val > 0) return val;
            }
        } catch (_) { /* no engine data */ }
        return null;
    }

    _recordFuelStop() {
        // Defensive re-entrancy latch (see the constructor). This method has no await,
        // so a second RECORD tap runs only after the first has finished; a duplicate is
        // refused by the same-stop check below, not by this latch.
        if (this._recording) return;

        const gallons = parseFloat(this._dom.addGal.value);
        if (!gallons || gallons <= 0) {
            this._setAddStatus('Enter gallons added', 'error');
            return;
        }
        const airport = this._dom.addAirport.value.trim().toUpperCase();
        const date = this._dom.addDate.value;
        const time = this._dom.addTime.value;
        const priceRaw = parseFloat(this._dom.addPrice.value);
        const price = priceRaw > 0 ? priceRaw : null;
        const stopMs = this._stopTimeMs(date, time);

        // A stop dated well before the form was filled in was entered after the fact
        // (2026-12-20: a 12-18 stop entered two days later reset tracked fuel to the
        // post-fuelling tic, 22.9 → 36.0 gal). Its tic reading is not what the tanks
        // hold now, so it is never used and tracked fuel is left alone.
        const past = stopMs != null && stopMs < this._addFilledAt - FuelOverlay.PAST_STOP_MS;
        // Tic marks are optional. They reset tracked fuel only at the pump, and only
        // when entered or confirmed on THIS visit: show() restores the previous
        // measurement into the tic fields, so an untouched reading is the departure
        // reading, and writing it would re-stamp initialized_at — the in-flight
        // fuel-stop overlay's Continue gate — over a measurement that never happened.
        // A touched 0/0 is treated as not entered: ticToGallons(0) is the polynomial's
        // non-zero intercept (~2.24 gal/tank), not empty tanks.
        const useTics = !past && this._ticsTouchedSinceShow &&
            !(this._leftTic === 0 && this._rightTic === 0);

        const stops = this._loadStops();
        const history = this._loadHistory();
        const dupIdx = stops.findIndex(s => s && typeof s === 'object' &&
            (s.airport || '') === airport && s.date === date && s.time === time &&
            Number(s.gallons) === gallons);
        const dup = dupIdx >= 0 ? stops[dupIdx] : null;
        // Same airport, date, time and gallons: the same stop entered again (a double
        // tap, or re-entering it to attach it). Its gallons are already in a history
        // entry once it is attached, so it is refused rather than counted twice; an
        // unattached one is attached by the paths below instead of being duplicated.
        if (dup && (this._isStopAttached(dup, history) || (!useTics && !past))) {
            this._setAddStatus('This fuel stop is already recorded', 'error');
            return;
        }
        if (useTics) {
            const capError = this._ticCapacityError();
            if (capError) {
                this._setAddStatus(`${capError} — check the tic reading before recording`, 'error');
                return;
            }
        }

        const record = {
            ...(dup || {}),
            airport, date, time, gallons,
            price_per_gallon: price ?? dup?.price_per_gallon ?? null,
            saved_at: new Date().toISOString(),
            stop_at: stopMs != null ? new Date(stopMs).toISOString() : null,
            measurement_id: null,
        };

        this._recording = true;
        try {
            let msg;
            if (useTics) {
                // At the pump with a fresh reading: reset tracked fuel from the
                // tic-mark reading entered above (§A), exactly like _applyMeasurement()
                // does — never computed from "previous + added." The measurement record
                // (tracked_gal, edm_gal) is taken before init() re-initialises the
                // tracked state. It also goes into flypi_fuel_history with the pumped
                // gallons (fuel_stop_gal), so the K-factor can count the leg that ends
                // at this stop: actual used = previous tic − (this tic − gallons pumped).
                // Graded against tracked + the gallons pumped (the tic is read after
                // fuelling).
                const m = this._createRecordedMeasurement(gallons);
                const leftGal = FuelEngine.ticToGallons(this._leftTic, this._coefficients);
                const rightGal = FuelEngine.ticToGallons(this._rightTic, this._coefficients);
                const existingTank = (typeof FuelTankState !== 'undefined') ? FuelTankState.getState() : null;
                record.measurement_id = m.id;
                this._saveStop(stops, dupIdx, record);
                if (typeof FuelTankState !== 'undefined') {
                    FuelTankState.init(leftGal, rightGal, existingTank?.active_tank ?? 'L', 'fuel_stop');
                    m.tank_init_at = FuelTankState.getState()?.initialized_at ?? null;
                } else {
                    m.tank_init_at = null;
                }
                FuelState.saveMeasurement(m);
                this._syncMeasurement({ ...m, fuel_stop_gal: gallons });
                // The reading has been consumed. Another RECORD needs its own fresh
                // measurement, not this one.
                this._ticsTouchedSinceShow = false;
                window.dispatchEvent(new CustomEvent('fuelstate:changed'));
                msg = `Recorded: +${gallons.toFixed(1)} gal at ${airport || '—'} → ${m.total_gal.toFixed(1)} gal total`;
            } else if (past) {
                // After the fact: attach the gallons to the tic reading taken after
                // fuelling, so MEASUREMENT HISTORY shows the stop there and the K-factor
                // can count the leg into it. Tracked fuel and the last measurement are
                // not touched.
                const target = this._pastStopTarget(history, stopMs);
                const when = this._fmtDate(new Date(stopMs));
                if (target) {
                    if (target.id == null) {
                        const t = this._entryMs(target);
                        target.id = `fm-${t}`;
                    }
                    target.fuel_stop_gal = gallons;
                    record.measurement_id = target.id;
                    this._saveHistory(history);
                    msg = `Recorded: +${gallons.toFixed(1)} gal at ${airport || '—'} on ${when}, ` +
                        `added to the ${this._fmtDate(new Date(this._entryMs(target)))} tic reading. Tracked fuel not changed.`;
                } else {
                    msg = `Recorded: +${gallons.toFixed(1)} gal at ${airport || '—'} on ${when}. ` +
                        'No tic reading within 2 h after it, so the K-factor cannot use it. Tracked fuel not changed.';
                }
                this._saveStop(stops, dupIdx, record);
            } else {
                // At the pump with no reading entered this visit: the stop is saved and
                // tracked fuel is left as it is (it reads low until a tic is applied).
                this._saveStop(stops, dupIdx, record);
                msg = `Recorded: +${gallons.toFixed(1)} gal at ${airport || '—'}. Tracked fuel not changed — ` +
                    'set the tic marks and tap APPLY TIC MEASUREMENT to update it.';
            }

            this._updateSourceDisplay();
            this._renderHistory();
            this._renderKFactor();

            // Clear inputs and show success
            this._dom.addGal.value = '';
            this._dom.addPrice.value = '';
            if (this._dom.addGalL) this._dom.addGalL.value = '';
            if (this._dom.addGalR) this._dom.addGalR.value = '';
            // The FUEL ADDED box is empty again: the comparison block goes back to plain
            // TRACKED.
            this._updateTrackedComparison();

            this._setAddStatus(msg, 'ok');
        } catch (err) {
            this._setAddStatus(`Save failed: ${err.message}`, 'error');
        } finally {
            this._recording = false;
        }
    }

    /** FUEL ADDED's local date ("YYYY-MM-DD") and time ("HH:MM") in ms, or null. */
    _stopTimeMs(date, time) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !/^\d{2}:\d{2}/.test(time || '')) return null;
        // An ISO date-time without an offset is local time.
        const t = new Date(`${date}T${time.slice(0, 5)}`).getTime();
        return Number.isFinite(t) ? t : null;
    }

    _loadStops() {
        try {
            const s = JSON.parse(localStorage.getItem('flytab_fuel_stops') || '[]');
            return Array.isArray(s) ? s : [];
        } catch (_) { return []; }
    }

    /** Replace the stop at `idx` (≥ 0) with `record`, else append it, and save. */
    _saveStop(stops, idx, record) {
        if (idx >= 0) stops[idx] = record; else stops.push(record);
        localStorage.setItem('flytab_fuel_stops', JSON.stringify(stops));
    }

    /** A history entry's time in ms (measured_at, else ts), or null. */
    _entryMs(m) {
        const t = m?.measured_at ? new Date(m.measured_at).getTime() : NaN;
        if (Number.isFinite(t)) return t;
        return Number.isFinite(m?.ts) ? m.ts : null;
    }

    /** True when a stop record's gallons are already in a history entry: by
     *  measurement_id, or (a stop recorded before that field) a fuel-stop entry saved
     *  within STOP_MATCH_MS of the record. */
    _isStopAttached(stop, history) {
        return this._attachedEntry(stop, history) != null;
    }

    /** The history entry holding a stop record's gallons (fuel_stop_gal), else null.
     *  See _isStopAttached(). */
    _attachedEntry(stop, history) {
        if (!stop || typeof stop !== 'object') return null;
        // Records saved since v13.75 always carry measurement_id; null means not
        // attached. Only an older record (no such key) is matched by its save time.
        if ('measurement_id' in stop) {
            if (stop.measurement_id == null) return null;
            return history.find(h => h && h.id === stop.measurement_id && h.fuel_stop_gal != null) ?? null;
        }
        const t = stop.saved_at ? new Date(stop.saved_at).getTime() : NaN;
        if (!Number.isFinite(t)) return null;
        return history.find(h => h && h.fuel_stop_gal != null &&
            Math.abs((this._entryMs(h) ?? -Infinity) - t) <= FuelOverlay.STOP_MATCH_MS) ?? null;
    }

    /** When a stop record's fuelling happened, in ms: stop_at, else its date/time
     *  fields, else saved_at; null when none parses. */
    _stopRecordMs(stop) {
        const a = stop?.stop_at ? new Date(stop.stop_at).getTime() : NaN;
        if (Number.isFinite(a)) return a;
        const f = this._stopTimeMs(stop?.date, stop?.time);
        if (f != null) return f;
        const s = stop?.saved_at ? new Date(stop.saved_at).getTime() : NaN;
        return Number.isFinite(s) ? s : null;
    }

    /** The history entry a past stop at `stopMs` belongs to: the FIRST entry measured
     *  at or after it, if within PAST_STOP_LINK_MS and not already a fuel stop. Never
     *  one before the stop time (that is a reading from before fuelling), and never
     *  skips past the first one to a later entry. */
    _pastStopTarget(history, stopMs) {
        let best = null, bestMs = Infinity;
        for (const h of history) {
            if (!h || typeof h !== 'object') continue;
            const t = this._entryMs(h);
            if (t == null || t < stopMs) continue;
            if (t < bestMs) { best = h; bestMs = t; }
        }
        if (!best || bestMs > stopMs + FuelOverlay.PAST_STOP_LINK_MS) return null;
        if (best.fuel_stop_gal != null) return null;
        return best;
    }

    /** Sane ceiling for a single dropped-burn correction: a full tank's worth,
     *  per side. Catches a decimal-point fat-finger (17 vs 1.7) that would
     *  otherwise floor an active tank at 0 with no confirmation prompt. */
    _droppedBurnMaxGal() {
        return (typeof FuelTankState !== 'undefined') ? FuelTankState.perSideCapGal(18) : 18;
    }

    /**
     * Apply a pilot-confirmed (or edited) dropped-burn correction to FlyTab's own
     * FuelTankState. The tablet is the only fuel record; nothing is sent to the Pi.
     */
    async _applyDroppedBurnCorrection() {
        const gallons = parseFloat(this._dom.droppedBurnInput.value);
        if (!(gallons > 0)) {
            this._setDroppedBurnStatus('Enter a positive correction amount', 'error');
            return;
        }
        const maxGal = this._droppedBurnMaxGal();
        if (gallons > maxGal) {
            this._setDroppedBurnStatus(
                `${gallons.toFixed(1)} gal exceeds a full tank (${maxGal.toFixed(0)} gal) — check for a typo before applying`, 'error');
            return;
        }
        if (typeof FuelTankState !== 'undefined' && FuelTankState.needsConfirmation()) {
            this._setDroppedBurnStatus(
                'Tank state needs confirmation before applying a correction — confirm tank selection first', 'error');
            return;
        }
        if (typeof FuelTankState !== 'undefined' && FuelTankState.isDroppedBurnAmbiguous()) {
            this._setDroppedBurnStatus(
                'Cannot auto-apply — you switched tanks while this estimate was outstanding, so it can no longer be safely attributed to one tank. Record a fresh tic measurement or fuel stop to clear it.',
                'error');
            return;
        }
        this._dom.droppedBurnApply.disabled = true;
        try {
            // The precondition check above can't catch every refusal — an invalid
            // active_tank (legacy 'BOTH', corruption) flags requires_confirm as a
            // SIDE EFFECT of this call rather than before it, so the return value
            // is the only reliable signal that anything was actually applied.
            const applied = FuelTankState.applyDroppedBurn(gallons);
            if (!applied) {
                this._setDroppedBurnStatus(
                    'Could not apply — tank state needs confirmation. Confirm tank selection, then retry.', 'error');
                return;
            }
            this._setDroppedBurnStatus(`Applied ${gallons.toFixed(1)} gal correction`, 'ok');
        } finally {
            this._dom.droppedBurnApply.disabled = false;
            this._refreshDroppedBurnRow();
        }
    }

    _setDroppedBurnStatus(msg, type) { this._setStatus(this._dom.droppedBurnStatus, msg, type); }

    _setAddStatus(msg, type) { this._setStatus(this._dom.addStatus, msg, type); }

    _setApplyStatus(msg, type) { this._setStatus(this._dom.applyStatus, msg, type); }

    /** Shared body for _setAddStatus()/_setApplyStatus()/_setDroppedBurnStatus() —
     *  each targets a different status element with the same textContent/className pattern. */
    _setStatus(el, msg, type) {
        if (!el) return;
        el.textContent = msg;
        el.className = 'fo-add-status fo-add-status-' + (type || 'ok');
    }

    _loadHistory() {
        try { return JSON.parse(localStorage.getItem('flypi_fuel_history') || '[]'); }
        catch (_) { return []; }
    }

    _saveHistory(history) {
        localStorage.setItem('flypi_fuel_history', JSON.stringify(history));
    }

    _renderHistory() {
        const body = this._dom.histBody;
        if (!body) return;

        const history = this._loadHistory();
        const stops = this._loadStops();

        // Every fuel stop is its own row, at the time it was fuelled (Dana 2026-12-21:
        // a stop entered after the fact must show in the list). A tic entry carries a
        // FUEL STOP tag only when no stop record holds its gallons (stops recorded
        // before stop records were attached to their entries).
        const attachedIdx = new Set();
        const rows = [];
        stops.forEach((s, stopIdx) => {
            if (!s || typeof s !== 'object') return;
            const e = this._attachedEntry(s, history);
            if (e) attachedIdx.add(history.indexOf(e));
            rows.push({ kind: 'stop', s, stopIdx, t: this._stopRecordMs(s) ?? -Infinity, order: -1 });
        });
        history.forEach((m, origIdx) => {
            if (!m || typeof m !== 'object') return;
            rows.push({ kind: 'tic', m, origIdx, t: this._entryMs(m) ?? -Infinity, order: origIdx });
        });

        if (rows.length === 0) {
            body.innerHTML = '<tr><td colspan="4" class="fo-hist-empty">No measurements recorded yet</td></tr>';
            return;
        }
        body.innerHTML = '';

        // Newest first. Same time: the later-saved tic entry first, and a tic reading
        // above the stop it follows.
        rows.sort((a, b) => (b.t - a.t) || (b.order - a.order));

        rows.slice(0, 25).forEach((r) => {
            const tr = document.createElement('tr');
            if (r.kind === 'stop') {
                const gal = Number(r.s.gallons);
                const dateStr = Number.isFinite(r.t) ? this._fmtDate(new Date(r.t)) : '--';
                tr.classList.add('fo-hist-row-stop');
                tr.dataset.stopIdx = r.stopIdx;
                tr.innerHTML = `
                    <td>${dateStr}<div class="fo-hist-stop">FUEL STOP +${Number.isFinite(gal) ? gal.toFixed(1) : '--'} gal</div><div class="fo-hist-stop-apt"></div></td>
                    <td>--</td>
                    <td>--</td>
                    <td class="fo-hist-actions">
                        <button class="fo-hist-btn fo-hist-edit" title="Edit">✎</button>
                        <button class="fo-hist-btn fo-hist-del" title="Delete">✕</button>
                    </td>`;
                // Airport is pilot-typed: set as text, never as HTML.
                tr.querySelector('.fo-hist-stop-apt').textContent = r.s.airport || '';
                this._wireConfirmDelete(tr.querySelector('.fo-hist-del'), () => this._deleteStop(r.stopIdx));
                wireTap(tr.querySelector('.fo-hist-edit'), () => this._editStopRow(r.stopIdx, tr));
            } else {
                const m = r.m;
                const dateStr = Number.isFinite(r.t) ? this._fmtDate(new Date(r.t)) : '--';
                const tic = m.total_gal != null ? m.total_gal.toFixed(1) : '--';
                const ref = this._historyRefField(m);
                const trk = Number.isFinite(m[ref]) ? m[ref].toFixed(1) : '--';
                const stopGal = Number(m.fuel_stop_gal);
                const stopTag = (!attachedIdx.has(r.origIdx) && Number.isFinite(stopGal) && stopGal > 0)
                    ? `<div class="fo-hist-stop">FUEL STOP +${stopGal.toFixed(1)} gal</div>` : '';
                tr.dataset.origIdx = r.origIdx;
                if (stopTag) tr.classList.add('fo-hist-row-stop');
                tr.innerHTML = `
                    <td>${dateStr}${stopTag}</td>
                    <td>${tic}</td>
                    <td>${trk}</td>
                    <td class="fo-hist-actions">
                        <button class="fo-hist-btn fo-hist-edit" title="Edit">✎</button>
                        <button class="fo-hist-btn fo-hist-del" title="Delete">✕</button>
                    </td>`;
                this._wireConfirmDelete(tr.querySelector('.fo-hist-del'), () => this._deleteHistoryEntry(r.origIdx));
                wireTap(tr.querySelector('.fo-hist-edit'), () => {
                    this._editHistoryRow(r.origIdx, tr);
                });
            }
            body.appendChild(tr);
        });
    }

    /** ✕ deletes only on a second tap: the first turns it into DELETE? for
     *  DELETE_CONFIRM_MS (Dana 2026-12-21: one tap deleted a tic reading). A second tap
     *  sooner than DELETE_DOUBLE_TAP_MS after arming is a double tap and is ignored. */
    _wireConfirmDelete(btn, onDelete) {
        if (!btn) return;
        let timer = null;
        const disarm = () => {
            clearTimeout(timer); timer = null;
            btn.textContent = '✕';
            btn.classList.remove('fo-hist-del-armed');
            delete btn.dataset.armed;
        };
        wireTap(btn, () => {
            if (btn.dataset.armed === '1') {
                if (Date.now() - this._delArmedAt < FuelOverlay.DELETE_DOUBLE_TAP_MS) return;
                disarm();
                onDelete();
                return;
            }
            btn.dataset.armed = '1';
            this._delArmedAt = Date.now();
            btn.textContent = 'DELETE?';
            btn.classList.add('fo-hist-del-armed');
            timer = setTimeout(disarm, FuelOverlay.DELETE_CONFIRM_MS);
        });
    }

    _deleteHistoryEntry(origIdx) {
        const history = this._loadHistory();
        history.splice(origIdx, 1);
        this._saveHistory(history);
        this._renderHistory();
        this._renderKFactor();
    }

    /** Delete one fuel-stop record, and take its gallons off the tic entry it was
     *  attached to (the stop did not happen, so the K-factor must not count them). */
    _deleteStop(stopIdx) {
        const stops = this._loadStops();
        const s = stops[stopIdx];
        if (!s) return;
        const history = this._loadHistory();
        const e = this._attachedEntry(s, history);
        if (e) {
            delete e.fuel_stop_gal;
            this._saveHistory(history);
        }
        stops.splice(stopIdx, 1);
        localStorage.setItem('flytab_fuel_stops', JSON.stringify(stops));
        this._renderHistory();
        this._renderKFactor();
    }

    /** Edit a fuel-stop row in place: airport, date, time, gallons, price
     *  (Dana 2026-12-21). Saving goes through _saveStopEdit(). */
    _editStopRow(stopIdx, tr) {
        const s = this._loadStops()[stopIdx];
        if (!s) return;
        tr.innerHTML = `
            <td colspan="3" class="fo-hist-edit-cell">
                <div class="fo-stop-edit-grid">
                    <label class="fo-stop-edit-label">AIRPORT
                        <input type="text" class="fo-stop-edit-input fo-stop-edit-apt" maxlength="10"
                               autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false"></label>
                    <label class="fo-stop-edit-label">DATE
                        <input type="date" class="fo-stop-edit-input fo-stop-edit-date"></label>
                    <label class="fo-stop-edit-label">TIME
                        <input type="time" class="fo-stop-edit-input fo-stop-edit-time"></label>
                    <label class="fo-stop-edit-label">GAL ADDED
                        <input type="number" class="fo-stop-edit-input fo-stop-edit-gal" min="0" max="100" step="0.1"></label>
                    <label class="fo-stop-edit-label">$/GAL
                        <input type="number" class="fo-stop-edit-input fo-stop-edit-price" min="0" max="20" step="0.01"></label>
                </div>
                <div class="fo-add-status fo-stop-edit-err"></div>
            </td>
            <td class="fo-hist-actions">
                <button class="fo-hist-btn fo-hist-save" title="Save">✔</button>
                <button class="fo-hist-btn fo-hist-cancel" title="Cancel">✕</button>
            </td>`;
        const q = (c) => tr.querySelector(c);
        // Values set as properties, never as HTML (the airport is pilot-typed).
        q('.fo-stop-edit-apt').value = s.airport || '';
        q('.fo-stop-edit-date').value = s.date || '';
        q('.fo-stop-edit-time').value = (s.time || '').slice(0, 5);
        q('.fo-stop-edit-gal').value = Number.isFinite(Number(s.gallons)) ? String(s.gallons) : '';
        q('.fo-stop-edit-price').value = s.price_per_gallon != null ? String(s.price_per_gallon) : '';
        wireTap(q('.fo-hist-save'), () => {
            const err = this._saveStopEdit(stopIdx, {
                airport: q('.fo-stop-edit-apt').value, date: q('.fo-stop-edit-date').value,
                time: q('.fo-stop-edit-time').value, gal: q('.fo-stop-edit-gal').value,
                price: q('.fo-stop-edit-price').value,
            });
            if (err) { this._setStatus(q('.fo-stop-edit-err'), err, 'error'); return; }
            this._renderHistory();
            this._renderKFactor();
        });
        wireTap(q('.fo-hist-cancel'), () => this._renderHistory());
    }

    /**
     * Save an edited fuel stop. Returns an error message (nothing saved) or null.
     * Never touches tracked fuel or the last measurement. The stop is taken off the
     * tic entry it was attached to and attached again by the same rule as a stop
     * recorded after the fact (_pastStopTarget at the new date/time), so the
     * K-factor follows a changed time or gallons.
     */
    _saveStopEdit(stopIdx, v) {
        const gallons = parseFloat(v.gal);
        if (!(gallons > 0) || gallons > 100) return 'Enter gallons added (0.1 to 100)';
        const time = (v.time || '').slice(0, 5);
        const stopMs = this._stopTimeMs(v.date, time);
        if (stopMs == null) return 'Enter a date and time';
        if (stopMs > Date.now() + 5 * 60 * 1000) return 'That date and time is in the future';
        let price = null;
        if (String(v.price ?? '').trim() !== '') {
            price = parseFloat(v.price);
            if (!(price >= 0) || price > 20) return 'Enter a price per gallon (0 to 20), or leave it empty';
            if (price === 0) price = null;
        }
        const airport = String(v.airport || '').trim().toUpperCase().slice(0, 10);

        const stops = this._loadStops();
        const s = stops[stopIdx];
        if (!s) return 'This fuel stop no longer exists';
        if (stops.some((o, i) => i !== stopIdx && o && typeof o === 'object' &&
                (o.airport || '') === airport && o.date === v.date && o.time === time &&
                Number(o.gallons) === gallons)) {
            return 'This fuel stop is already recorded';
        }

        const history = this._loadHistory();
        const old = this._attachedEntry(s, history);
        if (old) delete old.fuel_stop_gal;
        const target = this._pastStopTarget(history, stopMs);
        if (target) {
            if (target.id == null) target.id = `fm-${this._entryMs(target)}`;
            target.fuel_stop_gal = gallons;
        }
        stops[stopIdx] = {
            ...s, airport, date: v.date, time, gallons, price_per_gallon: price,
            stop_at: new Date(stopMs).toISOString(),
            measurement_id: target ? target.id : null,
            edited_at: new Date().toISOString(),
        };
        if (old || target) this._saveHistory(history);
        localStorage.setItem('flytab_fuel_stops', JSON.stringify(stops));
        return null;
    }

    _editHistoryRow(origIdx, tr) {
        const history = this._loadHistory();
        const m = history[origIdx];
        if (!m) return;

        const ticVal = m.total_gal != null ? m.total_gal.toFixed(1) : '';
        const ref = this._historyRefField(m);
        const trkVal = Number.isFinite(m[ref]) ? m[ref].toFixed(1) : '';

        // Replace row with edit inputs
        tr.innerHTML = `
            <td colspan="2" class="fo-hist-edit-cell">
                <label class="fo-hist-edit-label">TIC</label>
                <input type="number" class="fo-hist-edit-input" id="fo-hist-tic-${origIdx}"
                       value="${ticVal}" min="0" max="100" step="0.1">
                <label class="fo-hist-edit-label">TRACKED</label>
                <input type="number" class="fo-hist-edit-input" id="fo-hist-tracked-${origIdx}"
                       value="${trkVal}" min="0" max="100" step="0.1">
            </td>
            <td colspan="2" class="fo-hist-actions">
                <button class="fo-hist-btn fo-hist-save">✔</button>
                <button class="fo-hist-btn fo-hist-cancel">✕</button>
            </td>`;

        wireTap(tr.querySelector('.fo-hist-save'), () => {
            const newTic = parseFloat(tr.querySelector(`#fo-hist-tic-${origIdx}`).value);
            const newTrk = parseFloat(tr.querySelector(`#fo-hist-tracked-${origIdx}`).value);
            if (!isNaN(newTic)) m.total_gal = newTic;
            if (!isNaN(newTrk)) {
                // A corrected TRACKED figure must reach the K-factor, which otherwise
                // prefers the recorded flow burn: drop that so the leg falls back to
                // previous tic − TRACKED.
                if (trkVal === '' || newTrk !== parseFloat(trkVal)) delete m.flow_burn_since_init_gal;
                m[ref] = newTrk;
            }
            history[origIdx] = m;
            this._saveHistory(history);
            this._renderHistory();
            this._renderKFactor();
        });
        wireTap(tr.querySelector('.fo-hist-cancel'), () => {
            this._renderHistory();
        });
    }

    /** The comparison figure a history entry carries. Entries saved since the tablet
     *  became the fuel source always have a tracked_gal key (null when nothing was
     *  tracked); older entries have no such key and carry edm_gal (the engine-data
     *  fuel figure at the time). Told apart by key presence, so a new entry with
     *  tracked_gal: null never falls back to its D-180 edm_gal. */
    _historyRefField(m) {
        return (m && typeof m === 'object' && 'tracked_gal' in m) ? 'tracked_gal' : 'edm_gal';
    }

    _fmtDate(dt) {
        const mo  = dt.getMonth() + 1;
        const day = dt.getDate();
        const hr  = dt.getHours();
        const mn  = String(dt.getMinutes()).padStart(2, '0');
        const ampm = hr >= 12 ? 'p' : 'a';
        const hr12 = hr % 12 || 12;
        return `${mo}/${day} ${hr12}:${mn}${ampm}`;
    }

    /**
     * K-factor check from consecutive history entries (prev, next), sorted by time:
     *   actual used  = prev.total_gal − (next.total_gal − next.fuel_stop_gal)
     *   tracked used = next.flow_burn_since_init_gal: the fuel-flow burn since the init
     *                  prev created (counts burn charged to a tank already at 0, which
     *                  the tank total cannot show; an applied dropped-burn correction
     *                  is an estimate and is not in it). Records without that field
     *                  (saved before it existed, or with TRACKED edited by hand) fall
     *                  back to prev.total_gal − next.tracked_gal −
     *                  next.dropped_applied_since_init_gal.
     * fuel_stop_gal is 0 for an APPLY TIC entry. Each leg is counted or excluded, in
     * this order (the first rule that applies names the exclusion):
     *   older      — next has no tracked_since key, prev no tank_init_at key (saved
     *                before these checks), or a LEGACY fuel stop (a flytab_fuel_stops
     *                record with no matching history entry) lies between them
     *   unusable   — a figure is missing / not finite (incl. nothing tracked)
     *   reset      — next.tracked_since is not the init prev created (prev.tank_init_at):
     *                the tracker was SET / CONFIRMed in between. Not a reset when that
     *                re-entry came within KF_REENTRY_MS of prev's init and put back
     *                prev's gallons (next.ref + flow burn + dropped applied within
     *                KF_REENTRY_SAME_GAL of prev.total_gal; needs the flow burn)
     *   unconfirmed — next's tracked figure was stale (next.tracked_stale) for a reason
     *                that loses burn: fuel-flow data lost or stuck, running time not yet
     *                booked, an invalid tank, or no sample for STALE_MS without the
     *                engine seen off. Stale by age alone with the engine off is counted.
     *                Stale records saved before tracked_stale_reason existed are counted
     *                only when they carry a comms-gap figure (the gap rule then applies)
     *   unusable   — actual or tracked used is not positive (e.g. the tic rose with no
     *                fuel stop recorded)
     *   gap        — next.gap_burn_since_init_gal (comms-gap burn estimated since the
     *                init, applied or not) > max(KF_GAP_MIN_GAL, KF_GAP_FRAC × actual):
     *                that burn is in the tic difference but not in the flow burn, so
     *                the leg reads low. Records without the field (saved before it
     *                existed) carry no gap information and are not checked.
     *   outlier    — |ratio ÷ centre − 1| > KF_OUTLIER_FRAC over the candidate legs
     *                (legs that passed every rule above). The centre is 1.0, or the
     *                median ratio when it can be trusted (see KF_OUTLIER_FRAC). E.g.
     *                a partial top-off recorded with APPLY TIC instead of RECORD
     *                FUEL STOP.
     * Ratio = Σtracked ÷ Σactual over counted legs. Dynon's rule (FlightDEK-D180
     * Installation Guide p. 6-14: "if your GALS USED reads higher than you expect,
     * increase the K-factor"), so New K = Current K × Ratio.
     * @returns {{actual: number, tracked: number, pairs: number,
     *            excluded: {older: number, unusable: number, reset: number, unconfirmed: number,
     *                       gap: number, outlier: number}}}
     */
    _computeKFactor() {
        const toMs = (v) => {
            if (v == null || v === '') return null;
            const t = new Date(v).getTime();
            return Number.isFinite(t) ? t : null;
        };
        let history = this._loadHistory();
        if (!Array.isArray(history)) history = [];
        let stops = [];
        try { stops = JSON.parse(localStorage.getItem('flytab_fuel_stops') || '[]'); } catch (_) { /* */ }
        if (!Array.isArray(stops)) stops = [];

        const entries = history.filter(m => m && typeof m === 'object').map(m => {
            const stopGal = Number(m.fuel_stop_gal);
            const dropped = Number(m.dropped_applied_since_init_gal);
            const flow = (m.flow_burn_since_init_gal == null) ? NaN : Number(m.flow_burn_since_init_gal);
            const gap = (m.gap_burn_since_init_gal == null) ? NaN : Number(m.gap_burn_since_init_gal);
            return {
                ts: toMs(m.measured_at) ?? (Number.isFinite(m.ts) ? m.ts : 0),
                tic: m.total_gal,
                ref: m[this._historyRefField(m)],
                stopGal: Number.isFinite(stopGal) && stopGal > 0 ? stopGal : 0,
                isStop: m.fuel_stop_gal != null,
                hasSince: 'tracked_since' in m,
                since: m.tracked_since ?? null,
                hasInit: 'tank_init_at' in m,
                initAt: m.tank_init_at ?? null,
                stale: m.tracked_stale === true,
                hasReason: 'tracked_stale_reason' in m,
                staleReason: m.tracked_stale_reason ?? null,
                engineState: m.tracked_engine_state ?? null,
                dropped: Number.isFinite(dropped) && dropped > 0 ? dropped : 0,
                flowBurn: Number.isFinite(flow) ? flow : null,
                gapBurn: Number.isFinite(gap) ? gap : null,
            };
        }).sort((a, b) => a.ts - b.ts);

        // A stop recorded at the pump with a tic wrote a history entry in the same call
        // (timestamps milliseconds apart). Allow a few seconds for that match.
        const MATCH_MS = FuelOverlay.STOP_MATCH_MS;
        const stopEntryTimes = entries.filter(e => e.isStop).map(e => e.ts);
        const historyIds = new Set(history.filter(m => m && m.fuel_stop_gal != null && m.id != null)
            .map(m => m.id));
        const legacyStopTimes = [];
        for (const st of stops) {
            // Attached to a history entry (at the pump with a tic, or a past stop
            // attached to the tic after it): its gallons are already counted there.
            if (st?.measurement_id != null && historyIds.has(st.measurement_id)) continue;
            // Placed at the stop's own date/time (stop_at). A stop recorded after the
            // fact is saved long after it happened, and its saved_at would exclude a
            // later leg instead of the leg the fuel went into.
            const t = toMs(st?.stop_at) ?? toMs(st?.saved_at) ??
                (st?.date ? toMs(`${st.date}T${st.time || '00:00'}`) : null);
            if (t == null) continue;
            if (!stopEntryTimes.some(e => Math.abs(e - t) <= MATCH_MS)) legacyStopTimes.push(t);
        }

        const excluded = { older: 0, unusable: 0, reset: 0, unconfirmed: 0, gap: 0, outlier: 0 };
        const candidates = [];
        for (let i = 1; i < entries.length; i++) {
            const prev = entries[i - 1];
            const next = entries[i];
            if (!next.hasSince || !prev.hasInit ||
                legacyStopTimes.some(st => st > prev.ts && st < next.ts)) { excluded.older++; continue; }
            if (!Number.isFinite(prev.tic) || !Number.isFinite(next.tic) || !Number.isFinite(next.ref)) {
                excluded.unusable++; continue;
            }
            if (prev.initAt == null || (next.since !== prev.initAt && !this._kfSameReentry(prev, next))) {
                excluded.reset++; continue;
            }
            if (next.stale && !(next.hasReason
                ? (next.staleReason === 'age' && next.engineState === 'off')
                : next.gapBurn != null)) {
                excluded.unconfirmed++; continue;
            }
            const a = prev.tic - (next.tic - next.stopGal);
            const t = next.flowBurn != null ? next.flowBurn : prev.tic - next.ref - next.dropped;
            if (!(a > 0) || !(t > 0)) { excluded.unusable++; continue; }
            if (next.gapBurn != null &&
                next.gapBurn > Math.max(FuelOverlay.KF_GAP_MIN_GAL, FuelOverlay.KF_GAP_FRAC * a)) {
                excluded.gap++; continue;
            }
            candidates.push({ a, t, r: t / a });
        }

        const F = FuelOverlay.KF_OUTLIER_FRAC;
        let center = 1;
        if (candidates.length >= FuelOverlay.KF_MEDIAN_MIN_LEGS) {
            const rs = candidates.map(c => c.r).sort((x, y) => x - y);
            const mid = Math.floor(rs.length / 2);
            const median = rs.length % 2 ? rs[mid] : (rs[mid - 1] + rs[mid]) / 2;
            const near = rs.filter(r => Math.abs(r / median - 1) <= F).length;
            const trusted = Math.abs(median - 1) <= F ||
                (rs.length >= FuelOverlay.KF_MEDIAN_SHIFT_MIN_LEGS &&
                 near / rs.length >= FuelOverlay.KF_MEDIAN_SHIFT_AGREE);
            if (trusted) center = median;
        }
        let actual = 0, tracked = 0, pairs = 0;
        for (const c of candidates) {
            if (Math.abs(c.r / center - 1) > F) { excluded.outlier++; continue; }
            actual += c.a;
            tracked += c.t;
            pairs++;
        }
        return { actual, tracked, pairs, excluded };
    }

    /**
     * True when next's init (tracked_since) is a SET / CONFIRM re-entry made within
     * KF_REENTRY_MS after prev's init (tank_init_at) that put back prev's gallons: the
     * gallons entered, rebuilt as next.ref + flow burn + dropped applied since that
     * re-entry, are within KF_REENTRY_SAME_GAL of prev.total_gal. Needs the flow burn.
     * Burn between prev's init and the re-entry is then not in the leg's tracked
     * figure; inside KF_REENTRY_MS (on the ground, box still open) it is within the
     * same tolerance.
     */
    _kfSameReentry(prev, next) {
        const toMs = (v) => (v == null || v === '') ? NaN : new Date(v).getTime();
        const initMs = toMs(prev.initAt);
        const sinceMs = toMs(next.since);
        if (!Number.isFinite(initMs) || !Number.isFinite(sinceMs)) return false;
        const dt = sinceMs - initMs;
        if (!(dt > 0) || dt > FuelOverlay.KF_REENTRY_MS) return false;
        if (next.flowBurn == null || !Number.isFinite(next.ref) || !Number.isFinite(prev.tic)) return false;
        const entered = next.ref + next.flowBurn + next.dropped;
        return Math.abs(entered - prev.tic) <= FuelOverlay.KF_REENTRY_SAME_GAL + 1e-9;
    }

    /** "N legs excluded: …" for the K-factor panel, or '' when none were. */
    _kFactorExcludedText(excluded) {
        const parts = [
            [excluded.reset, 'tracker reset', 'tracker resets'],
            [excluded.unconfirmed, 'unconfirmed', 'unconfirmed'],
            [excluded.gap, 'comms gap', 'comms gaps'],
            [excluded.outlier, `more than ${Math.round(FuelOverlay.KF_OUTLIER_FRAC * 100)}% off`,
                `more than ${Math.round(FuelOverlay.KF_OUTLIER_FRAC * 100)}% off`],
            [excluded.unusable, 'unusable reading', 'unusable readings'],
            [excluded.older, 'recorded before this check', 'recorded before this check'],
        ].filter(([n]) => n > 0);
        const total = parts.reduce((sum, [n]) => sum + n, 0);
        if (total === 0) return '';
        return `${total} ${total === 1 ? 'leg' : 'legs'} excluded: ` +
            parts.map(([n, one, many]) => `${n} ${n === 1 ? one : many}`).join(', ');
    }

    _renderKFactor() {
        if (!this._dom.kfFilled) return;
        const { actual, tracked, pairs, excluded } = this._computeKFactor();

        this._dom.kfFilled.textContent = pairs > 0 ? actual.toFixed(1) + ' gal' : '-- gal';
        this._dom.kfUsed.textContent = pairs > 0 ? tracked.toFixed(1) + ' gal' : '-- gal';

        if (this._dom.kfExcluded) {
            const txt = this._kFactorExcludedText(excluded);
            this._dom.kfExcluded.textContent = txt;
            this._dom.kfExcluded.style.display = txt ? '' : 'none';
        }

        if (pairs > 0) {
            const ratio = tracked / actual;
            this._dom.kfRatio.textContent = ratio.toFixed(3);
            // Color-code: green near 1.0, yellow if off by 5%, red if off by 10%
            const dev = Math.abs(ratio - 1.0);
            this._dom.kfRatio.className = 'fo-kfactor-val fo-kfactor-ratio ' +
                (dev < 0.05 ? 'fo-kf-good' : dev < 0.10 ? 'fo-kf-warn' : 'fo-kf-bad');
            // Compare with the displayed (0.1 gal) figure so the text and the number agree.
            if (Math.round(actual * 10) / 10 < FuelOverlay.KF_MIN_ACTUAL_GAL) {
                this._dom.kfGuidance.textContent =
                    `Ratio for reference only — needs more data (${actual.toFixed(1)} of ` +
                    `${FuelOverlay.KF_MIN_ACTUAL_GAL} gal) before changing the K-factor`;
            } else {
                this._dom.kfGuidance.textContent =
                    `New K-Factor = Current K-Factor × ${ratio.toFixed(3)}` +
                    (ratio > 1.0 ? '  (increase K-factor — tracked burn higher than actual)'
                        : ratio < 1.0 ? '  (decrease K-factor — tracked burn lower than actual)'
                        : '  (K-factor accurate)');
            }
        } else {
            this._dom.kfRatio.textContent = '--';
            this._dom.kfRatio.className = 'fo-kfactor-val fo-kfactor-ratio';
            this._dom.kfGuidance.textContent =
                'Record a tic measurement (APPLY TIC or RECORD FUEL STOP) at the start and end of a leg flown with fuel tracked to compute ratio.';
        }
    }

    async _syncMeasurement(m) {
        // FlyTab: fuel measurements stored locally only (no server endpoint)
        try {
            const history = JSON.parse(localStorage.getItem('flypi_fuel_history') || '[]');
            history.push({ ...m, ts: Date.now() });
            // Keep last 100 measurements
            if (history.length > 100) history.splice(0, history.length - 100);
            localStorage.setItem('flypi_fuel_history', JSON.stringify(history));
        } catch (_) { /* storage full — no problem */ }
    }
}
