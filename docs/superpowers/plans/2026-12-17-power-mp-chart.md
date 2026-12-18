# Power by MP / RPM Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A MORE drawer page that gives the manifold pressure to set for a chosen % power at 2200/2400/2600 RPM, from pressure altitude and OAT, using Lycoming curve 13358 — no fuel flow.

**Architecture:** A pure IIFE module `PowerChart` (`web/shared/power-chart.js`) holds the digitized chart and Lycoming's procedure; a cockpit overlay `PowerChartPanel` (`web/cockpit/power-chart-panel.js`) renders inputs and the table. Wired into the MORE drawer like the W&B overlay.

**Tech Stack:** Vanilla JS (no bundler, `<script>` tags), vitest + jsdom, CSS tokens in `web/style.css`.

**Spec:** `docs/superpowers/specs/2026-12-17-power-mp-chart-design.md`

## Global Constraints

- Offline only: no `fetch`, no live data.
- Rated power 180 HP; % power = HP_actual / 180 × 100.
- Chart RPMs shown: 2200, 2400, 2600. Rows: 75, 70, 65, 60, 55, 50 %.
- PA limits 0–20,000 ft; OAT −60…130 °F. MP shown to 0.1 in. Hg.
- Ts = 59 − 3.566 × PA/1000 °F. HP_actual = HP_std × √((460+Ts)/(460+T)).
- Design tokens only; numerics `var(--font-instrument)` 900; labels 800; touch `var(--touch-min, 56px)`; light theme.
- Tests use synthetic data; no flight data in the repo.
- `FLYTAB_VERSION` → `v13.59`; never commit `android/capacitor.settings.gradle`.

## Review Focus

1. Empty / non-numeric / out-of-range PA or OAT → no table numbers, a plain message; never NaN on screen.
2. Power not reachable at that altitude (full throttle) → FULL THROTTLE with max % available, never an MP above full-throttle MP.
3. Power below the chart's lowest MP → "below chart", never an extrapolated MP.
4. Hot day (OAT above standard) → higher MP than on a standard day for the same %; cold → lower.
5. Stored inputs corrupt in `localStorage` → page opens with empty fields, no exception.

---

### Task 1: `PowerChart` module

**Files:** Create `web/shared/power-chart.js`; Test `tests/shared/power-chart.test.js`

**Interfaces — Produces** (global `PowerChart`, also `window.PowerChart`):
- `O360_A1A` — chart object: `{ id, ratedHp, source, altGridU: number[25], rpms: { [rpm]: { sl: {slope, intercept}, ftSl: {mp, hp}, ft: [{mp, u, hp}] } } }` where `u` is chart position (0 at sea level, 1 at 24,000 ft) and `ft` lists full-throttle points by descending MP.
- `chartU(chart, paFt) -> number`
- `stdTempF(paFt) -> number`; `tempFactor(paFt, oatF) -> number`
- `hpStandard(chart, rpm, mp, paFt) -> number | null` (null off chart / above full throttle)
- `fullThrottle(chart, rpm, paFt) -> { mp, hpStd } | null`
- `mpForPower(chart, { pct, rpm, paFt, oatF }) -> { ok: true, mp } | { ok: false, reason: 'full-throttle', maxPct } | { ok: false, reason: 'below-chart' | 'bad-input' | 'off-chart' }`
- `table(chart, { paFt, oatF, rpms, pcts }) -> { ok, reason?, stdTempF, rows: [{ pct, cells: [result per rpm] }] }`
- `checkPa(v)`, `checkOat(v)` -> `{ ok, value?, error? }`

Steps:
- [ ] Write failing tests on a synthetic chart (linear `u`, SL line `hp = 10·mp − 100`, two full-throttle points): sea-level inversion; A point returned at its altitude; midpoint linear in `u`; ISA OAT → factor 1; hot OAT → factor < 1 and higher MP; full-throttle result with `maxPct`; below-chart; bad inputs (NaN, strings, out of range); bisection accuracy ±0.01.
- [ ] Tests on the shipped chart: monotone (MP rises with %, falls with RPM, falls with altitude at ISA); Lycoming's printed example (2000 RPM, 23.7 in., 2,600 ft std) gives ≈ 108–110 HP standard.
- [ ] Implement; run `npx vitest run tests/shared/power-chart.test.js` → PASS. Commit.

### Task 2: `PowerChartPanel` overlay + wiring

**Files:** Create `web/cockpit/power-chart-panel.js`; Modify `web/index.html` (scripts after `airspeed-limits.js` / `vne-panel.js`), `web/app.js` (construct after `WbOverlay`, pass `powerChart` into tab-bar comps), `web/cockpit/tab-bar.js` (In-flight row "Power by MP/RPM", hide on tab change like `wbOverlay`), `web/style.css` (`.pc-*`); Test `tests/cockpit/power-chart-panel.test.js`

**Interfaces — Consumes:** `PowerChart.table`, `checkPa`, `checkOat`, `O360_A1A`. **Produces:** `class PowerChartPanel { constructor(container); show(); hide(); get visible }`; localStorage key `flytab_power_chart_inputs` = `{ pa: string, oat: string }`.

- [ ] Failing jsdom tests: renders 6×3 cells for valid input; empty input → message, no cells; FULL THROTTLE cell text; steppers change PA by 500 and OAT by 5; corrupt localStorage → empty fields, no throw.
- [ ] Implement; tests PASS; commit.

### Task 3: Manual, version, build

- [ ] `docs/user-manual.md`: MORE In-flight row + section "Power by MP / RPM (fuel-flow independent)".
- [ ] `FLYTAB_VERSION = 'v13.59'`; `npm test` all pass; `bash build.sh` passes; `git checkout android/capacitor.settings.gradle`. Commit.

### Task 4: Review and PR

- [ ] Critical review of the branch diff; fix; push; open PR (merge-commit, not squash). Receipt.
