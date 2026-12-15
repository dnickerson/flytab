/**
 * FlyTab — Flight Data, one flight: the overview strip under the title bar (spec "One flight",
 * mockup docs/superpowers/specs/assets/2026-12-13-flight-data/flight.png, a local copy only:
 * git-ignored because it holds real flight data, ruling R17).
 *
 * The whole flight on one ~78 px canvas: ml_phase bands in neutral greys with sentence-case
 * labels, the altitude silhouette, the start and end times, attention marks (⚠ and a short text),
 * event ticks, and the charts' zoomed window as a black frame with the outside veiled. Marks
 * closer than CLUSTER_PX merge into one ⚠ showing the most severe mark's text and "+N" (R13).
 * Input is FlyTab's own pointer handling (no Chart.js): a tap on a ⚠ zooms to its marks plus
 * 5 min either side, a
 * drag that starts inside the frame pans, a tap elsewhere centres the frame there. The strip never
 * sets the range itself: it calls onRange (clamped to the flight) and the page calls setRange back.
 *
 * ml_phase, event and mark text are untrusted file data: they reach the canvas only through
 * fillText and are never parsed as markup.
 */
class FlightPlotsOverview {
    static HEIGHT_PX = 78;
    /** Left and right of the time axis: the end times sit in these margins. */
    static MARGIN_PX = 70;
    static TOP_PX = 22;               // band top; phase labels sit above it
    static BOTTOM_PAD_PX = 10;
    static HIT_PX = 24;               // marker hit slop
    static TAP_SLOP_PX = 10;          // a pointer that moves further is a drag, not a tap
    static FRAME_GRAB_PX = 24;        // a frame narrower than this is grabbed as if it were this wide
    static MARK_PAD_MS = 5 * 60000;   // a marker tap shows its marks plus 5 min either side (R13)
    static CLUSTER_PX = 32;           // markers closer than this merge into one ⚠ (R13)
    static MIN_RUN_MS = 180000;       // phase flicker under 3 min is merged
    static VEIL_ALPHA = 0.72;
    /** Canvas can't read CSS variables: these are the .fp-page custom properties as hex. */
    static COLORS = { bg: '#ffffff', panel: '#f4f6f8', ink: '#15181d', ink2: '#434b57', muted: '#5f6875',
        rule: '#dfe3e8', grid: '#edf0f3', amber: '#f2a600' };
    static LABEL_FONT = '500 13px Roboto';
    static TIME_FONT = '500 12px Roboto';
    static BANG_FONT = '700 11px Roboto';
    /** The 12 phases (phase_spec.json) in sentence case; Run-up and Warm-up for readability. */
    static PHASE_LABELS = Object.freeze({
        startup: 'Startup', warmup: 'Warm-up', taxi_out: 'Taxi out', runup: 'Run-up', takeoff: 'Takeoff',
        climb: 'Climb', cruise: 'Cruise', descent: 'Descent', approach: 'Approach', landing: 'Landing',
        taxi_in: 'Taxi in', shutdown: 'Shutdown',
    });
    /** Band shade: cruise white, the other airborne phases light grey, ground (and unknown) darker. */
    static AIR_PHASES = new Set(['takeoff', 'climb', 'descent', 'approach']);

    /** Sentence-case label of a known phase; any other text is kept as it is (data, not markup). */
    static phaseLabel(phase) {
        return Object.prototype.hasOwnProperty.call(FlightPlotsOverview.PHASE_LABELS, phase)
            ? FlightPlotsOverview.PHASE_LABELS[phase] : phase;
    }

    /**
     * Runs of ml_phase over the flight: [{ startMs, endMs, phase, label }], contiguous (each run ends
     * where the next starts; the first starts at times[0], the last ends at the last time).
     * Blank cells break nothing: a blank row belongs to the run before it (leading blanks to the
     * first run). A run shorter than minMs merges into its longer neighbour (shortest first), and
     * neighbours left with the same phase join. All blank → [].
     */
    static phaseRuns(times, phases, minMs = FlightPlotsOverview.MIN_RUN_MS) {
        const n = Math.min(times ? times.length : 0, phases ? phases.length : 0);
        const runs = [];
        for (let i = 0; i < n; i++) {
            const p = phases[i] == null ? '' : String(phases[i]).trim();
            if (!p) continue;
            const last = runs[runs.length - 1];
            if (last && last.phase === p) continue;
            runs.push({ startMs: times[i], endMs: 0, phase: p });
        }
        if (!runs.length) return [];
        runs[0].startMs = times[0];
        for (let k = 0; k < runs.length; k++) runs[k].endMs = k + 1 < runs.length ? runs[k + 1].startMs : times[n - 1];
        const dur = (r) => r.endMs - r.startMs;
        while (runs.length > 1) {
            let s = -1;
            for (let k = 0; k < runs.length; k++) {
                if (dur(runs[k]) < minMs && (s < 0 || dur(runs[k]) < dur(runs[s]))) s = k;
            }
            if (s < 0) break;
            const prev = runs[s - 1], next = runs[s + 1];
            const into = !prev ? next : !next ? prev : (dur(next) > dur(prev) ? next : prev);
            if (into === prev) prev.endMs = runs[s].endMs;
            else next.startMs = runs[s].startMs;
            runs.splice(s, 1);
            const a = runs[s - 1], b = runs[s];   // the two runs that are now neighbours
            if (a && b && a.phase === b.phase) {
                a.endMs = b.endMs;
                runs.splice(s, 1);
            }
        }
        return runs.map((r) => ({ startMs: r.startMs, endMs: r.endMs, phase: r.phase, label: FlightPlotsOverview.phaseLabel(r.phase) }));
    }

    /**
     * @param {HTMLElement} parentEl
     * @param {{onRange?: (range: {min: number, max: number}) => void}} [opts]
     */
    constructor(parentEl, { onRange } = {}) {
        this._onRange = typeof onRange === 'function' ? onRange : () => {};
        this.el = document.createElement('div');
        this.el.className = 'fp-over';
        this._canvas = document.createElement('canvas');
        this._canvas.className = 'fp-over-canvas';
        this.el.appendChild(this._canvas);
        parentEl.appendChild(this.el);

        this._times = [];
        this._alt = null;
        this._runs = [];
        this._marks = [];
        this._events = [];
        this._bounds = null;
        this._range = null;
        this._textBoxes = [];   // marker text extents from the last draw (tap targets too): { cluster, x0, x1, y0, y1 }
        this._sil = null;       // altitude silhouette cache: { width, cols }
        this._g = null;         // the gesture in progress
        this._destroyed = false;

        this._onDown = (e) => this._down(e);
        this._onMove = (e) => this._move(e);
        this._onUp = (e) => this._up(e, false);
        this._onCancel = (e) => this._up(e, true);
        this._onResize = () => this._draw();
        const c = this._canvas;
        c.addEventListener('pointerdown', this._onDown);
        c.addEventListener('pointermove', this._onMove);
        c.addEventListener('pointerup', this._onUp);
        c.addEventListener('pointercancel', this._onCancel);
        window.addEventListener('resize', this._onResize);
        this._ro = null;
        if (typeof ResizeObserver === 'function') {
            this._ro = new ResizeObserver(this._onResize);
            this._ro.observe(this.el);
        }
    }

    // ========== Public ==========

    /**
     * @param {{times: number[], alt?: Float64Array|null, phases?: string[], marks?: object[], events?: {t: number, text: string}[]}} d
     *   times: epoch ms, rising; alt: altitude_ft per row (NaN or missing → no silhouette);
     *   phases: ml_phase per row; marks: FlightAttention marks ({ startMs, endMs, text });
     *   events: FlightAttention.events.
     */
    setData({ times, alt, phases, marks, events } = {}) {
        if (this._destroyed) return;
        this._times = Array.isArray(times) || ArrayBuffer.isView(times) ? times : [];
        const n = this._times.length;
        this._alt = alt && alt.length === n ? alt : null;
        this._runs = FlightPlotsOverview.phaseRuns(this._times, Array.isArray(phases) ? phases : []);
        this._marks = (Array.isArray(marks) ? marks : [])
            .filter((m) => m && Number.isFinite(m.startMs) && Number.isFinite(m.endMs))
            .slice().sort((a, b) => a.startMs - b.startMs);
        this._events = (Array.isArray(events) ? events : []).filter((e) => e && Number.isFinite(e.t));
        this._bounds = n ? { min: this._times[0], max: this._times[n - 1] } : null;
        if (!this._range && this._bounds) this._range = { ...this._bounds };
        this._sil = null;
        this._draw();
    }

    setRange(range) {
        if (this._destroyed || !range || !Number.isFinite(range.min) || !Number.isFinite(range.max)) return;
        this._range = { min: range.min, max: range.max };
        this._draw();
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        const c = this._canvas;
        c.removeEventListener('pointerdown', this._onDown);
        c.removeEventListener('pointermove', this._onMove);
        c.removeEventListener('pointerup', this._onUp);
        c.removeEventListener('pointercancel', this._onCancel);
        window.removeEventListener('resize', this._onResize);
        if (this._ro) { try { this._ro.disconnect(); } catch { /* already gone */ } }
        this._ro = null;
        this._g = null;
        this.el.remove();
        this._times = [];
        this._alt = null;
        this._runs = [];
        this._marks = [];
        this._events = [];
        this._sil = null;
    }

    // ========== Geometry ==========

    _geom() {
        const O = FlightPlotsOverview;
        const W = this._canvas.clientWidth || 0;
        const H = this._canvas.clientHeight || O.HEIGHT_PX;
        const L = O.MARGIN_PX, R = Math.max(L + 1, W - O.MARGIN_PX);
        return { W, H, L, R, top: O.TOP_PX, bot: H - O.BOTTOM_PAD_PX };
    }

    _x(t, g) {
        const b = this._bounds;
        const span = b ? b.max - b.min : 0;
        return span > 0 ? g.L + (t - b.min) / span * (g.R - g.L) : g.L;
    }

    _t(x, g) {
        const b = this._bounds;
        return b.min + (x - g.L) / (g.R - g.L) * (b.max - b.min);
    }

    // ========== Drawing ==========

    _draw() {
        if (this._destroyed) return;
        const c = this._canvas;
        const g = this._geom();
        if (!(g.W > 0)) return;                       // not laid out (hidden view): drawn on the next resize/setRange
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        const pw = Math.round(g.W * dpr), ph = Math.round(g.H * dpr);
        if (c.width !== pw) c.width = pw;
        if (c.height !== ph) c.height = ph;
        const ctx = c.getContext ? c.getContext('2d') : null;
        if (!ctx) return;
        const C = FlightPlotsOverview.COLORS;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.globalAlpha = 1;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        ctx.fillStyle = C.panel;
        ctx.fillRect(0, 0, g.W, g.H);
        this._textBoxes = [];
        if (!this._bounds) return;

        this._drawPhases(ctx, g);
        this._drawAltitude(ctx, g);
        this._drawEvents(ctx, g);
        this._drawFrame(ctx, g);
        this._drawMarks(ctx, g);

        const n = this._times.length;
        ctx.fillStyle = C.muted;
        ctx.font = FlightPlotsOverview.TIME_FONT;
        ctx.fillText(FlightPlotsData.formatZulu(this._times[0]).slice(0, 5), 12, g.bot - 2);
        ctx.fillText(FlightPlotsData.formatZulu(this._times[n - 1]).slice(0, 5), g.R + 12, g.bot - 2);
    }

    _drawPhases(ctx, g) {
        const O = FlightPlotsOverview, C = O.COLORS;
        ctx.font = O.LABEL_FONT;
        for (const r of this._runs) {
            const xa = this._x(r.startMs, g), xb = this._x(r.endMs, g);
            ctx.fillStyle = r.phase === 'cruise' ? C.bg : O.AIR_PHASES.has(r.phase) ? C.grid : C.rule;
            ctx.fillRect(xa, g.top, xb - xa, g.bot - g.top);
            if (xb - xa > ctx.measureText(r.label).width + 12) {
                ctx.fillStyle = C.ink2;
                ctx.fillText(r.label, xa + 6, g.top - 6);   // canvas text: never parsed as markup
            }
        }
    }

    /**
     * Runs of pixel columns for the silhouette (ruling R20): each run lists the indices of the
     * columns that have a value, in order. Two neighbouring columns with a value join, across any
     * empty columns between them, when the time from the last row of the first to the first row of
     * the second is at most gapMs (FlightPlotsData.GAP_MS, the charts' rule for lines); a longer
     * step starts a new run. Empty columns are only pixels no row landed on, not missing data.
     */
    static silhouetteRuns(cols, tFirst, tLast, gapMs) {
        const runs = [];
        let cur = null, prev = -1;
        for (let k = 0; k < cols.length; k++) {
            if (!Number.isFinite(cols[k])) continue;
            if (!cur || !(tFirst[k] - tLast[prev] <= gapMs)) runs.push(cur = []);
            cur.push(k);
            prev = k;
        }
        return runs;
    }

    /**
     * Highest altitude per pixel column (NaN where none): the silhouette's envelope, with the
     * first and last row time in each column (for silhouetteRuns).
     */
    _silhouette(g) {
        const width = Math.max(1, Math.round(g.R - g.L));
        if (this._sil && this._sil.width === width) return this._sil;
        const cols = new Float64Array(width + 1).fill(NaN);
        const tFirst = new Float64Array(width + 1).fill(NaN), tLast = new Float64Array(width + 1).fill(NaN);
        let lo = Infinity, hi = -Infinity;
        const a = this._alt, t = this._times;
        if (a) {
            for (let i = 0; i < t.length; i++) {
                const v = a[i];
                if (!Number.isFinite(v)) continue;
                const k = Math.min(width, Math.max(0, Math.round(this._x(t[i], g) - g.L)));
                if (!(cols[k] >= v)) cols[k] = v;
                if (!(tFirst[k] <= t[i])) tFirst[k] = t[i];
                if (!(tLast[k] >= t[i])) tLast[k] = t[i];
                if (v < lo) lo = v;
                if (v > hi) hi = v;
            }
        }
        const runs = FlightPlotsOverview.silhouetteRuns(cols, tFirst, tLast, FlightPlotsData.GAP_MS);
        this._sil = { width, cols, runs, lo, hi };
        return this._sil;
    }

    _drawAltitude(ctx, g) {
        if (!this._alt) return;
        const s = this._silhouette(g);
        if (!(s.hi >= s.lo)) return;                  // no finite altitude
        const C = FlightPlotsOverview.COLORS;
        const h = g.bot - g.top - 4;
        const y = (v) => (s.hi - s.lo >= 1 ? g.bot - (v - s.lo) / (s.hi - s.lo) * h : g.bot - 1);
        // one segment per run: empty columns are bridged unless the rows either side are > 5 s apart
        const segs = s.runs.map((run) => run.map((k) => [g.L + k, y(s.cols[k])]));
        ctx.save();
        for (const seg of segs) {
            ctx.beginPath();
            ctx.moveTo(seg[0][0], g.bot);
            for (const [px, py] of seg) ctx.lineTo(px, py);
            ctx.lineTo(seg[seg.length - 1][0], g.bot);
            ctx.closePath();
            ctx.globalAlpha = 0.10;
            ctx.fillStyle = C.ink;
            ctx.fill();
            ctx.beginPath();
            seg.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
            ctx.globalAlpha = 0.45;
            ctx.strokeStyle = C.ink;
            ctx.lineWidth = 1.25;
            ctx.stroke();
        }
        ctx.restore();
    }

    _drawEvents(ctx, g) {
        if (!this._events.length) return;
        ctx.save();
        ctx.strokeStyle = FlightPlotsOverview.COLORS.ink2;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (const e of this._events) {
            const x = this._x(e.t, g);
            ctx.moveTo(x, g.bot - 7);
            ctx.lineTo(x, g.bot);
        }
        ctx.stroke();
        ctx.restore();
    }

    _drawFrame(ctx, g) {
        const r = this._range;
        if (!r) return;
        const C = FlightPlotsOverview.COLORS;
        const xa = Math.max(g.L, this._x(r.min, g)), xb = Math.min(g.R, this._x(r.max, g));
        ctx.save();
        ctx.globalAlpha = FlightPlotsOverview.VEIL_ALPHA;
        ctx.fillStyle = C.panel;
        if (xa > g.L) ctx.fillRect(g.L, g.top, xa - g.L, g.bot - g.top);
        if (xb < g.R) ctx.fillRect(xb, g.top, g.R - xb, g.bot - g.top);
        ctx.restore();
        ctx.strokeStyle = C.ink;
        ctx.lineWidth = 2;
        ctx.strokeRect(xa, g.top - 1, Math.max(1, xb - xa), g.bot - g.top + 2);
    }

    /** Longest prefix of text (with …) that fits in width px; '' when not even a few characters fit. */
    static fitText(ctx, text, width) {
        const s = String(text);
        if (ctx.measureText(s).width <= width) return s;
        let lo = 0, hi = s.length;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (ctx.measureText(s.slice(0, mid) + '…').width <= width) lo = mid; else hi = mid - 1;
        }
        return lo >= 3 ? s.slice(0, lo) + '…' : '';
    }

    /** Severity rank, most severe first: limit danger, limit caution, off normal, pulling away. */
    static severity(m) {
        if (m.kind === 'limit') return m.level === 'danger' ? 0 : 1;
        if (m.kind === 'off') return 2;
        if (m.kind === 'pull') return 3;
        return 4;
    }

    /**
     * Ruling R13: marks (sorted by startMs) whose markers are closer than gapPx merge, chained (a
     * mark joins when it is < gapPx from the cluster's previous mark). Each cluster:
     * { x (of its earliest start), marks, startMs (earliest), endMs (latest), lead (most severe:
     * severity, then larger |peak|, then earlier start), text (lead's text plus " +N") }.
     */
    static clusters(marks, xOf, gapPx = FlightPlotsOverview.CLUSTER_PX) {
        const out = [];
        let prevX = -Infinity;
        for (const m of marks) {
            const x = xOf(m.startMs);
            const cur = out[out.length - 1];
            if (cur && x - prevX < gapPx) cur.marks.push(m);
            else out.push({ x, marks: [m] });
            prevX = x;
        }
        const O = FlightPlotsOverview;
        const mag = (m) => (Number.isFinite(m.peak) ? Math.abs(m.peak) : 0);
        for (const c of out) {
            c.startMs = Math.min(...c.marks.map((m) => m.startMs));
            c.endMs = Math.max(...c.marks.map((m) => m.endMs));
            c.lead = c.marks.slice().sort((a, b) => O.severity(a) - O.severity(b) || mag(b) - mag(a) || a.startMs - b.startMs)[0];
            const text = typeof c.lead.text === 'string' ? c.lead.text : '';
            c.text = text ? text + (c.marks.length > 1 ? ' +' + (c.marks.length - 1) : '') : '';
        }
        return out;
    }

    /** Clusters at the current strip width (so a resize re-merges them). */
    _clusters(g) {
        return FlightPlotsOverview.clusters(this._marks, (t) => this._x(t, g));
    }

    _drawMarks(ctx, g) {
        const O = FlightPlotsOverview, C = O.COLORS;
        const cl = this._clusters(g);
        cl.forEach((c, k) => {
            const mx = c.x;
            ctx.fillStyle = C.amber;
            ctx.beginPath();
            ctx.moveTo(mx, g.top + 3);
            ctx.lineTo(mx + 9, g.top + 18);
            ctx.lineTo(mx - 9, g.top + 18);
            ctx.closePath();
            ctx.fill();
            ctx.fillStyle = C.ink;
            ctx.font = O.BANG_FONT;
            ctx.textAlign = 'center';
            ctx.fillText('!', mx, g.top + 16);
            ctx.textAlign = 'left';
            // the text, cut to end before the next ⚠ (or the strip's edge): never overdrawn
            const tx = mx + 14;
            const limit = (k + 1 < cl.length ? cl[k + 1].x - 12 : g.W - 8) - tx;
            if (limit < 24 || !c.text) return;
            ctx.font = O.LABEL_FONT;
            const text = O.fitText(ctx, c.text, limit);
            if (!text) return;
            ctx.fillText(text, tx, g.top + 16);       // canvas text: never parsed as markup
            this._textBoxes.push({ cluster: c, x0: tx, x1: tx + ctx.measureText(text).width, y0: g.top, y1: g.top + 22 });
        });
    }

    // ========== Gestures ==========

    _local(e) {
        const r = this._canvas.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    /** The cluster under (x, y): within HIT_PX of its ⚠ (nearest wins), else on its drawn text. */
    _clusterAt(x, y) {
        const g = this._geom();
        const cy = g.top + 11;
        let best = null, bestD = FlightPlotsOverview.HIT_PX * FlightPlotsOverview.HIT_PX;
        for (const c of this._clusters(g)) {
            const dx = c.x - x, dy = cy - y;
            const d = dx * dx + dy * dy;
            if (d < bestD) { bestD = d; best = c; }
        }
        if (best) return best;
        const box = this._textBoxes.find((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1);
        return box ? box.cluster : null;
    }

    _inFrame(x) {
        if (!this._range) return false;
        const g = this._geom();
        let xa = this._x(this._range.min, g), xb = this._x(this._range.max, g);
        const grab = FlightPlotsOverview.FRAME_GRAB_PX;
        if (xb - xa < grab) { const mid = (xa + xb) / 2; xa = mid - grab / 2; xb = mid + grab / 2; }
        return x >= xa && x <= xb;
    }

    _emit(range) {
        const r = FlightPlotsData.clamp(range, this._bounds);
        if (this._range && r.min === this._range.min && r.max === this._range.max) return;
        this._onRange(r);
    }

    _down(e) {
        if (this._g || !this._bounds || !this._range || !(this._geom().W > 0)) return;
        const p = this._local(e);
        this._g = { id: e.pointerId, x0: p.x, y0: p.y, moved: false, inFrame: this._inFrame(p.x), r0: { ...this._range } };
        try { this._canvas.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    }

    _move(e) {
        const s = this._g;
        if (!s || e.pointerId !== s.id) return;
        const p = this._local(e);
        if (!s.moved && Math.hypot(p.x - s.x0, p.y - s.y0) > FlightPlotsOverview.TAP_SLOP_PX) s.moved = true;
        if (!s.moved || !s.inFrame) return;
        const g = this._geom();
        const d = (p.x - s.x0) / (g.R - g.L) * (this._bounds.max - this._bounds.min);
        this._emit({ min: s.r0.min + d, max: s.r0.max + d });
    }

    _up(e, cancelled) {
        const s = this._g;
        if (!s || e.pointerId !== s.id) return;
        this._g = null;
        try { this._canvas.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
        if (cancelled || s.moved || !this._bounds) return;
        const p = this._local(e);
        const c = this._clusterAt(p.x, p.y);
        if (c) {   // R13: the whole of its marks stays in view
            this._emit({ min: c.startMs - FlightPlotsOverview.MARK_PAD_MS, max: c.endMs + FlightPlotsOverview.MARK_PAD_MS });
            return;
        }
        const t = this._t(p.x, this._geom());
        const span = this._range.max - this._range.min;
        this._emit({ min: t - span / 2, max: t + span / 2 });
    }
}
