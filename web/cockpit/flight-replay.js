/**
 * Flight debrief replay: draws a recorded flight on the live map (one replay layer group), with a
 * REPLAY marker and a playback bar. Offline and read-only: it only uses the CockpitMap debrief API
 * (beginDebrief / endDebrief) and the data it is given; it never touches StratuxClient, GpsSource,
 * EngineClient, the recorder or any live layer. Needs FlightReplayData and FlightPlotsData,
 * wireTap (shared/tap-utils.js) and Leaflet (L).
 *
 * start() while already running: stops the running replay first (endDebrief), then starts again,
 * so beginDebrief is never called twice with a second callback.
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
    start({ data, momentMs, onEngine, onAbort } = {}) {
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
            row2.appendChild(wrap);
        }
        // Row 3: the four CHTs then the four EGTs; the cylinder number carries a colour square, the value stays ink.
        const row3 = this._el('div', 'fr-row fr-temps');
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
            row3.appendChild(g);
        }
        els.nogps = this._el('span', 'fr-nogps', '');
        row2.appendChild(els.nogps);
        els.follow = this._btn('fr-btn fr-follow', 'Follow replay', () => { this._setFollow(true); this._panToMarker(); });
        els.follow.hidden = true;
        row2.appendChild(els.follow);
        bar.appendChild(row1); bar.appendChild(row2); bar.appendChild(row3);
        (this._map().getContainer?.() || document.body).appendChild(bar);
    }

    _setFollow(on) {
        this._follow = on;
        if (this._els) this._els.follow.hidden = on;
    }

    get suspended() { return this._active && this._suspended; }

    /** Hide the bar and pause; layer, marker, hold, listeners and the abort handler stay. */
    suspend() {
        if (!this._active) return;
        this.pause();
        this._suspended = true;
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
