/**
 * FlyTab — FIS-B NEXRAD Renderer
 * Renders NEXRAD radar blocks from FIS-B (/jsonio) on a Leaflet canvas overlay.
 * Each block has geographic coordinates and 0-15 intensity values from Stratux.
 */

class FisbNexrad {
    constructor(fisbClient) {
        this._fisb = fisbClient;
        this._map = null;
        this._canvas = null;
        this._ctx = null;
        this._active = false;

        // NEXRAD block store: "product,latN,lonW" → { latN, lonW, height, width, intensity[], radarType, scale, received_at }
        this._blocks = new Map();

        // Per-product freshness: tracks the most recent received_at for each product type
        this._newestAt = { regional: 0, conus: 0 };

        // Frame history for radar loop playback (ring buffer of snapshots)
        this._frameHistory = [];
        const intervalMin = CockpitConfig.get('radar.frameIntervalMinutes') || 10;
        const durationHr  = CockpitConfig.get('radar.loopDurationHours') || 2;
        this._cacheHours  = CockpitConfig.get('radar.cacheHours') || 3;
        this._snapIntervalMs = intervalMin * 60000;
        this._maxFrames = Math.max(2, Math.ceil(durationHr * 60 / intervalMin));

        // Config
        this._opacity = CockpitConfig.get('radar.opacity') || 0.5;

        this.sourceType = 'fisb';

        // Loop mode: when true, suppress live _draw() so RadarLoop playback isn't overwritten
        this._loopMode = false;
        this._visible = true;   // false = canvas hidden for source toggle; _active still true
        this._latestDataTime = 0;

        // Whether we've already notified the map to switch from internet to FIS-B this session.
        // Reset on addTo() so the notification fires again after radar is re-enabled.
        this._notifiedMap = false;

        // Tracks whether we've fired the "loop ready" notification for this session.
        // Reset when radar is toggled so the switch fires again after re-enable.
        this._loopReadyFired = false;

        // Pending loop snapshot (setTimeout id): a snapshot is taken SNAPSHOT_SETTLE_MS
        // after the message that made one due, so it holds the whole burst.
        this._snapTimer = null;
        this._snapDueAt = 0;     // when the pending snapshot became due
        // Arrival time of the first live block since the store was last empty (0 = none).
        this._storeSince = 0;
        // Last thing drawn on the main canvas ({ product, blockMap }), so a resize or
        // map move during loop playback redraws the frame on screen, not a blank.
        this._lastMain = null;

        // Bind
        this._onNexrad = (e) => this._handleNexrad(e.detail);
        // Map moved: redraw at most once per animation frame. It used to redraw
        // synchronously on every move/zoom/moveend/zoomend event (B2).
        this._onMove = () => this._scheduleMoveDraw();
        this._onResize = () => this._resizeCanvas();

        // Purge timer — start immediately so blocks accumulate before overlay is shown
        this._purgeTimer = setInterval(() => this._purgeOld(), 30000);

        // Start listening for NEXRAD frames immediately (before addTo) so that
        // blocks and frame history accumulate even before the overlay is drawn.
        this._fisb.addEventListener('fisb:nexrad', this._onNexrad);

        // CB building detection
        this._cbActive = false;
        this._cbOverlays = [];       // L.polygon[] on the map
        this._cbLabelMarkers = [];   // L.marker[] for CB↑ labels
        this._cbInetLayer = null;    // L.tileLayer ref (internet radar) for ground-mode sampling
        this._cbInetTimer = null;    // interval for periodic internet re-sampling

        // Restore persisted frame history so the loop and map show data immediately
        // on reopen (fire-and-forget; live frames augment _blocks/_frameHistory as they arrive).
        this._hydrate();
    }

    _scheduleMoveDraw() {
        if (this._moveDrawPending) return;
        this._moveDrawPending = true;
        requestAnimationFrame(() => {
            this._moveDrawPending = false;
            if (!this._loopMode) this._draw();
            else this._redrawLastMain();
        });
    }

    // Standard NEXRAD intensity → color map (0-7+)
    static COLORS = [
        null,                         // 0: no echo
        'rgba(0, 236, 0, 0.6)',       // 1: light
        'rgba(1, 144, 0, 0.6)',       // 2: light-moderate
        'rgba(255, 255, 0, 0.7)',     // 3: moderate
        'rgba(231, 192, 0, 0.7)',     // 4: moderate-heavy
        'rgba(255, 0, 0, 0.8)',       // 5: heavy
        'rgba(255, 0, 255, 0.8)',     // 6: very heavy
        'rgba(255, 255, 255, 0.9)',   // 7+: extreme
    ];

    /** Classify a stored block by FIS-B product. */
    static _productOf(block) {
        return (block.radarType === 64 || block.scale > 0) ? 'conus' : 'regional';
    }

    // How long a block is held after it was received. Regional is re-sent about every
    // 2 minutes. CONUS is re-sent about every 14 minutes (10/27 flight log), and a burst
    // can be partial (640 and 54 of ~1500 blocks): with a 15-minute hold the blocks a
    // partial burst missed vanished a minute after it and the CONUS layer flashed off.
    static REGIONAL_HOLD_MS = 15 * 60000;
    static CONUS_HOLD_MS = 30 * 60000;
    // A burst of NEXRAD messages lasts up to 24 s (10/27 log).
    static SNAPSHOT_SETTLE_MS = 30000;
    // A snapshot waits while a CONUS burst is arriving, at most this long past due.
    static SNAPSHOT_MAX_DEFER_MS = 2 * 60000;
    // Regional is re-sent about every 2 minutes: a Regional block more than this much
    // older than the CONUS block it lies in is no longer being refreshed.
    static REGIONAL_CURRENT_MS = 5 * 60000;
    // No loop frame until a CONUS block is held, or the store has been filling this long
    // (CONUS normally arrives within 14 minutes). The first message alone made a 1-block frame.
    static WARMUP_MS = 15 * 60000;

    static _isExpired(block, now) {
        const hold = FisbNexrad._productOf(block) === 'conus'
            ? FisbNexrad.CONUS_HOLD_MS : FisbNexrad.REGIONAL_HOLD_MS;
        return block.received_at < now - hold;
    }

    /**
     * Derive the true FIS-B broadcast time for a NEXRAD message, in ms since epoch.
     * Stratux's real UATFrame struct (verified against b3nn0/stratux uatparse.go —
     * there is no LocaltimeReceived field) carries the broadcast time as separate
     * FISB_hours/FISB_minutes/FISB_seconds/FISB_month/FISB_day fields, decoded once
     * per frame from the generic UAT time-format header (decodeTimeFormat()) before
     * any product-specific parsing — so this applies uniformly to NEXRAD frames too.
     * Not every time format includes month/day (some UAT time formats only carry
     * hours/minutes[/seconds]); Go's zero-value for an unset uint32 is 0, which is
     * never a valid real month or day, so treat 0 as "not present" and fall back to
     * today's UTC date from the arrival clock.
     *
     * FlyTab's own exportFrames() writes LocaltimeReceived (no FISB_* fields) into
     * its NDJSON capture format, and tools/mock-stratux.py's --replay-nexrad path
     * broadcasts those captures verbatim with no restamping — so LocaltimeReceived
     * is still checked as a second source, for FlyTab's own replayed data, never
     * present on real live Stratux traffic.
     * @param {number} now - Date.now() at message arrival, used as both the
     *   fallback value and the reference date/year for a message that has no
     *   month/day of its own.
     */
    static _parseFisbDataTime(msg, now) {
        if (msg.FISB_hours == null || msg.FISB_minutes == null) {
            if (msg.LocaltimeReceived) return new Date(msg.LocaltimeReceived).getTime() || now;
            return now;
        }
        const ref = new Date(now);
        const month = msg.FISB_month > 0 ? msg.FISB_month - 1 : ref.getUTCMonth(); // JS months are 0-based
        const day   = msg.FISB_day   > 0 ? msg.FISB_day       : ref.getUTCDate();
        let t = Date.UTC(ref.getUTCFullYear(), month, day,
            msg.FISB_hours, msg.FISB_minutes, msg.FISB_seconds || 0);
        if (!Number.isFinite(t)) return now;
        // A message with no month/day defaults to today's date from the arrival
        // clock — wrong by a day right around a UTC midnight rollover (e.g. a
        // 23:58 broadcast arriving just after 00:00 UTC would otherwise compute
        // as ~24h in the future). Roll back a day when that happens.
        if (t - now > 12 * 3600000) t -= 24 * 3600000;
        // Sanity guard against a corrupted/garbage frame.
        return Math.abs(t - now) > 24 * 3600000 ? now : t;
    }

    // ========== Public API ==========

    /** Add the NEXRAD overlay to a Leaflet map */
    addTo(map) {
        if (this._active) return; // already attached
        this._map = map;
        this._active = true;
        this._notifiedMap   = false; // reset so notification fires for this radar session
        this._loopReadyFired = false; // reset so loop-ready switch fires again

        // Re-register listener — remove first to prevent double-registration on re-enable
        this._fisb.removeEventListener('fisb:nexrad', this._onNexrad);
        this._fisb.addEventListener('fisb:nexrad', this._onNexrad);

        // Restart purge timer for this session
        if (this._purgeTimer) clearInterval(this._purgeTimer);
        this._purgeTimer = setInterval(() => this._purgeOld(), 30000);

        // Create canvas in Leaflet's overlay pane so it pans/zooms with the map
        this._canvas = document.createElement('canvas');
        this._canvas.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none;';
        this._canvas.className = 'fisb-nexrad-canvas';
        map.getPanes().overlayPane.appendChild(this._canvas);
        this._ctx = this._canvas.getContext('2d');
        this._mainTarget = { map, canvas: this._canvas, ctx: this._ctx };

        // Size canvas
        this._resizeCanvas();
        map.on('resize', this._onResize);

        // Redraw on any map movement (including during panning)
        map.on('move zoom moveend zoomend', this._onMove);

        // Re-hydrate frame history from IDB (cleared by remove() on the prior toggle).
        // Fire-and-forget; after hydration completes _checkLoopReady() notifies the map.
        if (this._frameHistory.length === 0) this._hydrate();

        // If hydrated frames already exist (prior addTo that was never removed), switch the
        // loop source to FIS-B now instead of waiting for the next live snapshot.
        if (!this._loopReadyFired && this._frameHistory.length >= 2) {
            this._loopReadyFired = true;
            window.app?.cockpitMap?.onFisbNexradLoopReady?.();
        }
    }

    /** Remove overlay from map */
    remove() {
        if (!this._active) return; // already detached
        this._active         = false;
        this._notifiedMap    = false;
        this._loopReadyFired = false;
        if (this._purgeTimer) { clearInterval(this._purgeTimer); this._purgeTimer = null; }
        if (this._snapTimer) { clearTimeout(this._snapTimer); this._snapTimer = null; }
        this._storeSince = 0;
        this._lastMain = null;
        this._fisb.removeEventListener('fisb:nexrad', this._onNexrad);
        if (this._canvas && this._canvas.parentNode) {
            this._canvas.parentNode.removeChild(this._canvas);
        }
        if (this._map) {
            this._map.off('move zoom moveend zoomend', this._onMove);
            this._map.off('resize', this._onResize);
        }
        this._blocks.clear();
        this._frameHistory = [];
        this._canvas = null;
        this._ctx = null;
        this._mainTarget = null;   // drop stale canvas/ctx ref so _draw()'s guard fires after teardown
        this._clearCbOverlays();
        this._stopInetSampling();
        this._map = null;
    }

    /** Toggle visibility */
    toggle(map) {
        if (this._active) {
            this.remove();
            return false;
        } else {
            this.addTo(map);
            return true;
        }
    }

    /** Whether the canvas overlay is currently attached to a map */
    get isActive() { return this._active; }

    /** Hide canvas without detaching from DOM or stopping data accumulation. */
    hide() {
        this._visible = false;
        if (this._canvas) this._canvas.style.display = 'none';
    }

    /** Show canvas and redraw current blocks. */
    show() {
        this._visible = true;
        if (this._canvas) this._canvas.style.display = '';
        if (!this._loopMode) this._draw();
    }

    /** Check if NEXRAD data is available */
    get hasData() { return this._blocks.size > 0; }

    /** Get frame history for radar loop playback */
    get frameHistory() { return this._frameHistory; }

    /** Register a callback fired whenever new loop frames become available
     *  (live snapshot or IDB hydration). RadarLoop uses this to self-start
     *  playback when it opened before any frames existed. Pass null to clear. */
    setOnReady(cb) { this._onReady = cb; }

    _fireOnReady() {
        if (!this._onReady) return;
        try { this._onReady(); } catch (_) {}
    }

    /** Get current block count */
    get blockCount() { return this._blocks.size; }

    getDataAgeMs(product) {
        if (product) {
            const t = this._newestAt[product];
            return t ? Date.now() - t : null;
        }
        return this._latestDataTime ? Date.now() - this._latestDataTime : null;
    }

    /** Draw the live (current) radar view — for use by RadarLoop when exiting loop mode.
     *  Bypasses the loop-mode guard: RadarLoop calls this deliberately (no-frames fallback). */
    drawLive() {
        if (!this._active || !this._mainTarget || this._visible === false) return;
        this._drawToTarget(this._mainTarget, ['conus', 'regional'], this._blocks);
    }

    // ========== NEXRAD Block Handling ==========

    _handleNexrad(msg) {
        if (!msg.NEXRAD?.length) return;

        const now = Date.now();
        const dataTime = FisbNexrad._parseFisbDataTime(msg, now);
        this._latestDataTime = dataTime;
        const blocks = msg.NEXRAD;
        if (!this._storeSince) this._storeSince = now;

        for (const block of blocks) {
            if (!block.Intensity || block.Intensity.length === 0) continue;

            const stored = {
                latN: block.LatNorth,
                lonW: block.LonWest,
                height: block.Height,
                width: block.Width,
                intensity: block.Intensity,
                radarType: block.Radar_Type,   // 63 Regional | 64 CONUS
                scale: block.Scale,             // 0 | 1 | 2
                received_at: now,
            };
            // Include product in key so Regional and CONUS blocks at the same lat/lon
            // origin don't overwrite each other (CONUS grid is 5× coarser but shares
            // some northwest-corner coordinates with the Regional grid).
            const key = `${FisbNexrad._productOf(stored)},${block.LatNorth},${block.LonWest}`;
            this._blocks.set(key, stored);
            const p = FisbNexrad._productOf(stored);
            if (now > this._newestAt[p]) this._newestAt[p] = now;
        }

        // Snapshot for radar loop (every radar.frameIntervalMinutes). Taken once the
        // burst this message starts has arrived, not at its first message; due when
        // that lands at least an interval after the last frame.
        // (A last frame well in the future means the clock stepped back: due now.)
        const lastSnap = this._frameHistory.length > 0
            ? this._frameHistory[this._frameHistory.length - 1].time : 0;
        const due = lastSnap > now + FisbNexrad.SNAPSHOT_SETTLE_MS
            || now + FisbNexrad.SNAPSHOT_SETTLE_MS - lastSnap >= this._snapIntervalMs;
        if (due && !this._snapTimer) {
            this._snapDueAt = now;
            this._armSnapshot(FisbNexrad.SNAPSHOT_SETTLE_MS);
        }

        // Redraw live view — suppressed in loop mode so historical frames aren't overwritten
        if (this._active) this._refreshMain();

        // CB building overlay — once we have a historical snapshot to compare against,
        // switch from internet sampling (if active) to FIS-B mode
        if (this._cbActive && this._frameHistory.length >= 1 && !this._loopMode) {
            this._stopInetSampling();
            this._updateCbFromFisb();
        }

        // Notify map to dim the internet tile once FIS-B has live data
        if (!this._notifiedMap && this._blocks.size > 0 && this._map) {
            this._notifiedMap = true;
            window.app?.cockpitMap?.onFisbNexradData?.();
        }
    }

    /** Take a loop snapshot if the store holds a full picture (see WARMUP_MS); otherwise
     *  the next message tries again. */
    _armSnapshot(ms) {
        this._snapTimer = setTimeout(() => {
            this._snapTimer = null;
            this._snapshotIfReady();
        }, ms);
    }

    _snapshotIfReady() {
        const now = Date.now();
        // Don't cut a CONUS burst in half (a Regional message can make a snapshot due
        // just before one starts): wait until CONUS has been quiet SNAPSHOT_SETTLE_MS.
        const sinceConus = now - this._newestAt.conus;
        if (sinceConus >= 0 && sinceConus < FisbNexrad.SNAPSHOT_SETTLE_MS
                && now - this._snapDueAt < FisbNexrad.SNAPSHOT_MAX_DEFER_MS) {
            this._armSnapshot(FisbNexrad.SNAPSHOT_SETTLE_MS - sinceConus);
            return;
        }
        let haveConus = false;
        for (const b of this._blocks.values()) {
            if (FisbNexrad._productOf(b) === 'conus' && !FisbNexrad._isExpired(b, now)) { haveConus = true; break; }
        }
        const warm = haveConus || (this._storeSince > 0 && now - this._storeSince >= FisbNexrad.WARMUP_MS);
        if (!warm) return;
        this._takeSnapshot(now, this._latestDataTime || now);
        // Notify map to switch the loop source to FIS-B once we have enough frames to animate.
        // Two frames = minimum for visible animation. Fire once per radar session.
        if (!this._loopReadyFired && this._frameHistory.length >= 2 && this._map) {
            this._loopReadyFired = true;
            window.app?.cockpitMap?.onFisbNexradLoopReady?.();
        }
    }

    /** Take a snapshot of current NEXRAD state for radar loop */
    _takeSnapshot(time, dataTime) {
        const snapshot = new Map();
        for (const [key, block] of this._blocks) {
            if (FisbNexrad._isExpired(block, time)) continue;   // not yet purged
            snapshot.set(key, { ...block, intensity: block.intensity.slice() });
        }
        if (snapshot.size === 0) return;    // skip empty snapshots
        this._frameHistory.push({ time, dataTime: dataTime || time, blocks: snapshot });
        while (this._frameHistory.length > this._maxFrames) {
            this._frameHistory.shift();
        }
        this._persistFrame(this._frameHistory[this._frameHistory.length - 1]);
        this._fireOnReady();
    }

    _openDb() {
        if (this._dbPromise) return this._dbPromise;
        this._dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open('flytab_radar', 1);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains('nexradFrames'))
                    db.createObjectStore('nexradFrames', { keyPath: 'dataTime' });
            };
            req.onsuccess = () => resolve(req.result);
            // Clear the cached promise on failure so the next call retries instead of
            // returning a permanently-rejected promise (a transient IDB open error on
            // Android would otherwise silently disable persistence for the whole session).
            req.onerror = () => { this._dbPromise = null; reject(req.error); };
        });
        return this._dbPromise;
    }

    async _persistFrame(snap) {
        try {
            const db = await this._openDb();
            const blocks = [];
            for (const [, b] of snap.blocks) blocks.push({ ...b, intensity: Array.from(b.intensity) });
            const rec = { dataTime: snap.dataTime, time: snap.time, blocks };
            const tx = db.transaction('nexradFrames', 'readwrite');
            tx.objectStore('nexradFrames').put(rec);
            await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
            await this._purgeDb();
        } catch (err) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('error', `radar persist failed: ${err.message}`);
        }
    }

    async _purgeDb() {
        const db = await this._openDb();
        const cutoff = Date.now() - this._cacheHours * 3600000;
        const tx = db.transaction('nexradFrames', 'readwrite');
        const store = tx.objectStore('nexradFrames');
        store.openCursor().onsuccess = (e) => {
            const cur = e.target.result;
            if (!cur) return;
            if ((cur.value.time || 0) < cutoff) cur.delete();
            cur.continue();
        };
        // Resolve only when the deletes have actually committed, so callers that await
        // _purgeDb() (and the try/catch around them) see cursor/tx errors.
        await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    }

    async _hydrate() {
        try {
            const db = await this._openDb();
            const cutoff = Date.now() - this._cacheHours * 3600000;
            const tx = db.transaction('nexradFrames', 'readonly');
            const recs = await new Promise((res, rej) => {
                const r = tx.objectStore('nexradFrames').getAll();
                r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error);
            });
            // Skip dataTimes already present from live frames that arrived during the
            // async open, so hydration never duplicates or interleaves with live data.
            const seen = new Set(this._frameHistory.map(f => f.dataTime));
            const fresh = recs.filter(r => (r.time || 0) >= cutoff && !seen.has(r.dataTime))
                              .sort((a, b) => a.dataTime - b.dataTime)
                              .slice(-this._maxFrames);
            for (const r of fresh) {
                const m = new Map();
                for (const b of r.blocks) m.set(`${FisbNexrad._productOf(b)},${b.latN},${b.lonW}`, b);
                this._frameHistory.push({ time: r.time, dataTime: r.dataTime, blocks: m });
            }
            // Keep newest-last ordering and the ring cap even if a live frame raced in.
            this._frameHistory.sort((a, b) => a.dataTime - b.dataTime);
            while (this._frameHistory.length > this._maxFrames) this._frameHistory.shift();
            // Seed live blocks + per-product age from the newest frame so the map/page
            // show SOMETHING immediately on reopen; a live frame will overwrite by key.
            // NOTE: these seeded blocks keep their original received_at, so _purgeOld() may
            // sweep them within ~15 min if the cache is old — that's intended. The durable
            // benefit of hydration is _frameHistory (the loop); the live-view seed is a bonus.
            const last = this._frameHistory[this._frameHistory.length - 1];
            if (last) {
                for (const [, b] of last.blocks) {
                    this._blocks.set(`${FisbNexrad._productOf(b)},${b.latN},${b.lonW}`, b);
                    const p = FisbNexrad._productOf(b);
                    this._newestAt[p] = Math.max(this._newestAt[p], last.time);
                }
            }
            // Notify the map to switch to FIS-B loop source if enough frames were loaded.
            // Covers the toggle path (addTo re-calls _hydrate after remove() cleared history).
            if (this._active && !this._loopReadyFired && this._frameHistory.length >= 2) {
                this._loopReadyFired = true;
                window.app?.cockpitMap?.onFisbNexradLoopReady?.();
            }
            if (this._frameHistory.length > 0) this._fireOnReady();
        } catch (err) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('error', `radar hydrate failed: ${err.message}`);
        }
    }

    // No snapshot of the about-to-expire store here: it was labelled with the purge
    // time, not the data's, and repeated the last frame. Loop snapshots already
    // persist every reception window.
    _purgeOld() {
        const now = Date.now();
        for (const [key, block] of this._blocks) {
            if (FisbNexrad._isExpired(block, now)) this._blocks.delete(key);
        }
        if (this._blocks.size === 0) this._storeSince = 0;
        if (this._active) this._refreshMain();
    }

    /** Redraw the main canvas after the live store changed: the live view, or, in loop
     *  mode, the live blocks RadarLoop shows while it has no frames yet (the warm-up can
     *  take ~15 min). A loop frame or an internet loop on screen is left alone. */
    _refreshMain() {
        if (!this._loopMode) this._draw();
        else if (this._lastMain && this._lastMain.blockMap === this._blocks) this._redrawLastMain();
    }

    // ========== Canvas Rendering ==========

    _resizeCanvas() {
        if (!this._canvas || !this._map) return;
        const size = this._map.getSize();
        // Canvas in overlay pane must match map container size
        this._canvas.width = size.x * 2; // oversized to handle pan offset
        this._canvas.height = size.y * 2;
        // Resizing clears the canvas; in loop mode redraw the frame on screen.
        if (!this._loopMode) this._draw();
        else this._redrawLastMain();
    }

    /** Redraw whatever was last drawn on the main canvas (loop frame or live). */
    _redrawLastMain() {
        if (!this._lastMain || !this._mainTarget) return;
        this._drawToTarget(this._mainTarget, this._lastMain.product, this._lastMain.blockMap);
    }

    /** Public: draw current blocks of one product to a target. */
    draw(target, product) {
        this._drawToTarget(target, product, this._blocks);
    }

    /** Draw a block map (live or snapshot) onto a target's canvas.
     *  product: a single product string or an ordered array — earlier entries are
     *  drawn first, so ['conus','regional'] renders the coarse CONUS mosaic
     *  underneath the finer Regional blocks (fills beyond regional coverage). */
    _drawToTarget(target, product, blockMap) {
        const { map, canvas, ctx } = target;
        if (!ctx || !map) return;

        if (target === this._mainTarget) this._lastMain = { product, blockMap };

        const topLeft = map.containerPointToLayerPoint([0, 0]);
        canvas.style.transform = `translate(${topLeft.x}px, ${topLeft.y}px)`;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (blockMap.size === 0) return;

        ctx.globalAlpha = this._opacity;
        const bounds = map.getBounds();
        const zoom = map.getZoom();
        const products = Array.isArray(product) ? product : [product];

        // CONUS bins are 5x coarser than Regional's; drawn together, CONUS only fills
        // where no current Regional block is held. The Regional footprints are cleared
        // before any Regional block is drawn (clearing one at a time wiped the shared
        // edge pixel of its neighbour: a light line at every block edge), so CONUS
        // never shows through Regional's no-echo bins. This replaces a rule that hid
        // every CONUS block touching the bounding box of all recent Regional blocks:
        // the box moved with the aircraft, turning CONUS on and off between frames,
        // and hid real echo inside the box but outside every Regional block (10/27).
        const ci = products.indexOf('conus'), ri = products.indexOf('regional');
        const regionalOverConus = ci >= 0 && ri > ci;
        const conusIdx = regionalOverConus ? FisbNexrad._conusIndex(blockMap) : null;

        for (const p of products) {
            const shown = [];
            for (const [, block] of blockMap) {
                if (FisbNexrad._productOf(block) !== p) continue;
                const blockS = block.latN - block.height;
                const blockE = block.lonW + block.width;
                if (block.latN < bounds.getSouth() || blockS > bounds.getNorth()) continue;
                if (blockE < bounds.getWest() || block.lonW > bounds.getEast()) continue;
                if (p === 'regional' && conusIdx) {
                    // A Regional block no longer refreshed (its tower out of range) is
                    // held 15 min; where the CONUS block it lies in is newer, CONUS shows.
                    const c = FisbNexrad._conusOver(conusIdx, block);
                    if (c && block.received_at < c.received_at - FisbNexrad.REGIONAL_CURRENT_MS) continue;
                }
                const rect = this._blockRect(map, block);
                if (rect) shown.push([block, rect]);
            }
            if (p === 'regional' && regionalOverConus) {
                for (const [, { nw, se }] of shown) {
                    const x0 = Math.floor(nw.x), y0 = Math.floor(nw.y);
                    ctx.clearRect(x0, y0, Math.ceil(se.x) - x0, Math.ceil(se.y) - y0);
                }
            }
            for (const [block, rect] of shown) this._drawBins(ctx, block, rect);
        }
        ctx.globalAlpha = 1.0;
    }

    /** CONUS blocks of a block map, bucketed by the whole degree of their north edge. */
    static _conusIndex(blockMap) {
        const idx = new Map();
        for (const [, b] of blockMap) {
            if (FisbNexrad._productOf(b) !== 'conus') continue;
            const k = Math.floor(b.latN);
            if (!idx.has(k)) idx.set(k, []);
            idx.get(k).push(b);
        }
        return idx;
    }

    /** The CONUS block a Regional block lies in (the one holding its centre), or null.
     *  No grid is assumed: blocks are wider north of 60N, and alignment comes from the
     *  FAA block numbering, not from Stratux. A CONUS block's north edge is at most its
     *  height (20') above the centre, so two degree buckets cover every candidate. */
    static _conusOver(conusIdx, block) {
        const lat = block.latN - block.height / 2, lon = block.lonW + block.width / 2;
        const EPS = 1e-9;
        for (const k of new Set([Math.floor(lat), Math.floor(lat + 1)])) {
            for (const c of conusIdx.get(k) || []) {
                if (lat <= c.latN + EPS && lat >= c.latN - c.height - EPS
                        && lon >= c.lonW - EPS && lon <= c.lonW + c.width + EPS) return c;
            }
        }
        return null;
    }

    /** Draw the main-map live view. Suppressed in loop mode — the purge timer and
     *  any other periodic caller must never overwrite loop playback frames. */
    _draw() {
        if (this._loopMode) return;
        this.drawLive();
    }

    /** Draw a single NEXRAD block */
    _drawBlock(ctx, map, block, zoom) {
        const rect = this._blockRect(map, block);
        if (rect) this._drawBins(ctx, block, rect);
    }

    /** A block's screen rectangle, or null when it has no bins or is too small to draw. */
    _blockRect(map, block) {
        const intensity = block.intensity;
        if (!intensity || intensity.length === 0) return null;

        // FIS-B NEXRAD blocks: 128 bins in a 32 (lon) x 4 (lat) grid,
        // ordered west-to-east then north-to-south (per Stratux nexrad.go).
        const cols = 32;
        const rows = Math.ceil(intensity.length / cols);

        // Compute pixel coordinates once per block (2 projections instead of 2*128)
        const nw = map.latLngToContainerPoint([block.latN, block.lonW]);
        const se = map.latLngToContainerPoint([block.latN - block.height, block.lonW + block.width]);
        const pxPerCol = (se.x - nw.x) / cols;
        const pxPerRow = (se.y - nw.y) / rows;

        if (pxPerCol < 0.3 || pxPerRow < 0.3) return null; // too small to render
        return { nw, se, cols, rows, pxPerCol, pxPerRow };
    }

    _drawBins(ctx, block, { nw, cols, rows, pxPerCol, pxPerRow }) {
        const intensity = block.intensity;
        const totalBins = intensity.length;
        // CONUS level 1 is "< 20 dBZ" and in practice no echo: Stratux fills empty CONUS
        // blocks with 1, and on 10/27 98% of the Southeast's level-1 bins had < 5 dBZ
        // (IEM). Drawn, it painted large green slabs over clear air. Regional level 1
        // (5-19 dBZ) is real light echo and is drawn.
        const minLevel = FisbNexrad._productOf(block) === 'conus' ? 2 : 1;

        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const idx = r * cols + c;
                if (idx >= totalBins) break;

                const level = intensity[idx];
                if (level < minLevel) continue; // no echo

                const color = FisbNexrad.COLORS[Math.min(level, 7)] || FisbNexrad.COLORS[7];
                if (!color) continue;

                const px = nw.x + c * pxPerCol;
                const py = nw.y + r * pxPerRow;

                ctx.fillStyle = color;
                ctx.fillRect(px, py, Math.max(pxPerCol, 1), Math.max(pxPerRow, 1));
            }
        }
    }

    /** Draw a specific historical frame of one product onto a target (radar loop). */
    drawFrame(target, product, frameIndex) {
        if (frameIndex < 0 || frameIndex >= this._frameHistory.length) return;
        const snap = this._frameHistory[frameIndex];
        if (!snap) return;
        this._drawToTarget(target, product, snap.blocks);
    }

    /** Enter loop mode (suppress live draws) */
    enterLoopMode() {
        this._loopMode = true;
        DiagLog.log('radar', `FisbNexrad.enterLoopMode: active=${this._active} hasCtx=${!!this._ctx}`);
        // Clear stale canvas so internet tile frames show through unobstructed
        if (this._ctx) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
        this._lastMain = null;   // a resize/move must not redraw live FIS-B over internet frames
    }

    /** Exit loop mode (resume live draws) */
    exitLoopMode() {
        DiagLog.log('radar', `FisbNexrad.exitLoopMode`);
        this._loopMode = false;
    }

    // ========== CB Building Detection ==========

    get cbBuildingActive() { return this._cbActive; }

    /**
     * Enable or disable the CB building overlay.
     * When on=true, uses FIS-B block history if available; falls back to internet tile sampling.
     */
    setCbBuilding(on) {
        if (on === this._cbActive) return;
        this._cbActive = on;
        if (on) {
            if (this._frameHistory.length >= 1 && this._blocks.size > 0) {
                this._updateCbFromFisb();
            } else if (this._cbInetLayer) {
                this._startInetSampling();
            }
        } else {
            this._clearCbOverlays();
            this._stopInetSampling();
        }
    }

    /**
     * Called by map.js when the internet radar tile layer is enabled (layer) or disabled (null).
     * When FIS-B has no data, internet tiles are sampled periodically for CB growth detection.
     */
    setCbInternetLayer(layer) {
        this._cbInetLayer = layer;
        if (!layer) {
            this._stopInetSampling();
        } else if (this._cbActive && this._blocks.size === 0) {
            this._startInetSampling();
        }
    }

    _startInetSampling() {
        if (this._cbInetTimer) return;
        this._sampleInternetTiles();
        this._cbInetTimer = setInterval(() => this._sampleInternetTiles(), 5 * 60 * 1000);
    }

    _stopInetSampling() {
        if (this._cbInetTimer) { clearInterval(this._cbInetTimer); this._cbInetTimer = null; }
    }

    /** Update CB overlays from FIS-B block data (current blocks vs most recent snapshot). */
    _updateCbFromFisb() {
        if (!this._cbActive || !this._map || this._loopMode) return;
        if (this._blocks.size === 0 || this._frameHistory.length < 1) return;

        const prev = this._clusterBlocks(this._frameHistory[this._frameHistory.length - 1].blocks);
        const curr = this._clusterBlocks(this._blocks);
        const lightGrid = this._buildLightGrid(this._blocks);
        this._renderCbOverlays(this._findBuildingCells(prev, curr), lightGrid);
    }

    /** Build a 0.25° grid of all FIS-B bins with level ≥ 1 (light echo and above). */
    _buildLightGrid(blockMap) {
        const GRID = 0.25;
        const gridCells = new Map();
        for (const [, block] of blockMap) {
            const cols = 32;
            const rows = Math.ceil(block.intensity.length / cols);
            const binH = block.height / rows;
            const binW = block.width / cols;
            for (let r = 0; r < rows; r++) {
                for (let c = 0; c < cols; c++) {
                    const idx = r * cols + c;
                    if (idx >= block.intensity.length) break;
                    if (block.intensity[idx] < 1) continue;
                    const lat = block.latN - (r + 0.5) * binH;
                    const lon = block.lonW + (c + 0.5) * binW;
                    const key = `${Math.round(lat / GRID)},${Math.round(lon / GRID)}`;
                    if (!gridCells.has(key)) {
                        gridCells.set(key, {
                            gLat: Math.round(lat / GRID),
                            gLon: Math.round(lon / GRID),
                        });
                    }
                }
            }
        }
        return gridCells;
    }

    /**
     * BFS outward from a building cluster's core cells into adjacent light-echo (≥1) cells.
     * Returns extra corner points (for hull expansion) for all newly reached cells.
     */
    _expandToLightEchoes(cluster, lightGrid) {
        const GRID = 0.25;
        const coreSet = new Set(cluster.cells.map(c => `${c.gLat},${c.gLon}`));
        const expanded = new Set(coreSet);
        const frontier = [...coreSet];
        const extraPoints = [];

        while (frontier.length > 0) {
            const k = frontier.pop();
            const [gLat, gLon] = k.split(',').map(Number);
            for (let dl = -1; dl <= 1; dl++) {
                for (let dm = -1; dm <= 1; dm++) {
                    if (dl === 0 && dm === 0) continue;
                    const nk = `${gLat + dl},${gLon + dm}`;
                    if (!expanded.has(nk) && lightGrid.has(nk)) {
                        expanded.add(nk);
                        frontier.push(nk);
                        const nlat = (gLat + dl) * GRID;
                        const nlon = (gLon + dm) * GRID;
                        extraPoints.push(
                            [nlat + GRID / 2, nlon - GRID / 2],
                            [nlat + GRID / 2, nlon + GRID / 2],
                            [nlat - GRID / 2, nlon - GRID / 2],
                            [nlat - GRID / 2, nlon + GRID / 2],
                        );
                    }
                }
            }
        }
        return extraPoints;
    }

    /**
     * Sample two IEM NEXRAD products (10 min ago vs current) for the visible viewport
     * and compare for growing storm cells.  Both fetches happen in parallel so results
     * appear within a few seconds of enabling the toggle — no accumulation wait needed.
     */
    async _sampleInternetTiles() {
        if (!this._map || !this._cbInetLayer || this._blocks.size > 0) return;

        const zoom = Math.max(6, Math.min(Math.floor(this._map.getZoom()), 7));
        const bounds = this._map.getBounds();
        const x0 = FisbNexrad._lon2tile(bounds.getWest(), zoom);
        const x1 = FisbNexrad._lon2tile(bounds.getEast(), zoom);
        const y0 = FisbNexrad._lat2tile(bounds.getNorth(), zoom);
        const y1 = FisbNexrad._lat2tile(bounds.getSouth(), zoom);

        if ((x1 - x0 + 1) * (y1 - y0 + 1) > 25) return;

        // Fetch 10-min-ago and current in parallel — instant growth comparison
        const [prevGrid, currGrid] = await Promise.all([
            this._sampleProduct('nexrad-n0q-m10m',   x0, x1, y0, y1, zoom),
            this._sampleProduct('nexrad-n0q-900913',  x0, x1, y0, y1, zoom),
        ]);

        if (prevGrid.size === 0 || currGrid.size === 0) return;

        // Split full-echo grids into core (≥3) for growth comparison and light (≥1) for hull expansion
        const prevCore = new Map([...prevGrid].filter(([, v]) => v.maxIntensity >= 3));
        const currCore = new Map([...currGrid].filter(([, v]) => v.maxIntensity >= 3));
        if (prevCore.size === 0 || currCore.size === 0) return;

        const prev = this._bfsClusters(prevCore);
        const curr = this._bfsClusters(currCore);
        this._renderCbOverlays(this._findBuildingCells(prev, curr), currGrid);
    }

    /** Fetch one IEM product for the given tile range and return an intensity grid. */
    async _sampleProduct(product, x0, x1, y0, y1, zoom) {
        const TSIZE = 256, STEP = 4, GRID = 0.25;
        const grid = new Map();

        const fetchTile = async (tx, ty) => {
            const url = `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/${product}/${zoom}/${tx}/${ty}.png`;
            const resp = await fetch(url, { mode: 'cors' });
            if (!resp.ok) return;
            const bmp = await createImageBitmap(await resp.blob());
            const oc = new OffscreenCanvas(TSIZE, TSIZE);
            const ctx2d = oc.getContext('2d');
            ctx2d.drawImage(bmp, 0, 0);
            const img = ctx2d.getImageData(0, 0, TSIZE, TSIZE);

            for (let py = 0; py < TSIZE; py += STEP) {
                for (let px = 0; px < TSIZE; px += STEP) {
                    const i = (py * TSIZE + px) * 4;
                    const level = FisbNexrad._rgbToNexradIntensity(
                        img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]);
                    if (level < 1) continue;
                    const lat = FisbNexrad._tile2lat(ty + py / TSIZE, zoom);
                    const lon = FisbNexrad._tile2lon(tx + px / TSIZE, zoom);
                    const gLat = Math.round(lat / GRID);
                    const gLon = Math.round(lon / GRID);
                    const key = `${gLat},${gLon}`;
                    const e = grid.get(key);
                    if (!e) grid.set(key, { gLat, gLon, sumIntensity: level, count: 1, maxIntensity: level });
                    else { e.sumIntensity += level; e.count++; e.maxIntensity = Math.max(e.maxIntensity, level); }
                }
            }
        };

        const tiles = [];
        for (let tx = x0; tx <= x1; tx++) {
            for (let ty = y0; ty <= y1; ty++) {
                tiles.push(fetchTile(tx, ty).catch(() => {}));
            }
        }
        await Promise.all(tiles);
        return grid;
    }

    /**
     * Cluster FIS-B intensity bins (≥ moderate) into connected components.
     * Bins are first snapped to a 0.25° grid then flood-filled (8-connectivity).
     */
    _clusterBlocks(blockMap) {
        const GRID = 0.25, MIN_LEVEL = 3;
        const gridCells = new Map();

        for (const [, block] of blockMap) {
            const cols = 32;
            const rows = Math.ceil(block.intensity.length / cols);
            const binH = block.height / rows;
            const binW = block.width / cols;

            for (let r = 0; r < rows; r++) {
                for (let c = 0; c < cols; c++) {
                    const idx = r * cols + c;
                    if (idx >= block.intensity.length) break;
                    const level = block.intensity[idx];
                    if (level < MIN_LEVEL) continue;

                    const lat = block.latN - (r + 0.5) * binH;
                    const lon = block.lonW + (c + 0.5) * binW;
                    const gLat = Math.round(lat / GRID);
                    const gLon = Math.round(lon / GRID);
                    const key = `${gLat},${gLon}`;
                    const e = gridCells.get(key);
                    if (!e) {
                        gridCells.set(key, {
                            gLat, gLon, sumIntensity: level, count: 1, maxIntensity: level,
                            _corners: [
                                [block.latN - r * binH,       block.lonW + c * binW],
                                [block.latN - r * binH,       block.lonW + (c + 1) * binW],
                                [block.latN - (r + 1) * binH, block.lonW + c * binW],
                                [block.latN - (r + 1) * binH, block.lonW + (c + 1) * binW],
                            ],
                        });
                    } else {
                        e.sumIntensity += level; e.count++; e.maxIntensity = Math.max(e.maxIntensity, level);
                    }
                }
            }
        }

        return this._bfsClusters(gridCells, cell => cell._corners);
    }

    /**
     * BFS connected-component clustering over a 0.25° intensity grid.
     * cornersFn(cell) → [[lat,lon]…] — if omitted, uses the cell's 0.25° tile corners.
     */
    _bfsClusters(gridCells, cornersFn) {
        const GRID = 0.25;
        const visited = new Set();
        const clusters = [];
        const getCorners = cornersFn ?? ((cell) => {
            const lat = cell.gLat * GRID, lon = cell.gLon * GRID;
            return [
                [lat + GRID / 2, lon - GRID / 2], [lat + GRID / 2, lon + GRID / 2],
                [lat - GRID / 2, lon - GRID / 2], [lat - GRID / 2, lon + GRID / 2],
            ];
        });

        for (const key of gridCells.keys()) {
            if (visited.has(key)) continue;
            const cluster = { cells: [], totalIntensity: 0, totalCount: 0, maxIntensity: 0, points: [] };
            const queue = [key];
            visited.add(key);

            while (queue.length > 0) {
                const k = queue.shift();
                const cell = gridCells.get(k);
                if (!cell) continue;
                cluster.cells.push(cell);
                cluster.totalIntensity += cell.sumIntensity;
                cluster.totalCount += cell.count;
                cluster.maxIntensity = Math.max(cluster.maxIntensity, cell.maxIntensity);
                cluster.points.push(...getCorners(cell));

                for (let dl = -1; dl <= 1; dl++) {
                    for (let dm = -1; dm <= 1; dm++) {
                        if (dl === 0 && dm === 0) continue;
                        const nk = `${cell.gLat + dl},${cell.gLon + dm}`;
                        if (!visited.has(nk) && gridCells.has(nk)) {
                            visited.add(nk);
                            queue.push(nk);
                        }
                    }
                }
            }

            if (cluster.cells.length > 0) {
                let sL = 0, sM = 0;
                for (const c of cluster.cells) { sL += c.gLat; sM += c.gLon; }
                const n = cluster.cells.length;
                cluster.centroid = [sL / n * GRID, sM / n * GRID];
                clusters.push(cluster);
            }
        }
        return clusters;
    }

    clusterBlocks() { return this._clusterBlocks(this._blocks); }

    /**
     * Clusters of a stored frame, computed once per frame. Stored frames never
     * change (deep copies, only pushed/shifted), and the convective engine asks
     * for every frame on every incoming NEXRAD block (PR B / B5). WeakMap: an
     * entry goes with its frame. Callers must not modify the result.
     */
    clustersForFrame(frameIndex) {
        if (frameIndex < 0 || frameIndex >= this._frameHistory.length) return [];
        const frame = this._frameHistory[frameIndex];
        if (!this._frameClusterCache) this._frameClusterCache = new WeakMap();
        let clusters = this._frameClusterCache.get(frame);
        if (!clusters) {
            clusters = this._clusterBlocks(frame.blocks);
            this._frameClusterCache.set(frame, clusters);
        }
        return clusters;
    }

    /**
     * Compare two cluster sets and return cells that are growing.
     * A cell is "building" if: area grew ≥25%, intensity grew ≥25%, gained heavy pixels,
     * or is a new significant cluster not present in the previous frame.
     */
    _findBuildingCells(prevClusters, currClusters) {
        const MATCH_DEG = 1.5; // ~90 nm max centroid drift between frames
        const building = [];

        for (const curr of currClusters) {
            if (curr.cells.length < 2) continue; // ignore single-cell noise

            let bestPrev = null, bestDist = MATCH_DEG;
            for (const prev of prevClusters) {
                const dLat = curr.centroid[0] - prev.centroid[0];
                const dLon = curr.centroid[1] - prev.centroid[1];
                const dist = Math.sqrt(dLat * dLat + dLon * dLon);
                if (dist < bestDist) { bestDist = dist; bestPrev = prev; }
            }

            if (!bestPrev) {
                // New cluster — flag if large enough to be meaningful
                if (curr.cells.length >= 3 && curr.maxIntensity >= 3) {
                    building.push({ ...curr, growthRate: 1.0, gainedHighIntensity: curr.maxIntensity >= 5 });
                }
                continue;
            }

            const areaGrowth = (curr.cells.length - bestPrev.cells.length) / Math.max(bestPrev.cells.length, 1);
            const intGrowth  = (curr.totalIntensity - bestPrev.totalIntensity) / Math.max(bestPrev.totalIntensity, 1);
            const gainedHigh = curr.maxIntensity >= 5 && bestPrev.maxIntensity < 5;
            const growthRate = Math.max(areaGrowth, intGrowth);

            if (growthRate >= 0.25 || gainedHigh) {
                building.push({ ...curr, growthRate, gainedHighIntensity: gainedHigh });
            }
        }
        return building;
    }

    /** Draw dashed polygon outlines and CB↑ labels for all building cells. */
    _renderCbOverlays(building, lightGrid) {
        if (!this._map) return;
        this._clearCbOverlays();

        for (const cell of building) {
            if (cell.points.length < 4) continue;

            // Expand polygon to include surrounding light-echo (≥1) areas — the early green dots
            const lightPoints = lightGrid ? this._expandToLightEchoes(cell, lightGrid) : [];
            const hull = this._convexHull([...cell.points, ...lightPoints]);
            if (hull.length < 3) continue;

            // Cyan outline stands out against red/orange NEXRAD blobs and convective rings.
            // Label retains warm-color severity coding; polygon stroke is purely "find me on the map."
            const isRapid = cell.growthRate >= 0.5 || cell.gainedHighIntensity;
            const labelColor = isRapid ? '#ff4400' : '#ff9900';

            const poly = L.polygon(hull, {
                color: '#00e5ff', weight: 4, fillColor: '#00e5ff', fillOpacity: 0.08,
                dashArray: '8,5', interactive: false, className: 'cb-build',
            }).addTo(this._map);
            this._cbOverlays.push(poly);

            const center = this._centroid(hull);
            const marker = L.marker(center, {
                icon: L.divIcon({
                    className:  'cb-build-label',
                    html:       `<div class="cb-build-text" style="color:${labelColor}">${isRapid ? 'CB↑↑' : 'CB↑'}</div>`,
                    iconSize:   [0, 0],
                    iconAnchor: [0, 8],
                }),
                interactive: false,
            }).addTo(this._map);
            this._cbLabelMarkers.push(marker);

            // Storm motion arrow — 15-min projected position at ~75% of mid-level wind.
            // FisbClient wind entries are { dir, spd } with dir the FD "from" direction; the storm moves toward dir + 180.
            // Only a trusted wind (station within windMaxStationNm of the cell, received within windMaxAgeMin): else no arrow.
            const wind = (this._fisb && typeof this._fisb.getTrustedWind === 'function')
                ? this._fisb.getTrustedWind(center[0], center[1], 18000) : null;
            if (wind && Number.isFinite(wind.dir) && Number.isFinite(wind.spd) && wind.spd > 5) {
                const stormDir = (wind.dir + 180) % 360;
                const distNm = wind.spd * 0.75 * (15 / 60);
                const tip = FisbClient._destPoint(center[0], center[1], stormDir, distNm);
                const arrow = L.polyline([[center[0], center[1]], [tip.lat, tip.lon]], {
                    color: '#00e5ff', weight: 3, opacity: 0.85, interactive: false, className: 'cb-build',
                }).addTo(this._map);
                this._cbOverlays.push(arrow);
            }
        }
    }

    _clearCbOverlays() {
        for (const o of this._cbOverlays)     { if (this._map) this._map.removeLayer(o); }
        for (const m of this._cbLabelMarkers) { if (this._map) this._map.removeLayer(m); }
        this._cbOverlays = [];
        this._cbLabelMarkers = [];
    }

    /** Andrew's monotone chain convex hull. Points are [lat, lon]. */
    _convexHull(rawPoints) {
        if (rawPoints.length < 3) return rawPoints;
        const seen = new Set();
        const pts = rawPoints.filter(p => {
            const k = `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
            return seen.has(k) ? false : (seen.add(k), true);
        });
        if (pts.length < 3) return pts;
        pts.sort((a, b) => a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]);

        const cross = (O, A, B) =>
            (A[0] - O[0]) * (B[1] - O[1]) - (A[1] - O[1]) * (B[0] - O[0]);

        const lower = [];
        for (const p of pts) {
            while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
            lower.push(p);
        }
        const upper = [];
        for (let i = pts.length - 1; i >= 0; i--) {
            const p = pts[i];
            while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
            upper.push(p);
        }
        lower.pop(); upper.pop();
        return lower.concat(upper);
    }

    _centroid(points) {
        let sL = 0, sM = 0;
        for (const p of points) { sL += p[0]; sM += p[1]; }
        return [sL / points.length, sM / points.length];
    }

    /**
     * Map an RGBA pixel from an IEM N0Q composite NEXRAD tile to intensity 0–7.
     * Color values match the NWS standard N0Q palette used by Iowa State Mesonet.
     * PNG tiles use an indexed palette — colors are exact, no compression artifacts.
     */
    static _rgbToNexradIntensity(r, g, b, a) {
        if (a < 30) return 0;                          // transparent — no echo
        if (r < 30 && g < 30 && b < 30) return 0;     // near-black — below noise floor

        // Magenta  (248,   0, 253): 65–70 dBZ → 7
        if (r > 200 && g < 30 && b > 200) return 7;
        // Purple   (152,  84, 198): 70–75 dBZ → 7
        if (b > 150 && r > 100 && r < 200 && g > 40 && g < 130) return 7;
        // White    (255, 255, 255): 75+ dBZ → 7 (rare extreme)
        if (r > 220 && g > 220 && b > 220) return 7;

        // Bright red (253,  0,  0): 50–55 dBZ → 5
        if (r > 230 && g < 20 && b < 20) return 5;
        // Dark red   (188–212, 0, 0): 55–65 dBZ → 6
        if (r > 160 && r <= 230 && g < 20 && b < 20) return 6;

        // Orange  (253, 149,  0): 45–50 dBZ → 4
        if (r > 220 && g > 100 && g < 180 && b < 20) return 4;
        // Amber   (229, 188,  0): 40–45 dBZ → 4
        if (r > 180 && g > 150 && g < 220 && b < 20) return 4;
        // Yellow  (253, 248,  2): 35–40 dBZ → 3
        if (r > 220 && g > 220 && b < 15) return 3;

        // Dark green   (  0, 142, 0): 30–35 dBZ → 3
        if (g > 100 && g < 170 && r < 20 && b < 20) return 3;
        // Medium green (  1, 197, 1): 25–30 dBZ → 2
        if (g >= 170 && g < 220 && r < 20 && b < 20) return 2;
        // Bright green (  2, 253, 2): 20–25 dBZ → 2
        if (g >= 220 && r < 20 && b < 20) return 2;

        // Cyan        (  4, 233, 231): 5–10 dBZ → 1
        if (g > 200 && b > 200 && r < 20) return 1;
        // Light blue  (  1, 159, 244): 10–15 dBZ → 1
        if (b > 210 && g > 120 && g < 200 && r < 20) return 1;
        // Blue        (  3,   0, 244): 15–20 dBZ → 1
        if (b > 210 && g < 30 && r < 20) return 1;

        return 0;
    }

    /** Export cached frames as NDJSON to the on-device server (next to flight CSVs). */
    async exportFrames() {
        if (!this._frameHistory.length) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('radar', 'exportFrames: no frames to export');
            return { ok: true, path: null, frames: 0 };
        }
        const lines = this._frameHistory.map(snap => {
            const NEXRAD = [];
            for (const [, b] of snap.blocks) NEXRAD.push({
                Radar_Type: b.radarType, Scale: b.scale,
                LatNorth: b.latN, LonWest: b.lonW, Height: b.height, Width: b.width,
                Intensity: Array.from(b.intensity),
            });
            // A snapshot bundles whatever was in _blocks (often BOTH products), so there is no
            // single true message PID; stamp it from the first block. The app's replay keys off
            // each block's Radar_Type via _productOf(), so the message PID is informational only.
            const pid = NEXRAD[0]?.Radar_Type ?? 63;
            return JSON.stringify({ Product_id: pid, NEXRAD,
                LocaltimeReceived: new Date(snap.dataTime).toISOString() });
        });
        const iso = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const path = `flights/nexrad-${iso}.ndjson`;
        const base = (typeof FlightRecorder !== 'undefined' && FlightRecorder.LOCAL_BASE)
            ? FlightRecorder.LOCAL_BASE : 'http://localhost:9090';
        try {
            const resp = await fetch(`${base}/${path}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/x-ndjson' },
                body: lines.join('\n'),
            });
            if (typeof DiagLog !== 'undefined') DiagLog.log('radar', `exportFrames → ${path} (${lines.length} frames, ok=${resp.ok})`);
            return { ok: resp.ok, path, frames: lines.length };
        } catch (err) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('error', `exportFrames failed: ${err.message}`);
            return { ok: false, path, frames: lines.length, error: err.message };
        }
    }

    /** Web mercator tile coordinate helpers. */
    static _lon2tile(lon, z) {
        return Math.floor((lon + 180) / 360 * Math.pow(2, z));
    }
    static _lat2tile(lat, z) {
        const r = lat * Math.PI / 180;
        return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z));
    }
    static _tile2lat(yf, z) {
        const n = Math.PI - 2 * Math.PI * yf / Math.pow(2, z);
        return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    }
    static _tile2lon(xf, z) {
        return xf / Math.pow(2, z) * 360 - 180;
    }
}
