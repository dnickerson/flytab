/**
 * Maintenance log for the Flight Data page: dated notes drawn as vertical lines on the
 * trend chart, so a change in engine performance can be matched to the work done.
 *
 * FlightMaintenanceLog  - pure, validated model backed by localStorage ('flytab_maintenance_log').
 * FlightMaintenanceEditor - small DOM editor. Untrusted text reaches the DOM only through
 *                           textContent / input.value, never innerHTML.
 * Seeded once from aircraft-config.json 'maintenance_log' (only while the key is absent).
 */
class FlightMaintenanceLog {
    static get KEY() { return 'flytab_maintenance_log'; }
    static get MAX() { return 200; }
    static get MAX_TEXT() { return 80; }

    /** @returns {{date:string,text:string}|null} */
    static validate(e) {
        if (!e || typeof e.date !== 'string' || typeof e.text !== 'string') return null;
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(e.date);
        if (!m) return null;
        const y = +m[1], mo = +m[2], d = +m[3];
        const t = new Date(Date.UTC(y, mo - 1, d));
        if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
        const text = e.text.trim();
        if (text.length < 1 || text.length > FlightMaintenanceLog.MAX_TEXT) return null;
        return { date: e.date, text };
    }

    static _clean(list) {
        if (!Array.isArray(list)) return [];
        const out = [];
        for (const e of list) {
            const v = FlightMaintenanceLog.validate(e);
            if (v) out.push(v);
        }
        out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)));
        return out.slice(-FlightMaintenanceLog.MAX);    // over the cap the oldest go, never a new entry
    }

    /** Stored list; seeds from `seed` once, while the key is absent and the seed is a usable array. */
    static load(seed) {
        let raw = null;
        try { raw = localStorage.getItem(FlightMaintenanceLog.KEY); } catch (_) { return []; }
        if (raw == null) {
            if (!Array.isArray(seed)) return [];
            const list = FlightMaintenanceLog._clean(seed);
            FlightMaintenanceLog.save(list);
            return list;
        }
        try { return FlightMaintenanceLog._clean(JSON.parse(raw)); } catch (_) { return []; }
    }

    static save(list) {
        const clean = FlightMaintenanceLog._clean(list);
        try { localStorage.setItem(FlightMaintenanceLog.KEY, JSON.stringify(clean)); } catch (_) { /* full or blocked */ }
        return clean;
    }

    static add(list, e) {
        const v = FlightMaintenanceLog.validate(e);
        return FlightMaintenanceLog._clean(v ? list.concat([v]) : list);
    }

    static update(list, i, e) {
        const v = FlightMaintenanceLog.validate(e);
        if (!v || i < 0 || i >= list.length) return FlightMaintenanceLog._clean(list);
        const next = list.slice();
        next[i] = v;
        return FlightMaintenanceLog._clean(next);
    }

    static remove(list, i) {
        return FlightMaintenanceLog._clean(list.filter((_, j) => j !== i));
    }
}

class FlightMaintenanceEditor {
    /**
     * @param {HTMLElement} parentEl
     * @param {{onChange?:(list:Array)=>void, seed?:Array}} [opts] seed defaults to
     *        CockpitConfig.aircraft('maintenance_log')
     */
    constructor(parentEl, opts = {}) {
        this._parent = parentEl;
        this._onChange = opts.onChange || (() => {});
        this._seed = opts.seed;
        this._el = null;
        this._editIdx = -1;
    }

    _seedValue() {
        if (this._seed !== undefined) return this._seed;
        return (typeof CockpitConfig !== 'undefined' && CockpitConfig.aircraft)
            ? CockpitConfig.aircraft('maintenance_log') : undefined;
    }

    _el_(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text != null) e.textContent = text;
        return e;
    }

    _button(cls, text, handler) {
        const b = this._el_('button', cls, text);
        b.type = 'button';
        wireTap(b, handler);
        return b;
    }

    open() {
        this.close();
        this._list = FlightMaintenanceLog.load(this._seedValue());
        this._editIdx = -1;
        const root = this._el = this._el_('div', 'fp-maint');
        this._rowsEl = this._el_('div', 'fp-maint-rows');
        const form = this._el_('div', 'fp-maint-form');
        this._date = this._el_('input', 'fp-maint-date');
        this._date.type = 'date';
        this._text = this._el_('input', 'fp-maint-text');
        this._text.type = 'text';
        this._text.maxLength = FlightMaintenanceLog.MAX_TEXT;
        this._msg = this._el_('div', 'fp-maint-msg');
        form.append(this._date, this._text,
            this._button('fp-maint-save', 'Save', () => this._save()));
        root.append(this._rowsEl, form, this._msg);
        this._parent.appendChild(root);
        this._renderRows();
    }

    close() {
        if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
        this._el = null;
    }

    _renderRows() {
        this._rowsEl.textContent = '';
        this._list.forEach((e, i) => {
            const row = this._el_('div', 'fp-maint-row');
            row.append(
                this._el_('span', 'fp-maint-row-date', e.date),
                this._el_('span', 'fp-maint-row-text', e.text),
                this._button('fp-maint-edit', 'Edit', () => this._edit(i)),
                this._button('fp-maint-del', 'Delete', () => this._delete(i)));
            this._rowsEl.appendChild(row);
        });
    }

    _edit(i) {
        const e = this._list[i];
        if (!e) return;
        this._editIdx = i;
        this._date.value = e.date;
        this._text.value = e.text;
        this._msg.textContent = '';
    }

    /**
     * Deleting another row while one is being edited keeps editing that entry (found again in the
     * new list); deleting the row being edited clears the form, so Save never adds a stale copy.
     */
    _delete(i) {
        const wasEditing = this._editIdx >= 0;
        const editing = wasEditing && this._editIdx !== i ? this._list[this._editIdx] : null;
        this._list = FlightMaintenanceLog.save(FlightMaintenanceLog.remove(this._list, i));
        this._editIdx = editing
            ? this._list.findIndex((e) => e.date === editing.date && e.text === editing.text) : -1;
        if (wasEditing && this._editIdx < 0) {        // a new entry being typed is left alone
            this._date.value = '';
            this._text.value = '';
        }
        this._msg.textContent = '';
        this._renderRows();
        this._onChange(this._list);
    }

    _save() {
        const entry = FlightMaintenanceLog.validate({ date: this._date.value, text: this._text.value });
        if (!entry) {
            this._msg.textContent = 'Enter a date and up to 80 characters';
            return;
        }
        this._msg.textContent = '';
        const next = this._editIdx >= 0
            ? FlightMaintenanceLog.update(this._list, this._editIdx, entry)
            : FlightMaintenanceLog.add(this._list, entry);
        this._list = FlightMaintenanceLog.save(next);
        this._editIdx = -1;
        this._date.value = '';
        this._text.value = '';
        this._renderRows();
        this._onChange(this._list);
    }
}
