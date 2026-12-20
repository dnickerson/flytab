/**
 * Flight debrief replay: draws a recorded flight on the live map (one replay layer group), with a
 * REPLAY marker and a playback bar. Offline and read-only: it only uses the CockpitMap debrief API
 * (beginDebrief / endDebrief) and the data it is given; it never touches StratuxClient, GpsSource,
 * EngineClient, the recorder or any live layer. Needs FlightReplayData and FlightPlotsData,
 * wireTap (shared/tap-utils.js) and Leaflet (L).
 *
 * start() while already running: stops the running replay first (endDebrief), then starts again,
 * so beginDebrief is never called twice with a second callback.
 *
 * Recorded layers (when FlightReplayLayers is loaded and start() is given the CSV name): the flight's
 * traffic, ADS-B radar and METAR dots, loaded in the background (start never waits for or fails on
 * the load), drawn for the replay moment, under the TRAFFIC and WEATHER switches. Recorded text
 * reaches the DOM only through textContent. Uses window.app.fisbNexrad._drawToTarget for the radar
 * (its own canvas, never the live one) and window.app.vectorLayers._aptPositions for dot positions.
 */
class FlightReplay {
    static SPEEDS = [1, 4, 16, 60];
    static SPEED_KEY = 'flytab_replay_speed';
    static TICK_MS = 200;
    static DEFAULT_SPEED = 16;
    // Leaflet path options and inline marker styles take a colour string, not a CSS variable:
    // these are the Flight Data tokens --fp-cyl-2 (orange: not own-ship red #ff0000, not the
    // route magenta #ff44ff) and --fp-slate (greyed marker, no GPS position).
    static COLOR = '#d4570f';
    static COLOR_GREY = '#7c8796';
    static LAYER_KEYS = { traffic: 'flytab_replay_traffic', weather: 'flytab_replay_weather' };
    // After a pan or zoom the live airport positions (the dot positions) arrive asynchronously
    // (VectorMapLayers updates 300 ms after the map settles, then queries NASR): look again then.
    static DOT_RECHECK_MS = 1500;
    static TRAFFIC_COLORS = ['#ffffff', '#ffaa00', '#ff4444'];   // FlightReplayLayers.styleTraffic

    constructor(cockpitMap) {
        this._cm = cockpitMap;
        this._speed = FlightReplay._loadSpeed();
        this._active = false;
        this._fitted = new WeakSet();   // fit once per data object, without keeping it alive
        this._suspended = false;
        this._timer = null;
        this._playing = false;
        this._ms = null;
        this._data = null;
        this._loadToken = 0;
        this._rec = null;
    }

    /** Saved switch state: '0' is off; absent (or anything else) is on. */
    static _loadSwitch(kind) {
        try { return localStorage.getItem(FlightReplay.LAYER_KEYS[kind]) !== '0'; } catch (_) {}
        return true;
    }

    static _loadSpeed() {
        try {
            const v = Number(localStorage.getItem(FlightReplay.SPEED_KEY));
            if (FlightReplay.SPEEDS.includes(v)) return v;
        } catch (_) {}
        return FlightReplay.DEFAULT_SPEED;
    }

    get momentMs() { return this._active ? this._ms : null; }

    _log(msg) { try { if (typeof DiagLog !== 'undefined') DiagLog.log('debrief', msg); } catch (_) {} }

    // ========== Lifecycle ==========

    /** Returns false (nothing added) if the map refuses or there is nothing to draw. */
    start({ data, momentMs, onEngine, onAbort, name } = {}) {
        if (this._active) this.stop();
        if (!data || !data.times || !data.times.length) return false;
        const trackObj = FlightReplayData.track(data);
        const segs = trackObj.segments.filter((s) => s.length >= 2);   // as FlightReplayData.hasPosition
        if (!segs.length) return false;
        this._opts = { onEngine, onAbort };
        this._data = data;
        this._track = trackObj;
        if (!this._cm.beginDebrief(() => this._onMapAbort())) { this._data = null; this._track = null; this._opts = null; return false; }
        this._active = true;
        try {
            const first = data.times[segs[0][0]], last = data.times[data.times.length - 1];
            this._ms = Number.isFinite(momentMs) ? Math.min(Math.max(momentMs, data.times[0]), last) : first;
            this._follow = true;
            this._buildLayer(segs);
            this._buildBar();
            this._map().on('dragstart', this._onDrag = () => this._setFollow(false));
            this._dragWired = true;
            this._startLayers(name);
            if (!this._fitted.has(data)) {
                this._fit(segs);
                this._fitted.add(data);   // only after a successful fit
            }
            this._render(false);
        } catch (err) {
            this._log(`replay start failed: ${err?.message || err}`);
            this.stop();
            return false;
        }
        return true;
    }

    /** Idempotent. Every step runs even if one throws. */
    stop() {
        if (!this._active) return;
        this._teardown();
        try { this._cm.endDebrief(); } catch (err) { this._log(`replay endDebrief failed: ${err?.message || err}`); }
    }

    /** The map gave the view back by itself (aircraft moving, recording, destroy): no endDebrief. */
    _onMapAbort() {
        if (!this._active) return;
        const cb = this._opts?.onAbort;
        this._teardown();
        try { if (cb) cb(); } catch (err) { this._log(`replay onAbort failed: ${err?.message || err}`); }
    }

    _teardown() {
        this._active = false;
        this._playing = false;
        const step = (name, fn) => { try { fn(); } catch (err) { this._log(`replay ${name} failed: ${err?.message || err}`); } };
        step('timer', () => this._clearTimer());
        step('drag listener', () => { if (this._dragWired) this._map().off('dragstart', this._onDrag); });
        step('layer', () => { if (this._layer) this._map().removeLayer(this._layer); });
        step('bar', () => { if (this._bar && this._bar.parentNode) this._bar.parentNode.removeChild(this._bar); });
        step('recorded load', () => { if (this._loadAbort) this._loadAbort.abort(); });
        step('traffic layer', () => { if (this._trafficGroup) this._map().removeLayer(this._trafficGroup); });
        step('dot layer', () => { if (this._wxGroup) this._map().removeLayer(this._wxGroup); });
        step('radar canvas', () => { if (this._radarCanvas && this._radarCanvas.parentNode) this._radarCanvas.parentNode.removeChild(this._radarCanvas); });
        step('map listeners', () => {
            if (!this._viewWired) return;
            const m = this._map();
            m.off('moveend', this._onMapView); m.off('zoomend', this._onMapView); m.off('resize', this._onMapResize);
        });
        step('dot timer', () => this._clearDotTimer());
        step('airport hook', () => { window.app?.airportPopup?.setReplayWx?.(null); });
        step('airport end', () => { window.app?.airportPopup?.replayEnded?.(); });
        this._loadToken++;   // a load still in flight is ignored when it resolves
        this._loadAbort = null; this._rec = null; this._radar = null; this._radarBlocks = null;
        this._trafficGroup = null; this._trafficMarkers = null; this._wxGroup = null; this._wxKey = null;
        this._radarCanvas = null; this._radarTarget = null; this._layersDirty = false;
        this._viewWired = false; this._onMapView = null; this._onMapResize = null;
        this._layerStatus = null; this._layerOn = null; this._layersLoading = false; this._trafficDrawKey = null;
        this._dragWired = false; this._onDrag = null;
        this._layer = this._bar = this._marker = this._flown = null;
        this._els = null; this._shownIcon = null; this._lastFlownKey = null; this._scrubDragging = false;
        this._data = this._track = this._drawn = this._pos = this._opts = null;
        this._ms = null; this._suspended = false;
    }

    _map() { return this._cm.map; }

    // ========== Layer ==========

    _buildLayer(segs) {
        const data = this._data;
        const c = data.columns;
        // One budget for the whole flight, shared by segment length (each keeps at least 2 points).
        const totalRows = segs.reduce((a, s) => a + s.length, 0);
        this._drawn = segs.map((s) => {
            const share = Math.max(2, Math.floor(FlightReplayData.MAX_DRAW_POINTS * s.length / totalRows));
            const rows = FlightReplayData.decimate(s, share);
            return { rows, ll: rows.map((r) => [c.latitude[r], c.longitude[r]]) };
        });
        const full = this._drawn.map((d) => L.polyline(d.ll.length > 1 ? d.ll : [], {
            color: FlightReplay.COLOR, weight: 3, opacity: 0.45, interactive: false }));
        this._flown = L.polyline([], { color: FlightReplay.COLOR, weight: 5, opacity: 1, interactive: false });
        const pos = FlightReplayData.positionAt(data, this._track, this._ms);
        this._marker = L.marker([pos.lat, pos.lon], { icon: this._icon(pos), interactive: false, keyboard: false, zIndexOffset: 900 });
        this._layer = L.layerGroup([...full, this._flown, this._marker]);
        this._map().addLayer(this._layer);
    }

    _icon(pos) {
        const grey = pos.noFix;
        const rot = Number.isFinite(pos.course) ? Math.round(pos.course) : 0;
        const key = `${grey}|${rot}`;
        if (this._shownIcon && this._shownIcon.key === key) return this._shownIcon.icon;
        const color = grey ? FlightReplay.COLOR_GREY : FlightReplay.COLOR;
        const icon = L.divIcon({
            className: 'fr-marker' + (grey ? ' fr-marker-grey' : ''),
            iconSize: [64, 56], iconAnchor: [32, 22],
            html: `<div class="fr-marker-arrow" style="color:${color};transform:rotate(${rot}deg)"><svg width="44" height="44" viewBox="0 0 48 48"><path fill="currentColor" stroke="none" d="M24,2 L40,42 L24,34 L8,42 Z"/></svg></div>`
                + `<div class="fr-marker-label" style="border-color:${color}">REPLAY</div>`
        });
        this._shownIcon = { key, icon };
        return icon;
    }

    _fit(segs) {
        const c = this._data.columns;
        let a = Infinity, b = Infinity, x = -Infinity, y = -Infinity;
        for (const s of segs) for (const r of s) {
            if (c.latitude[r] < a) a = c.latitude[r];
            if (c.latitude[r] > x) x = c.latitude[r];
            if (c.longitude[r] < b) b = c.longitude[r];
            if (c.longitude[r] > y) y = c.longitude[r];
        }
        this._map().fitBounds([[a, b], [x, y]], { animate: false, maxZoom: 14, paddingTopLeft: [24, 24], paddingBottomRight: [24, 120] });
    }

    _flownLatLngs(idx, pos) {
        const out = [];
        for (const d of this._drawn) {
            if (d.rows[0] > idx) break;
            let lo = 0, hi = d.rows.length;   // count of drawn rows <= idx
            while (lo < hi) { const mid = (lo + hi) >> 1; if (d.rows[mid] <= idx) lo = mid + 1; else hi = mid; }
            const ring = d.ll.slice(0, lo);
            if (d === this._drawn[this._drawn.length - 1] || d.rows[d.rows.length - 1] > idx) {
                if (!pos.noFix) ring.push([pos.lat, pos.lon]);
            }
            if (ring.length > 1) out.push(ring);
        }
        return out;
    }

    // ========== Recorded traffic, radar and METAR dots ==========

    /** Switches, map listeners, airport hook, then the background load. Never throws, never waits. */
    _startLayers(name) {
        const token = ++this._loadToken;
        this._layerOn = { traffic: FlightReplay._loadSwitch('traffic'), weather: FlightReplay._loadSwitch('weather') };
        this._layerStatus = { traffic: 'none', weather: 'none' };
        this._rec = null; this._layersDirty = false; this._layersLoading = false; this._trafficDrawKey = null;
        try {
            this._onMapView = () => this._mapViewChanged(false);
            this._onMapResize = () => this._mapViewChanged(true);
            const m = this._map();
            this._viewWired = true;   // before on(): teardown offs all three even if one on() throws
            m.on('moveend', this._onMapView); m.on('zoomend', this._onMapView); m.on('resize', this._onMapResize);
        } catch (err) { this._log(`replay map listeners failed: ${err?.message || err}`); }
        try { window.app?.airportPopup?.setReplayWx?.((icao) => this.metarFor(icao)); } catch (err) { this._log(`replay airport hook failed: ${err?.message || err}`); }
        try {
            if (typeof FlightReplayLayers === 'undefined' || !FlightReplayLayers.companionNames(name)) return;
            const ac = this._loadAbort = new AbortController();
            this._layerStatus = { traffic: 'loading', weather: 'loading' };
            this._layersLoading = true;
            Promise.resolve(FlightReplayLayers.load(name, { signal: ac.signal, startMs: this._data.times[0] })).then(
                (res) => this._onLayersLoaded(token, ac, res),
                (err) => this._onLayersLoaded(token, ac, null, err));
        } catch (err) {
            this._log(`replay recorded load failed: ${err?.message || err}`);
            this._layerStatus = { traffic: 'none', weather: 'none' };
            this._loadAbort = null;
            this._layersLoading = false;
        } finally {
            this._renderSwitches();
        }
    }

    _onLayersLoaded(token, ac, res, err) {
        // A replay that ended or restarted since: its data is not ours.
        if (token !== this._loadToken || ac !== this._loadAbort || !this._active || ac.signal.aborted) return;
        this._loadAbort = null;
        this._layersLoading = false;
        try {
            if (err || !res || !res.status) throw err || new Error('no result');
            const ok = (s) => (s === 'ok' || s === 'part' ? s : 'none');
            this._layerStatus = { traffic: ok(res.status.traffic), weather: ok(res.status.weather) };
            const w = res.weather || null;
            this._rec = { traffic: Array.isArray(res.traffic) ? res.traffic : [], weather: w };
            this._radar = (w && Array.isArray(w.radar) && w.radar.length && typeof FlightReplayRadar !== 'undefined')
                ? new FlightReplayRadar(w.radar) : null;
        } catch (e) {
            this._log(`replay recorded load failed: ${e?.message || e}`);
            this._layerStatus = { traffic: 'none', weather: 'none' };
            this._rec = null; this._radar = null;
        }
        this._renderSwitches();
        try { this._renderLayers(true); } catch (e) { this._log(`replay recorded layers failed: ${e?.message || e}`); }
        // An airport panel opened during the load showed "loading": let it re-read the recorded METAR.
        try { window.app?.airportPopup?.replayMomentChanged?.(); } catch (e) { this._log(`replay moment hook failed: ${e?.message || e}`); }
    }

    _renderSwitches() {
        const e = this._els;
        if (!e || !e.traffic || !this._layerStatus) return;
        const suffix = { loading: ' …', none: ' NONE', part: ' PART', ok: '' };
        for (const kind of ['traffic', 'weather']) {
            const b = e[kind], st = this._layerStatus[kind];
            const usable = st === 'ok' || st === 'part';
            b.textContent = kind.toUpperCase() + (suffix[st] ?? ' NONE');
            b.disabled = !usable;
            const on = usable && this._layerOn[kind];
            b.classList.toggle('fr-on', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
    }

    _toggleLayer(kind) {
        if (!this._active || !this._layerStatus) return;
        const st = this._layerStatus[kind];
        if (st !== 'ok' && st !== 'part') return;   // touch events still reach a disabled button
        this._layerOn[kind] = !this._layerOn[kind];
        try { localStorage.setItem(FlightReplay.LAYER_KEYS[kind], this._layerOn[kind] ? '1' : '0'); } catch (_) {}
        this._renderSwitches();
        try { this._renderLayers(true); } catch (err) { this._log(`replay recorded layers failed: ${err?.message || err}`); }
    }

    _usable(kind) {
        const st = this._layerStatus && this._layerStatus[kind];
        return !!this._rec && (st === 'ok' || st === 'part') && !!this._layerOn[kind];
    }

    /** Draw the switched-on recorded layers for the current moment; remove the switched-off ones. */
    _renderLayers(force, pos) {
        if (!this._active || this._suspended || !this._rec) return;
        force = force || this._layersDirty;
        this._layersDirty = false;
        const ms = this._ms;
        if (this._usable('traffic')) this._renderTraffic(ms, pos || FlightReplayData.positionAt(this._data, this._track, ms));
        else this._removeTraffic();
        if (this._usable('weather') && this._rec.weather) {
            this._renderRadar(ms, force);
            this._renderDots(ms, force);
        } else this._removeWeather();
    }

    /** moveend / zoomend / resize. Also runs during a fail-safe abort (endDebrief's setView). */
    _mapViewChanged(resized) {
        if (!this._active || this._cm.isDebriefing?.() === false) return;
        if (this._suspended) { this._layersDirty = true; return; }
        try {
            if (resized) this._sizeRadarCanvas();
            this._drawRadar();
            if (this._wxGroup) {
                this._renderDots(this._ms, false);
                this._clearDotTimer();
                this._dotTimer = setTimeout(() => {
                    this._dotTimer = null;
                    if (!this._active || this._suspended || !this._wxGroup) return;
                    try { this._renderDots(this._ms, false); } catch (err) { this._log(`replay dots failed: ${err?.message || err}`); }
                }, FlightReplay.DOT_RECHECK_MS);
            }
        } catch (err) { this._log(`replay map redraw failed: ${err?.message || err}`); }
    }

    _clearDotTimer() { if (this._dotTimer != null) { clearTimeout(this._dotTimer); this._dotTimer = null; } }

    _renderTraffic(ms, pos) {
        const targets = FlightReplayLayers.trafficAt(this._rec.traffic, ms);
        let own = null;
        if (pos && !pos.noFix && Number.isFinite(pos.lat) && Number.isFinite(pos.lon)) {
            const altFt = FlightReplayData.barValues(this._data, pos.idx).altFt;
            if (Number.isFinite(altFt)) own = { lat: pos.lat, lon: pos.lon, altFt };
        }
        // Labels and band as the live map (map.js _updateTraffic).
        const cfg = (typeof CockpitConfig !== 'undefined' && CockpitConfig?.raw?.traffic) || {};
        const band = { maxAboveAlt: cfg.maxAboveAlt ?? 5000, maxBelowAlt: cfg.maxBelowAlt ?? 5000 };
        const showCs = cfg.showCallsign !== false;
        const showAlt = !!this._cm._showTrafficAlt;
        if (!this._trafficGroup) {
            this._trafficGroup = L.layerGroup();
            this._trafficMarkers = new Map();
            this._map().addLayer(this._trafficGroup);
            this._trafficDrawKey = null;
        }
        // Nothing that styles the targets changed since the last draw: no marker work this tick.
        const k = this._trafficDrawKey;
        const ownKey = own ? `${own.lat},${own.lon},${own.altFt}` : '';
        if (k && k.targets === targets && k.own === ownKey && k.above === band.maxAboveAlt
            && k.below === band.maxBelowAlt && k.showCs === showCs && k.showAlt === showAlt) return;
        this._trafficDrawKey = { targets, own: ownKey, above: band.maxAboveAlt, below: band.maxBelowAlt, showCs, showAlt };
        const styled = FlightReplayLayers.styleTraffic(targets, own, band);
        const seen = new Set();
        for (const s of styled) {
            const hdg = Number.isFinite(s.hdg) ? Math.round(s.hdg) : 0;
            const color = FlightReplay.TRAFFIC_COLORS.includes(s.color) ? s.color : '#ffffff';
            const alt = showAlt ? (s.altLabel || '') : '';
            const cs = showCs ? (s.cs || '') : '';
            const key = `${hdg}|${color}|${alt}|${cs}`;
            seen.add(s.icao);
            const have = this._trafficMarkers.get(s.icao);
            if (have) {
                if (have.lat !== s.lat || have.lon !== s.lon) { have.marker.setLatLng([s.lat, s.lon]); have.lat = s.lat; have.lon = s.lon; }
                if (have.key !== key) { have.marker.setIcon(this._trafficIcon(s.icao, hdg, color, alt, cs)); have.key = key; }
            } else {
                const marker = L.marker([s.lat, s.lon], { icon: this._trafficIcon(s.icao, hdg, color, alt, cs),
                    interactive: false, keyboard: false, zIndexOffset: 500 });
                this._trafficGroup.addLayer(marker);
                this._trafficMarkers.set(s.icao, { marker, key, lat: s.lat, lon: s.lon });
            }
        }
        for (const [icao, have] of this._trafficMarkers) {
            if (!seen.has(icao)) { this._trafficGroup.removeLayer(have.marker); this._trafficMarkers.delete(icao); }
        }
    }

    /** DOM nodes only; the arrow SVG is built from a whole number and a colour constant. */
    _trafficIcon(icao, hdg, color, alt, cs) {
        const wrap = this._el('div', 'fr-traffic-wrap');
        wrap.dataset.icao = icao;
        const arrow = this._el('div', 'fr-traffic-arrow');
        if (typeof CockpitMap !== 'undefined' && CockpitMap._trafficSvg) arrow.innerHTML = CockpitMap._trafficSvg(hdg, color, false);
        wrap.appendChild(arrow);
        for (const [cls, text] of [['fr-traffic-alt', alt], ['fr-traffic-cs', cs]]) {
            if (!text) continue;
            const lbl = this._el('div', cls, text);
            lbl.style.color = color;
            wrap.appendChild(lbl);
        }
        const labelled = !!(alt || cs);
        return L.divIcon({ className: 'fr-traffic', html: wrap,
            iconSize: labelled ? [56, 44] : [24, 24], iconAnchor: labelled ? [28, 12] : [12, 12] });
    }

    _removeTraffic() {
        if (!this._trafficGroup) return;
        const g = this._trafficGroup;
        this._trafficGroup = null; this._trafficMarkers = null; this._trafficDrawKey = null;
        this._map().removeLayer(g);
    }

    _renderRadar(ms, force) {
        if (!this._radar) return;
        const prev = this._radarBlocks;
        const r = this._radar.at(ms);
        this._radarBlocks = r.blocks;
        // A backward seek starts a new block map. at() reports that as changed too; this check is a backup.
        if (r.blocks !== prev) force = true;
        const fisb = window.app?.fisbNexrad;
        if (!fisb || typeof fisb._drawToTarget !== 'function') return;
        if (!this._radarCanvas) {
            const c = document.createElement('canvas');
            c.className = 'fr-radar';
            c.style.position = 'absolute'; c.style.top = '0'; c.style.left = '0'; c.style.pointerEvents = 'none';
            const ctx = c.getContext('2d');
            if (!ctx) return;
            // First in the overlay pane: under the replay track's renderer.
            const pane = this._map().getPanes().overlayPane;
            pane.insertBefore(c, pane.firstChild);
            this._radarCanvas = c;
            this._radarTarget = { map: this._map(), canvas: c, ctx };
            this._sizeRadarCanvas();
            force = true;
        }
        if (r.changed || force) this._drawRadar();
    }

    /** CSS pixels, map size; width and height as attributes (resizing clears the canvas). */
    _sizeRadarCanvas() {
        if (!this._radarCanvas) return;
        const s = this._map().getSize();
        this._radarCanvas.setAttribute('width', String(Math.max(0, Math.round(s.x))));
        this._radarCanvas.setAttribute('height', String(Math.max(0, Math.round(s.y))));
    }

    _drawRadar() {
        const fisb = window.app?.fisbNexrad;
        if (!this._radarTarget || !this._radarBlocks || !fisb || typeof fisb._drawToTarget !== 'function') return;
        // The map may have been resized while suspended (Engine view): size before every draw.
        const sz = this._map().getSize();
        const c = this._radarCanvas;
        if (c && (c.getAttribute('width') !== String(Math.max(0, Math.round(sz.x)))
            || c.getAttribute('height') !== String(Math.max(0, Math.round(sz.y))))) this._sizeRadarCanvas();
        fisb._drawToTarget(this._radarTarget, ['conus', 'regional'], this._radarBlocks);
    }

    /** Rebuilt only when a station's category or position (live airport positions) changes. */
    _renderDots(ms, force) {
        const w = this._rec && this._rec.weather;
        if (!w || typeof VectorMapLayers === 'undefined' || !VectorMapLayers.prototype?._catColor) return;
        const cats = FlightReplayLayers.stationCats(w, ms);
        const positions = window.app?.vectorLayers?._aptPositions;
        const dots = [];
        for (const [icao, cat] of cats) {
            const p = positions && typeof positions.get === 'function' ? positions.get(icao) : null;
            if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
            const color = VectorMapLayers.prototype._catColor(cat);
            if (!color) continue;
            dots.push({ icao, cat, lat: p.lat, lon: p.lon, color });
        }
        const key = dots.map((d) => `${d.icao}=${d.cat}@${d.lat},${d.lon}`).join(';');
        if (!this._wxGroup) {
            this._wxGroup = L.layerGroup();
            this._map().addLayer(this._wxGroup);
            this._wxKey = null;
        }
        if (!force && key === this._wxKey) return;
        this._wxGroup.clearLayers();
        for (const d of dots) {
            this._wxGroup.addLayer(L.circleMarker([d.lat, d.lon], {
                radius: 6, color: '#000', weight: 1, fillColor: d.color, fillOpacity: 1.0,
                interactive: false, className: 'fr-wx-dot' }));
        }
        this._wxKey = key;
    }

    _removeWeather() {
        this._clearDotTimer();
        const c = this._radarCanvas, g = this._wxGroup;
        this._radarCanvas = null; this._radarTarget = null; this._wxGroup = null; this._wxKey = null;
        if (c && c.parentNode) c.parentNode.removeChild(c);
        if (g) this._map().removeLayer(g);
    }

    /**
     * For the airport panel (Task 5): the recorded METAR in effect at the replay moment.
     * null unless a replay is on the map; else { atMs, metar, loading, none }: metar null when none was
     * received yet (or none is loaded); loading true until this start's load() has resolved; none true
     * when no recorded weather is loaded (WEATHER NONE: no file, a failed load, or nothing in it).
     */
    metarFor(icao) {
        if (!this._active || !this._cm || typeof this._cm.isDebriefing !== 'function' || !this._cm.isDebriefing()) return null;
        const w = this._rec && this._rec.weather;
        const metar = (w && typeof icao === 'string' && typeof FlightReplayLayers !== 'undefined')
            ? FlightReplayLayers.metarAt(w, icao, this._ms) : null;
        const loading = !!this._layersLoading;
        const st = this._layerStatus && this._layerStatus.weather;
        const none = !loading && st !== 'ok' && st !== 'part';
        return { atMs: this._ms, metar, loading, none };
    }

    // ========== Bar ==========

    _el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    _btn(cls, text, fn) {
        const b = this._el('button', cls, text);
        b.type = 'button';
        wireTap(b, fn);
        return b;
    }

    _buildBar() {
        const bar = this._bar = this._el('div', 'fr-bar');
        const els = this._els = {};
        const times = this._data.times;
        // Keep taps and drags on the bar away from the map underneath.
        for (const ev of ['mousedown', 'touchstart', 'dblclick', 'wheel', 'pointerdown']) {
            bar.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
        }
        try { if (typeof L !== 'undefined' && L.DomEvent?.disableClickPropagation) L.DomEvent.disableClickPropagation(bar); } catch (_) {}
        const row1 = this._el('div', 'fr-row');
        els.play = this._btn('fr-btn fr-play', 'Play', () => (this._playing ? this.pause() : this.play()));
        row1.appendChild(els.play);
        els.speeds = FlightReplay.SPEEDS.map((n) => {
            const b = this._btn('fr-btn fr-speed', `${n}×`, () => this.setSpeed(n));
            b.dataset.speed = String(n);
            row1.appendChild(b);
            return b;
        });
        els.scrub = this._el('input', 'fr-scrub');
        els.scrub.type = 'range';
        els.scrub.min = String(times[0]); els.scrub.max = String(times[times.length - 1]); els.scrub.step = '1';
        this._scrubDragging = false;
        for (const ev of ['pointerdown', 'touchstart']) els.scrub.addEventListener(ev, () => { this._scrubDragging = true; }, { passive: true });
        for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel', 'change', 'blur']) els.scrub.addEventListener(ev, () => { this._scrubDragging = false; }, { passive: true });
        els.scrub.addEventListener('input', () => this.seek(Number(els.scrub.value)));
        row1.appendChild(els.scrub);
        // Follow replay sits with the controls: shown and hidden, it does not reflow the engine line.
        els.follow = this._btn('fr-btn fr-follow', 'Follow replay', () => { this._setFollow(true); this._panToMarker(); });
        els.follow.hidden = true;
        row1.appendChild(els.follow);
        for (const kind of ['traffic', 'weather']) {
            const b = els[kind] = this._btn('fr-btn fr-layer', kind.toUpperCase(), () => this._toggleLayer(kind));
            b.dataset.layer = kind;
            b.disabled = true;
            row1.appendChild(b);
        }
        els.engine = this._btn('fr-btn fr-engine', 'Engine', () => {
            this.pause();
            this.suspend();
            const cb = this._opts?.onEngine, ms = this._ms;
            try { if (cb) cb(ms); } catch (err) {
                this._log(`onEngine failed: ${err?.message || err}`);
                this.resume(null);   // the page did not take over: bring the bar back
            }
        });
        row1.appendChild(els.engine);
        const row2 = this._el('div', 'fr-row fr-values');
        const field = (key, label) => {
            const wrap = this._el('span', 'fr-field');
            wrap.appendChild(this._el('span', 'fr-label', label));
            els[key] = this._el('span', 'fr-val', '—');
            wrap.appendChild(els[key]);
            row2.appendChild(wrap);
        };
        els.zulu = this._el('span', 'fr-zulu', '—');
        row2.appendChild(els.zulu);
        field('alt', 'ft'); field('gs', 'kt'); field('rpm', 'RPM'); field('mp', 'MP'); field('ff', 'FF');
        {
            const wrap = this._el('span', 'fr-field');
            wrap.appendChild(this._el('span', 'fr-label', '%PWR'));
            els.pwr = this._el('span', 'fr-val fr-pwr', '—');
            wrap.appendChild(els.pwr);
            // LOP / ROP / PEAK as the Pi recorded it (FlightReplayData.MIXTURE); empty when not recorded.
            els.mix = this._el('span', 'fr-val fr-mix', '');
            wrap.appendChild(els.mix);
            row2.appendChild(wrap);
        }
        // Same line: the four CHTs then the four EGTs; the cylinder number carries a colour square, the value stays ink.
        els.temps = { CHT: [], EGT: [] };
        for (const group of ['CHT', 'EGT']) {
            const g = this._el('span', 'fr-group');
            g.appendChild(this._el('span', 'fr-label', group));
            for (let k = 1; k <= 4; k++) {
                const cell = this._el('span', 'fr-cyl');
                cell.dataset.group = group;
                cell.appendChild(this._el('span', `fr-cyl-key fr-cyl-key-${k}`, ''));
                cell.appendChild(this._el('span', 'fr-cyl-n', String(k)));
                const v = this._el('span', 'fr-val', '—');
                cell.appendChild(v);
                els.temps[group].push(v);
                g.appendChild(cell);
            }
            row2.appendChild(g);
        }
        els.nogps = this._el('span', 'fr-nogps', '');
        row2.appendChild(els.nogps);
        bar.appendChild(row1); bar.appendChild(row2);
        (this._map().getContainer?.() || document.body).appendChild(bar);
    }

    _setFollow(on) {
        this._follow = on;
        if (this._els) this._els.follow.hidden = on;
    }

    get suspended() { return this._active && this._suspended; }

    /** Hide the bar and pause; layer, marker, recorded layers, hold, listeners and the abort handler stay. */
    suspend() {
        if (!this._active) return;
        this.pause();
        this._suspended = true;
        this._clearDotTimer();
        if (this._bar) this._bar.hidden = true;
    }

    /** Show the bar again at momentMs (null: where it was), paused. False when not active/suspended. */
    resume(momentMs) {
        if (!this._active || !this._suspended) return false;
        this._suspended = false;
        if (this._bar) this._bar.hidden = false;
        this._render(false);
        if (Number.isFinite(momentMs)) this.seek(momentMs);
        else this._followPan();
        return true;
    }

    // ========== Playback ==========

    seek(ms) {
        if (!this._active || !Number.isFinite(ms)) return;
        const t = this._data.times;
        this._ms = Math.min(Math.max(ms, t[0]), t[t.length - 1]);
        this._render(false);
        this._followPan();
    }

    /** After a jump (seek/resume): keep the marker in the middle of the view while following. */
    _followPan() {
        if (this._follow && this._pos && Number.isFinite(this._pos.lat)) this._panIfOutside(this._pos);
    }

    play() {
        if (!this._active || this._playing) return;
        const t = this._data.times;
        if (this._ms >= t[t.length - 1]) this._ms = t[this._track.segments[0][0]];
        this._playing = true;
        this._lastTick = Date.now();
        this._timer = setInterval(() => this._tick(), FlightReplay.TICK_MS);
        this._render(false);
    }

    pause() {
        this._playing = false;
        this._clearTimer();
        if (this._active) this._renderControls();
    }

    _clearTimer() { if (this._timer != null) { clearInterval(this._timer); this._timer = null; } }

    setSpeed(n) {
        if (!FlightReplay.SPEEDS.includes(n)) return;
        this._speed = n;
        try { localStorage.setItem(FlightReplay.SPEED_KEY, String(n)); } catch (_) {}
        if (this._active) this._renderControls();
    }

    _tick() {
        if (!this._active || !this._playing) { this._clearTimer(); return; }
        try {
            const now = Date.now();
            const wall = Math.min(Math.max(now - this._lastTick, 0), 1000);   // a sleep is not a jump
            this._lastTick = now;
            const r = FlightReplayData.advance(this._data, this._ms, wall, this._speed);
            this._ms = r.ms;
            if (r.ended) this.pause();
            this._render(true);
        } catch (err) {
            this._log(`replay tick failed: ${err?.message || err}`);
            this.pause();
        }
    }

    // ========== Render ==========

    _renderControls() {
        const e = this._els;
        if (!e) return;
        e.play.textContent = this._playing ? 'Pause' : 'Play';
        for (const b of e.speeds) b.classList.toggle('fr-on', Number(b.dataset.speed) === this._speed);
    }

    _render(panIfOut) {
        const e = this._els;
        if (!e || !this._active) return;
        const data = this._data;
        const pos = FlightReplayData.positionAt(data, this._track, this._ms);
        const vals = FlightReplayData.barValues(data, pos.idx);
        const num = (v, d = 0) => (v == null ? '—' : v.toFixed(d));
        e.zulu.textContent = FlightPlotsData.formatZulu(this._ms);
        e.alt.textContent = num(vals.altFt); e.gs.textContent = num(vals.gsKt);
        e.rpm.textContent = num(vals.rpm); e.mp.textContent = num(vals.mp, 1); e.ff.textContent = num(vals.ff, 1);
        e.pwr.textContent = vals.pctPwr == null ? '—' : `${Math.round(vals.pctPwr)}%`;
        e.mix.textContent = vals.mixture || '';
        const temps = (group, arr, hot) => arr.forEach((v, i) => {
            const el = e.temps[group][i];
            el.textContent = v == null ? '—' : String(Math.round(v));
            el.classList.toggle('fr-hot', v != null && hot.cyl === i + 1);
        });
        temps('CHT', vals.cht, vals.maxCht);
        temps('EGT', vals.egt, vals.maxEgt);
        e.nogps.textContent = pos.noFix ? 'No GPS position' : '';
        if (!this._scrubDragging) e.scrub.value = String(this._ms);
        this._renderControls();
        if (this._marker && Number.isFinite(pos.lat)) {
            this._marker.setLatLng([pos.lat, pos.lon]);
            const icon = this._icon(pos);
            if (icon !== this._marker.options?.icon) this._marker.setIcon(icon);
            const key = `${pos.idx}|${pos.noFix}`;
            if (key !== this._lastFlownKey) {
                this._flown.setLatLngs(this._flownLatLngs(pos.idx, pos));
                this._lastFlownKey = key;
            }
            this._pos = pos;
            if (panIfOut && this._follow && this._playing) this._panIfOutside(pos);
        }
        try { this._renderLayers(false, pos); } catch (err) { this._log(`replay recorded layers failed: ${err?.message || err}`); }
        try { window.app?.airportPopup?.replayMomentChanged?.(); } catch (err) { this._log(`replay moment hook failed: ${err?.message || err}`); }
    }

    /** Pan (no animation) when the marker leaves the middle 50% of the map view. */
    _panIfOutside(pos) {
        const b = this._map().getBounds();
        const s = b.getSouth(), n = b.getNorth(), w = b.getWest(), ea = b.getEast();
        const dLat = (n - s) / 4, dLon = (ea - w) / 4;
        if (pos.lat < s + dLat || pos.lat > n - dLat || pos.lon < w + dLon || pos.lon > ea - dLon) {
            this._map().panTo([pos.lat, pos.lon], { animate: false });
        }
    }

    _panToMarker() {
        if (this._pos && Number.isFinite(this._pos.lat)) this._map().panTo([this._pos.lat, this._pos.lon], { animate: false });
    }
}
