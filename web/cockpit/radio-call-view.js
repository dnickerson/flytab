/**
 * FlyTab — RADIO panel, CALL tab: the next tower / ground / approach call, to read aloud.
 *
 * Opens on the call FlyTab suggests (position, altitude, flight phase, route). It never
 * swaps the call while it is on screen: a new suggestion shows as a button. Distances and
 * altitude update every REFRESH_MS. Wording: shared/radio-calls.js.
 */
class RadioCallView {
    static REFRESH_MS = 3000;
    static FIX_MAX_AGE_MS = 5000;
    static MODE_KEY = 'flytab_radio_mode';
    static AIRBORNE_KT = 50;

    /**
     * opts: getSituation(), getDestIdent() -> 'KJQF' | null, getPhase() -> string | null,
     *       getConfig() -> RadioCalls.callsign cfg, nasrDb, onFrequency(mhz, label)
     */
    constructor(container, opts = {}) {
        this._o = opts;
        this._id = null;
        this._suggested = null;
        this._v = { loc: '', atis: '', dir: '', rwy: '', twy: '', park: '', intent: 'full stop', target: null };
        this._near = { at: null, list: [] };
        this._dest = { ident: null, apt: null };
        this._state = null;
        this._call = null;
        this._landed = false;
        this._timer = null;
        this._run = 0;
        this._aptKey = '';
        try { this._mode = localStorage.getItem(RadioCallView.MODE_KEY) === 'short' ? 'short' : 'words'; } catch { this._mode = 'words'; }
        this._el = document.createElement('div');
        this._el.className = 'rc';
        container.appendChild(this._el);
        this._skeleton();
    }

    /** Every GPS situation, panel open or not: only remembers that a flight ended here. */
    noteSituation(sit) {
        if (GpsFix.has3DFix(sit) && sit.ground_speed > RadioCallView.AIRBORNE_KT) this._landed = true;
    }

    async show() {
        this._id = null;
        this._stopTimer();
        this._timer = setInterval(() => this.refresh(), RadioCallView.REFRESH_MS);
        await this.refresh();
    }

    hide() { this._stopTimer(); this._run++; }

    _stopTimer() { if (this._timer) clearInterval(this._timer); this._timer = null; }

    _skeleton() {
        const opts = RadioCalls.TYPES.map((t) => `<option value="${t.id}">${t.label}</option>`).join('');
        this._el.innerHTML = `
            <button class="rc-suggest" hidden></button>
            <select class="rc-type rc-input" aria-label="Radio call">${opts}</select>
            <div class="rc-freqs"></div>
            <div class="rc-text"></div>
            <div class="rc-fields"></div>
            <div class="rc-name"></div>
            <button class="rc-mode"></button>
            <div class="rc-notes"></div>`;
        this._q('.rc-type').addEventListener('change', (e) => this._select(e.target.value));
        wireTap(this._q('.rc-suggest'), () => this._select(this._suggested));
        wireTap(this._q('.rc-mode'), () => {
            this._mode = this._mode === 'words' ? 'short' : 'words';
            try { localStorage.setItem(RadioCallView.MODE_KEY, this._mode); } catch { /* not kept: fine */ }
            this._renderText();
        });
    }

    _q(s) { return this._el.querySelector(s); }

    _select(id) {
        if (!RadioCalls.type(id)) return;
        this._id = id;
        this._aptKey = '';
        this._render();
    }

    /** Position only from a current 3D fix; a frozen last position must not be read to ATC. */
    _position() {
        const s = this._o.getSituation?.();
        if (!GpsFix.has3DFix(s) || s._stale || !(Date.now() - s.timestamp <= RadioCallView.FIX_MAX_AGE_MS)) return null;
        return s;
    }

    async refresh() {
        const run = ++this._run;
        const sit = this._position();
        const phase = this._o.getPhase?.() ?? null;
        try {
            await this._loadDest();
            if (sit) await this._loadNear(sit);
        } catch (err) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('error', `Radio call: ${err?.message || err}`);
        }
        if (run !== this._run) return;                     // hidden, or a newer refresh
        const pos = sit ? { lat: sit.lat, lon: sit.lon } : null;
        const near = pos ? this._near.list
            .map((apt) => ({ apt, nm: RadioCalls.distNm(pos.lat, pos.lon, apt.lat, apt.lon) }))
            .sort((a, b) => a.nm - b.nm) : [];
        const altFt = sit ? [sit.alt_msl, sit.alt_baro].find((a) => Number.isFinite(a)) : undefined;
        this._state = RadioCalls.situate({
            pos, near, dest: this._dest.apt, groundSpeed: sit?.ground_speed, course: sit?.true_course, altFt,
            landed: this._landed, phase,
        });
        // The next departure: the engine was restarted, or the phase says taxiing out.
        if (this._state.onGround && ['startup', 'warmup', 'taxi_out', 'runup'].includes(phase)) {
            this._landed = false;
            this._state.landed = false;
        }
        this._suggested = pos ? RadioCalls.suggest(this._state) : null;
        if (!this._id) this._id = this._suggested || 'app_ff';
        this._render();
    }

    async _loadDest() {
        const ident = this._o.getDestIdent?.() || null;
        if (ident === this._dest.ident) return;
        const apt = ident ? await this._o.nasrDb.getAirport(ident) : null;
        this._dest = { ident, apt: apt || null };
    }

    async _loadNear(sit) {
        const at = this._near.at;
        if (at && this._near.list.length && RadioCalls.distNm(at.lat, at.lon, sit.lat, sit.lon) < 5) return;
        const list = await this._o.nasrDb.getAirportsNear(sit.lat, sit.lon, RadioCalls.APP_SEARCH_NM + 5);
        this._near = { at: { lat: sit.lat, lon: sit.lon }, list: list || [] };
    }

    // ---------- render ----------
    _render() {
        if (!this._state) return;
        const cfg = this._o.getConfig();
        this._call = RadioCalls.build(this._id, this._state, this._v, cfg);
        this._q('.rc-type').value = this._id;
        const s = this._q('.rc-suggest');
        s.hidden = !this._suggested || this._suggested === this._id;
        s.textContent = s.hidden ? '' : `SUGGESTED: ${RadioCalls.type(this._suggested).label}`;
        this._renderFreqs();
        this._renderText();
        // Rebuilding a list while it is open would close it under the pilot's finger.
        const key = `${this._id}|${this._call?.apt.icao || ''}|${this._call?.facility.name || ''}|${this._call?.facility.verified}`;
        if (key !== this._aptKey && !this._editing()) { this._aptKey = key; this._renderFields(); this._renderName(); }
        this._renderNotes();
    }

    _editing() {
        const a = document.activeElement;
        return !!a && (this._q('.rc-fields').contains(a) || this._q('.rc-name').contains(a));
    }

    _renderFreqs() {
        const box = this._q('.rc-freqs');
        const c = this._call;
        if (!c) { box.innerHTML = ''; return; }
        const list = c.freq.pick ? [c.freq.pick] : c.freq.all;
        if (!list.length) { box.innerHTML = '<div class="rc-warn">No published frequency — check the chart.</div>'; return; }
        const many = list.length > 1 ? '<div class="rc-warn">More than one frequency — check which applies.</div>' : '';
        const html = many + list.map((f) => {
            const mhz = Number(f.freq).toFixed(3);
            return `<button class="rc-freq" data-mhz="${mhz}"><span class="rc-mhz">${mhz}</span>
                <span class="rc-sector">${RadioCallView._esc(f.sector || c.facility.suffix)}</span></button>`;
        }).join('');
        if (box._html === html) return;                    // same buttons: keep them under the finger
        box._html = html; box.innerHTML = html;
        box.querySelectorAll('.rc-freq').forEach((b) => wireTap(b, () => {
            const f = this._call?.facility;
            this._o.onFrequency?.(b.dataset.mhz, f ? `${f.name} ${f.suffix}` : '');
        }));
    }

    _renderText() {
        const box = this._q('.rc-text');
        const btn = this._q('.rc-mode');
        btn.textContent = this._mode === 'words' ? 'SHOW NUMBERS' : 'SHOW WORDS';
        if (!this._call) {
            box.innerHTML = `<div class="rc-warn">${this._state?.pos
                ? 'No facility for this call within range.' : 'No GPS position — FlyTab cannot tell who you would call.'}</div>`;
            return;
        }
        box.innerHTML = this._call.steps.map((st) => `<div class="rc-step"><div class="rc-lbl">${st.label}</div><div class="rc-say">${
            st.parts.map((p) => `<span${p.missing ? ' class="rc-missing"' : ''}>${RadioCallView._esc(p[this._mode])}</span>`).join(', ')}.</div></div>`).join('');
    }

    _renderFields() {
        const box = this._q('.rc-fields');
        const slots = RadioCalls.type(this._id).slots;
        const L = Object.entries(RadioSpeech.LETTERS).map(([k, w]) => [k, w]);
        const defs = {
            atis: ['ATIS', [['', '—'], ...L]],
            rwy: ['Runway', [['', '—'], ...RadioCalls.runwayEnds(this._call?.apt).map((r) => [r, r])]],
            twy: ['Taxiway', [['', '—'], ...L]],
            dir: ['Departing', [['', '—'], ...RadioCalls.DIRS.map((d) => [d, d])]],
            intent: ['Landing', RadioCalls.INTENTS.map((i) => [i, i])],
            loc: ['Parked at', RadioCalls.LOCATIONS.map((l) => [l, l])],
            park: ['Taxi to', RadioCalls.LOCATIONS.map((l) => [l, l])],
            target: ['Assigned altitude', [['', 'level'], ...Array.from({ length: 34 }, (_, i) => 1000 + i * 500).map((a) => [a, a.toLocaleString('en-US')])]],
        };
        // A runway or ATIS letter from another airport must not carry over.
        const icao = this._call?.apt.icao || '';
        if (icao !== this._slotApt) { this._slotApt = icao; this._v.rwy = ''; this._v.atis = ''; this._v.twy = ''; }
        box.innerHTML = slots.map((k) => `<label class="rc-field"><span class="rc-lbl">${defs[k][0]}</span>
            <select class="rc-input" data-slot="${k}">${defs[k][1].map(([val, t]) =>
                `<option value="${val}"${String(this._v[k] ?? '') === String(val) ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`).join('');
        box.querySelectorAll('select').forEach((s) => s.addEventListener('change', () => {
            this._v[s.dataset.slot] = s.dataset.slot === 'target' ? (s.value ? Number(s.value) : null) : s.value;
            s.blur();
            this._render();
        }));
        // The clear-of-runway and ready calls were rendered before the reset above.
        if (this._call) { this._call = RadioCalls.build(this._id, this._state, this._v, this._o.getConfig()); this._renderText(); }
    }

    _renderName() {
        const box = this._q('.rc-name');
        const f = this._call?.facility;
        if (!f) { box.innerHTML = ''; return; }
        box.innerHTML = `
            <span class="rc-lbl${f.verified ? '' : ' rc-check'}">${f.verified ? 'Name (saved)' : 'Check this name in the Chart Supplement'}</span>
            <div class="rc-name-row"><input class="rc-input" type="text" maxlength="40" aria-label="Facility name" value="${RadioCallView._esc(f.name)}">
            <button class="rc-save">SAVE</button></div>`;
        const inp = box.querySelector('input');
        const save = () => {
            const ok = RadioNames.set(f.key, inp.value);
            inp.blur();
            this._aptKey = '';
            this._render();
            if (!ok) this._q('.rc-name .rc-lbl').textContent = 'Not saved — tablet storage is full';
        };
        wireTap(box.querySelector('.rc-save'), save);
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    }

    _renderNotes() {
        const n = [...(this._call?.notes || [])];
        if (this._state?.onGround && !RadioCalls.isTowered(this._state.here)) n.unshift(`${this._state.here.icao} has no tower. CTAF calls are not included here.`);
        if (this._state?.pos && !this._state.onGround) n.push('Altitude is from GPS: say what your altimeter reads.');
        this._q('.rc-notes').innerHTML = n.map((t) => `<div>${RadioCallView._esc(t)}</div>`).join('');
    }

    static _esc(s) {
        return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
}

if (typeof window !== 'undefined') window.RadioCallView = RadioCallView;
