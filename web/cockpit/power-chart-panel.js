/**
 * PowerChartPanel — "Power by MP / RPM" page (MORE drawer, In-flight).
 *
 * The manifold pressure to set for 75-50 % power at 2200 / 2400 / 2600 RPM. The pilot types
 * what the cockpit shows: altimeter setting (inHg), altitude as indicated (ft) and OAT (°F).
 * Pressure altitude comes from AirspeedLimits.pressureAltitudeFt (the same conversion the Vne
 * card uses); the MP from Lycoming curve 13358 via web/shared/power-chart.js.
 * Does not use fuel flow or any live data, so it works with the fuel-flow sender out and with
 * no network. Design: docs/superpowers/specs/2026-12-17-power-mp-chart-design.md.
 */
class PowerChartPanel {
    static STORAGE_KEY = 'flytab_power_chart_inputs';
    static FIELDS = ['altimeter', 'alt', 'oat'];
    static RPMS = [2200, 2400, 2600];
    static PCTS = [75, 70, 65, 60, 55, 50];
    // Steppers: size, starting value for an empty field, limits.
    static STEP = {
        altimeter: { step: 0.01, decimals: 2 },
        alt: { step: 500, decimals: 0 },
        oat: { step: 5, decimals: 0 },
    };
    static ALT_MIN_FT = -1000;     // indicated; the pressure altitude it gives must be 0-20,000 ft
    static ALT_MAX_FT = 20000;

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
        const s = { altimeter: '', alt: '', oat: '' };
        let saved = null;
        try { saved = JSON.parse(localStorage.getItem(PowerChartPanel.STORAGE_KEY)); } catch (_) { saved = null; }
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
            for (const k of PowerChartPanel.FIELDS) {
                if (typeof saved[k] === 'string') s[k] = saved[k].slice(0, 12);
            }
        }
        return s;
    }

    _saveState() {
        try { localStorage.setItem(PowerChartPanel.STORAGE_KEY, JSON.stringify(this._state)); } catch (_) { /* full or blocked: keep working */ }
    }

    // ── Pressure altitude ───────────────────────────────────────────────────

    /**
     * Pressure altitude from the altimeter setting and the indicated altitude as typed.
     * { ok: true, paFt } or { ok: false, error }. Out-of-range entries are refused, never clamped.
     */
    static pressureAltitude(altimeterText, altText) {
        const set = PowerChart.parseNumber(altimeterText);
        const ind = PowerChart.parseNumber(altText);
        const lo = AirspeedLimits.ALTIMETER_MIN_INHG, hi = AirspeedLimits.ALTIMETER_MAX_INHG;
        if (set === null) return { ok: false, error: 'Enter the altimeter setting' };
        if (Number.isNaN(set)) return { ok: false, error: 'Altimeter is not a number' };
        if (set < lo || set > hi) return { ok: false, error: `Altimeter must be ${lo} to ${hi}` };
        if (ind === null) return { ok: false, error: 'Enter the altitude' };
        if (Number.isNaN(ind)) return { ok: false, error: 'Altitude is not a number' };
        if (ind < PowerChartPanel.ALT_MIN_FT || ind > PowerChartPanel.ALT_MAX_FT) {
            return { ok: false, error: `Altitude must be ${PowerChartPanel.ALT_MIN_FT} to ${PowerChartPanel.ALT_MAX_FT}` };
        }
        const pa = AirspeedLimits.pressureAltitudeFt(ind, set);
        if (!Number.isFinite(pa)) return { ok: false, error: 'Altitude is out of range' };
        const shown = PowerChartPanel._fmtFt(pa);
        if (pa < PowerChart.PA_MIN_FT) {
            return { ok: false, error: `Pressure altitude ${shown} ft is below sea level: the chart starts at sea level` };
        }
        if (pa > PowerChart.PA_MAX_FT) {
            return { ok: false, error: `Pressure altitude ${shown} ft is above ${PowerChart.PA_MAX_FT.toLocaleString('en-US')} ft` };
        }
        return { ok: true, paFt: pa };
    }

    static _fmtFt(ft) {
        const r = Math.round(ft / 10) * 10;
        const s = Math.abs(r).toLocaleString('en-US');
        return r < 0 ? `−${s}` : s;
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
                    ${PowerChartPanel._fieldHtml('altimeter', 'Altimeter', 'inHg', '')}
                    ${PowerChartPanel._fieldHtml('alt', 'Altitude', 'ft', 'as indicated')}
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
                <div class="pc-unit-note" data-out="unit-note">Cells: manifold pressure to set, in. Hg</div>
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
        for (const field of PowerChartPanel.FIELDS) {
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
        const { step } = PowerChartPanel.STEP[field];
        const text = String(step).replace(/^0\./, '.');
        return `
            <div class="pc-field" data-field="${field}">
                <label class="pc-field-label">${label} <span class="pc-field-unit">${unit}</span>${
                    hint ? ` <span class="pc-field-hint">${hint}</span>` : ''}</label>
                <div class="pc-field-row">
                    <button class="pc-step" data-step="-${step}" aria-label="${label} minus ${step}">−${text}</button>
                    <input class="pc-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="12">
                    <button class="pc-step" data-step="${step}" aria-label="${label} plus ${step}">+${text}</button>
                </div>
            </div>`;
    }

    /** Stepper: from the typed value, or from a starting point when the field is empty or junk. */
    _step(field, delta) {
        const { decimals } = PowerChartPanel.STEP[field];
        const n = PowerChart.parseNumber(this._state[field]);
        let base, min, max;
        if (field === 'altimeter') {
            base = AirspeedLimits.STD_ALTIMETER_INHG;
            [min, max] = [AirspeedLimits.ALTIMETER_MIN_INHG, AirspeedLimits.ALTIMETER_MAX_INHG];
        } else if (field === 'alt') {
            base = 0;
            [min, max] = [PowerChartPanel.ALT_MIN_FT, PowerChartPanel.ALT_MAX_FT];
        } else {
            const pa = PowerChartPanel.pressureAltitude(this._state.altimeter, this._state.alt);
            base = Math.round(PowerChart.stdTempF(pa.ok ? pa.paFt : 0));
            [min, max] = [PowerChart.OAT_MIN_F, PowerChart.OAT_MAX_F];
        }
        if (typeof n === 'number' && Number.isFinite(n)) base = n;
        const v = Math.min(max, Math.max(min, base + delta));
        this._state[field] = v.toFixed(decimals);
        this._el.querySelector(`[data-field="${field}"] input`).value = this._state[field];
        this._saveState();
        this._render();
    }

    // ── Render ──────────────────────────────────────────────────────────────

    _render() {
        const errEl = this._el.querySelector('[data-out="error"]');
        const stdEl = this._el.querySelector('[data-out="std"]');
        const table = this._el.querySelector('[data-out="table"]');
        const tbody = table.querySelector('tbody');
        const extrapNote = this._el.querySelector('[data-out="extrap-note"]');
        const unitNote = this._el.querySelector('[data-out="unit-note"]');
        const fail = (msg) => {
            unitNote.hidden = true;
            errEl.textContent = msg;
            stdEl.textContent = '';
            tbody.innerHTML = '';
            table.hidden = true;
            extrapNote.hidden = true;
        };

        const pa = PowerChartPanel.pressureAltitude(this._state.altimeter, this._state.alt);
        if (!pa.ok) return fail(pa.error);
        const t = PowerChart.table(PowerChart.O360_A1A, {
            pa: pa.paFt, oat: this._state.oat, rpms: PowerChartPanel.RPMS, pcts: PowerChartPanel.PCTS,
        });
        if (!t.ok) return fail(t.error);

        errEl.textContent = '';
        const dev = Math.round(t.isaDevF);
        stdEl.textContent = `Pressure altitude ${PowerChartPanel._fmtFt(t.paFt)} ft · standard temperature ${Math.round(t.stdTempF)}°F · ISA ${dev > 0 ? '+' : dev < 0 ? '−' : '±'}${Math.abs(dev)}°F`;
        table.hidden = false;
        unitNote.hidden = false;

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
