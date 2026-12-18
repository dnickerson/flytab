/**
 * PowerChartPanel — "Power by MP / RPM" page (MORE drawer, In-flight).
 *
 * The manifold pressure to set for 75-50 % power at 2200 / 2400 / 2600 RPM, from pressure
 * altitude and OAT the pilot types in. Lycoming curve 13358 via web/shared/power-chart.js.
 * Does not use fuel flow or any live data, so it works with the fuel-flow sender out and with
 * no network. Design: docs/superpowers/specs/2026-12-17-power-mp-chart-design.md.
 */
class PowerChartPanel {
    static STORAGE_KEY = 'flytab_power_chart_inputs';
    static RPMS = [2200, 2400, 2600];
    static PCTS = [75, 70, 65, 60, 55, 50];
    static STEP = { pa: 500, oat: 5 };

    constructor(container) {
        this._container = container;
        this._el = null;
        this._state = PowerChartPanel._loadState();
        this._buildDOM();
        this._render();
    }

    show() {
        this._el.classList.add('visible');
        this._render();
    }

    hide() {
        this._el.classList.remove('visible');
    }

    toggle() {
        if (this.visible) this.hide(); else this.show();
    }

    get visible() {
        return this._el.classList.contains('visible');
    }

    destroy() {
        if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    }

    // ── Persistence ─────────────────────────────────────────────────────────

    static _loadState() {
        const s = { pa: '', oat: '' };
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(PowerChartPanel.STORAGE_KEY)); } catch (_) { saved = null; }
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
            for (const k of ['pa', 'oat']) {
                if (typeof saved[k] === 'string') s[k] = saved[k].slice(0, 12);
            }
        }
        return s;
    }

    _saveState() {
        try { localStorage.setItem(PowerChartPanel.STORAGE_KEY, JSON.stringify(this._state)); } catch (_) { /* full or blocked: keep working */ }
    }

    // ── DOM ─────────────────────────────────────────────────────────────────

    _buildDOM() {
        const el = document.createElement('div');
        el.className = 'pc-overlay';
        el.innerHTML = `
            <div class="pc-header">
                <span class="pc-title">Power by MP / RPM</span>
                <button class="btn-close pc-close" aria-label="Close">✕</button>
            </div>
            <div class="pc-body">
                <div class="pc-inputs">
                    ${PowerChartPanel._fieldHtml('pa', 'Pressure altitude', 'ft', 'altimeter set to 29.92')}
                    ${PowerChartPanel._fieldHtml('oat', 'OAT', '°F', '')}
                </div>
                <div class="pc-error" data-out="error"></div>
                <div class="pc-std" data-out="std"></div>
                <table class="pc-table" data-out="table">
                    <thead><tr>
                        <th class="pc-th-pwr">POWER</th>
                        ${PowerChartPanel.RPMS.map(r => `<th>${r}<span class="pc-th-unit"> RPM</span></th>`).join('')}
                    </tr></thead>
                    <tbody></tbody>
                </table>
                <div class="pc-unit-note">Cells: manifold pressure to set, in. Hg</div>
                <div class="pc-notes">
                    <div class="pc-note">From Lycoming curve 13358 (O-360-A1A, 180 HP), Operator's Manual 60297-12, Fig. 3-42. Read off the printed chart: about ±1% power.</div>
                    <div class="pc-note">The chart is for <b>best-power mixture</b>. Leaned to best economy or lean of peak, the same MP and RPM give less power.</div>
                    <div class="pc-note" data-out="extrap-note" hidden><b>~</b> the sea-level line is extended below 17 in., past the chart's edge.</div>
                    <div class="pc-note">Does not use fuel flow. Cross-check with your POH.</div>
                </div>
            </div>
        `;
        this._el = el;
        this._container.appendChild(el);

        wireTap(el.querySelector('.pc-close'), () => this.hide());
        for (const field of ['pa', 'oat']) {
            const wrap = el.querySelector(`[data-field="${field}"]`);
            const input = wrap.querySelector('input');
            input.value = this._state[field];
            input.addEventListener('input', () => {
                this._state[field] = input.value.slice(0, 12);
                this._saveState();
                this._render();
            });
            for (const btn of wrap.querySelectorAll('[data-step]')) {
                wireTap(btn, () => this._step(field, Number(btn.dataset.step)));
            }
        }
    }

    static _fieldHtml(field, label, unit, hint) {
        const step = PowerChartPanel.STEP[field];
        return `
            <div class="pc-field" data-field="${field}">
                <label class="pc-field-label">${label} <span class="pc-field-unit">${unit}</span>${
                    hint ? ` <span class="pc-field-hint">${hint}</span>` : ''}</label>
                <div class="pc-field-row">
                    <button class="pc-step" data-step="-${step}" aria-label="${label} minus ${step}">−${step}</button>
                    <input class="pc-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="12">
                    <button class="pc-step" data-step="${step}" aria-label="${label} plus ${step}">+${step}</button>
                </div>
            </div>`;
    }

    /** Stepper: from the typed value, or from a starting point when the field is empty or junk. */
    _step(field, delta) {
        const n = PowerChart.parseNumber(this._state[field]);
        let base;
        if (typeof n === 'number' && Number.isFinite(n)) base = n;
        else if (field === 'pa') base = 0;
        else {
            const pa = PowerChart.checkPa(this._state.pa);
            base = Math.round(PowerChart.stdTempF(pa.ok ? pa.value : 0));
        }
        const [min, max] = field === 'pa'
            ? [PowerChart.PA_MIN_FT, PowerChart.PA_MAX_FT]
            : [PowerChart.OAT_MIN_F, PowerChart.OAT_MAX_F];
        const v = Math.min(max, Math.max(min, base + delta));
        this._state[field] = String(v);
        this._el.querySelector(`[data-field="${field}"] input`).value = this._state[field];
        this._saveState();
        this._render();
    }

    // ── Render ──────────────────────────────────────────────────────────────

    _render() {
        const t = PowerChart.table(PowerChart.O360_A1A, {
            pa: this._state.pa, oat: this._state.oat, rpms: PowerChartPanel.RPMS, pcts: PowerChartPanel.PCTS,
        });
        const errEl = this._el.querySelector('[data-out="error"]');
        const stdEl = this._el.querySelector('[data-out="std"]');
        const table = this._el.querySelector('[data-out="table"]');
        const tbody = table.querySelector('tbody');
        const extrapNote = this._el.querySelector('[data-out="extrap-note"]');

        if (!t.ok) {
            errEl.textContent = t.error;
            stdEl.textContent = '';
            tbody.innerHTML = '';
            table.hidden = true;
            extrapNote.hidden = true;
            return;
        }
        errEl.textContent = '';
        const dev = Math.round(t.isaDevF);
        stdEl.textContent = `Standard temperature ${Math.round(t.stdTempF)}°F · ISA ${dev > 0 ? '+' : dev < 0 ? '−' : '±'}${Math.abs(dev)}°F`;
        table.hidden = false;

        let anyExtrap = false;
        tbody.innerHTML = t.rows.map(row => `
            <tr>
                <td class="pc-pwr">${row.pct}%</td>
                ${row.cells.map(c => {
                    const cell = PowerChartPanel._cell(c);
                    if (cell.extrap) anyExtrap = true;
                    return cell.html;
                }).join('')}
            </tr>`).join('');
        extrapNote.hidden = !anyExtrap;
    }

    static _cell(c) {
        if (c.ok) {
            const mp = (Math.round(c.mp * 10) / 10).toFixed(1);
            return { extrap: c.extrapolated, html: `<td class="pc-mp${c.extrapolated ? ' pc-mp--extrap' : ''}">${c.extrapolated ? '~' : ''}${mp}</td>` };
        }
        if (c.reason === 'full-throttle') {
            return { extrap: false, html: `<td class="pc-off pc-off--ft"><span class="pc-off-main">FULL THR</span><span class="pc-off-sub">max ${Math.floor(c.maxPct)}%</span></td>` };
        }
        const text = c.reason === 'below-chart' ? 'BELOW CHART' : 'OFF CHART';
        return { extrap: false, html: `<td class="pc-off"><span class="pc-off-main">${text}</span></td>` };
    }
}

if (typeof window !== 'undefined') window.PowerChartPanel = PowerChartPanel;
