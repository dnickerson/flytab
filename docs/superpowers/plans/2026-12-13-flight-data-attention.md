# Flight Data: show what needs attention — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Teach the Flight Data page this engine's normal CHT/EGT (learned on the tablet from every recording), and redraw the page as the ground-analysis tool Dana approved: a trend-across-flights panel with maintenance lines, a sortable flight table, an overview strip with attention marks, and lanes that can show each cylinder as its difference from normal.

**Architecture:** Pure, DOM-free modules do the maths: `FlightNormal` (features, filters, normal-equation sums, fit), `FlightAttention` (mark rules) and `FlightMaintenanceLog` (validated log). `FlightNormalStore` and `FlightNormalCache` keep a per-recording summary in a new IndexedDB database and refit in milliseconds. The page splits into `FlightPlotsList` (list screen + trend panel), `FlightPlotsOverview` (the strip) and `FlightPlots` (title bar + lanes). A Python tool checks the JS fit against numpy on real excerpts, and a node tool runs the fit and marks over every recording for Dana's acceptance.

**Tech Stack:** vanilla JS classic scripts (no bundler), Chart.js 4.4.1 (`web/lib/chart.min.js`), IndexedDB, vitest + jsdom + fake-indexeddb, Python 3 + numpy 1.26 (parity tool only).

**Spec:** `docs/superpowers/specs/2026-12-13-flight-data-attention-design.md` (approved by Dana 2026-12-13). Read it before every task; this plan argues from it and does not repeat its reasons.

## Global Constraints

- Work in worktree `/home/dananickerson/flytab/.worktrees/flight-plots`, branch `feat/flight-data-plots` (PR #221). **No push, no merge, no PR edits** until Dana says so.
- Never stage `android/capacitor.settings.gradle` or `node_modules` (worktree build artifacts).
- Every task that changes `web/`: bump `FLYTAB_VERSION` in `web/app.js` by one minor (v13.37, v13.38, …), run `npx vitest run` (all green), then `bash build.sh`. Record the APK sha256 in the task's receipt.
- User-visible change → `docs/user-manual.md` **and** `web/user-manual.md` (kept identical, check with `cmp`) in the same commit, section `### Flight Data`.
- Untrusted text (file names, CSV header names, CSV text cells, maintenance-log text) reaches the DOM only through `textContent`. No `innerHTML` anywhere in the new code.
- New localStorage keys: `flytab_maintenance_log`, `flytab_plot_list_sort`, `flytab_plot_smoothing`; existing `flytab_plot_layout` keeps its name. Never a `flypi_` key. New IndexedDB database `flytab-flight-normal`, store `recordings`; never touch `flypi-flights`.
- Nothing runs until Flight Data is opened; all background work stops when it is hidden (`hide()` bumps a token that every loop checks between files).
- Visual system (spec, "The look"): white `#ffffff`; panels `#f4f6f8`; ink `#15181d`, secondary `#434b57`, muted `#5f6875`; rules `#dfe3e8`, grid `#edf0f3`; lines 1.75 px solid, no dashes anywhere; cylinders 1–4 `#1b64be` `#d4570f` `#008a6e` `#e05a9e`; other readings `#15181d` (left axis) and `#7c8796` (right axis); amber `#f2a600` only for attention, always with ⚠ and text, shading at 13 % opacity; Roboto; title 24/700, chart names 14/700, legend 14 (value 600), ticks 12/500; sentence case; tabular figures; title-bar buttons 48 px, segmented controls 30–48 px; y labels 58 px wide on both sides.
- CSS colours are declared once as custom properties on `.fp-page` (`--fp-ink`, `--fp-ink-2`, `--fp-muted`, `--fp-rule`, `--fp-grid`, `--fp-panel`, `--fp-amber`, `--fp-cyl-1`…`--fp-cyl-4`); every other Flight Data rule uses `var(--fp-…)` or an app token. A CSS comment on that block says the page departs from the cockpit type and touch rules on purpose (ground tool, Dana 2026-12-10).
- Keep Dana's 12-13 rules: solid lines, fixed vertical scales (`FlightPlotsData.extent` → `suggestedMin/Max`; zoom and pan change only time).
- The mockups are the visual reference: `~/flytab-mockups/flight-data-2026-12-13/flight.png`, `list.png` and their HTML sources (copied into the repo in Task 1).

## Review Focus

1. **The file being recorded right now is in the listing.** Expected: it is never summarised or cached (its size changes every second); it is still hidden from the list. Test in Task 6.
2. **Flight Data closed in the middle of the first build, then reopened.** Expected: every finished file is stored whole, no half record exists, and the next open reads only the files not yet stored. Test in Task 6.
3. **An old recording lacking an input column** (no `Carb Temp`, no `altitude_ft`, all blank GPS like KT73). Expected: `summarize` returns `sums.n === 0` without throwing; the flight still opens, and *vs normal* shows "no normal here". Tests in Tasks 3 and 10.
4. **Hostile text in a file name, a header name, an `event` or `ml_phase` cell, or a maintenance entry** (`<img src=x onerror=alert(1)>`). Expected: shown as literal text everywhere: table, trend labels, overview strip, legend keys, editor. Tests in Tasks 7, 8, 9 and 10.
5. **A fit that can't be solved** (a constant input such as Carb Temp stuck at one value, or all flights at one RPM). Expected: `FlightNormal.fit` returns `null` instead of NaN coefficients, and the page says "Couldn't learn normal from these flights" and keeps working in Actual mode. Test in Task 3.

---

### Task 1: Commit the work in progress

Dana's approval of this plan is the go-ahead for local commits at the end of each task. Never push.

**Files:**
- Commit (already modified): `web/cockpit/flight-plots.js`, `web/cockpit/flight-plots-data.js`, `web/style.css`, `web/app.js`, `android/app/build.gradle`, `docs/user-manual.md`, `web/user-manual.md`, `tests/cockpit/flight-plots-fixes.test.js`, `tests/cockpit/flight-plots-page.test.js`
- Commit (new): `docs/superpowers/specs/2026-12-13-flight-data-attention-design.md`, this plan
- Create (local only, git-ignored since ruling R17): `docs/superpowers/specs/assets/2026-12-13-flight-data/` holding copies of `flight.png`, `list.png`, `flight.html`, `list.html`, `korl.json`, `trend.json` from `~/flytab-mockups/flight-data-2026-12-13/`

- [ ] **Step 1:** `npx vitest run`. Expected: 218 files, 4043 tests passed.
- [ ] **Step 2:** `cmp docs/user-manual.md web/user-manual.md`. Expected: no output.
- [ ] **Step 3:** Copy the mockup files. In the spec's "The look" paragraph, point to the repo copies as well (one line).
- [ ] **Step 4:** Commit the v13.35/36 work, then the spec, plan and assets as two commits:

```bash
git add web/cockpit/flight-plots.js web/cockpit/flight-plots-data.js web/style.css web/app.js android/app/build.gradle docs/user-manual.md web/user-manual.md tests/cockpit/flight-plots-fixes.test.js tests/cockpit/flight-plots-page.test.js
git commit -m "fix(flight-plots): solid lines; vertical scales fixed to the whole flight (v13.36)"
git add docs/superpowers/specs/2026-12-13-flight-data-attention-design.md docs/superpowers/specs/assets/2026-12-13-flight-data docs/superpowers/plans/2026-12-13-flight-data-attention.md
git commit -m "docs(flight-plots): attention design, mockups and build plan"
git status --short   # only capacitor.settings.gradle, node_modules and the pre-existing untracked dirs remain
```

---

### Task 2: Features: filters, trailing averages and qualifying rows

**Files:**
- Modify: `web/cockpit/flight-plots-data.js` (add `trailingMean`; `parseCsv` also returns text columns)
- Create: `web/cockpit/flight-normal.js` (class `FlightNormal`, pure, no DOM)
- Modify: `web/index.html` (script tag after `flight-plots-data.js`)
- Test: `tests/cockpit/flight-normal.test.js`, `tests/cockpit/flight-plots-data.test.js`

**Interfaces:**
- Consumes: `FlightPlotsData.parseCsv(text)`.
- Produces:
  - `FlightPlotsData.parseCsv(text)` → `{ times, columns, plottable, dropped, text }`. `text` is `{ ml_phase: string[], event: string[] }`, aligned with `times`; '' where the column is missing or blank.
  - `FlightPlotsData.trailingMean(times: number[], col: Float64Array, windowMs: number, minCount: number) → Float64Array`: mean of the finite values with `t` in `(times[i] − windowMs, times[i]]`, or NaN when fewer than `minCount`.
  - `FlightNormal.INPUTS = ['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts']`
  - `FlightNormal.OUTPUTS = ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4']`
  - `FlightNormal.N_TERMS = 16`, `FlightNormal.N_OUT = 8`, `FlightNormal.FEATURE_VERSION = 1`
  - `FlightNormal.filterRadioMp(times, mp, rpm, ff) → Float64Array` (new array; the input is not changed)
  - `FlightNormal.gpsGlitchMask(times, alt) → Uint8Array(n)` (1 = GPS glitch row; ruling R8); `FlightPlotsData.rowStepMs(times)`, `FlightPlotsData.halfWindowCount(stepMs, windowMs)` (ruling R7)
  - `FlightNormal.rows(data) → { n, t, X: Float64Array(n*16), Y: Float64Array(n*8), q: Uint8Array(n), cruise: Uint8Array(n), maxSpeed: number, oilT: Float64Array(n), oilP: Float64Array(n) }`. `X` and `Y` are row-major. `q[i]` = 1 when the row qualifies. `cruise[i]` = 1 only when `q[i]` = 1.

**Pinned definitions** (each is the spec's rule plus the choices it leaves open, marked *call*):
- **Feature order, centring and scaling** (*call*, revised 2026-12-13 in Task 3: a fixed offset and scale change only the conditioning, never a prediction; raw squares of RPM and altitude gave cond(C) ≈ 3e8). Each input is centred on a fixed cruise reference and scaled: m = MP − 24, r = (RPM − 2400)/100, f = FF − 8, a = (ALT − 6000)/1000, c = (CARB − 50)/10, s = (SPD − 140)/10. Terms: 0 = 1; 1–6 = m60, r60, f60, a60, c60, s60; 7–9 = m300, f300, s300; 10–15 = squares of terms 1–6. "60" means `trailingMean(…, 60000, half(60000))` and "300" means `trailingMean(…, 300000, half(300000))` of the raw input, centred and scaled after averaging. MP is the radio-filtered MP; altitude is the glitch-filtered altitude. Outputs stay raw °F.
- **Half a window** (*ruling R7*, 2026-12-13, Task 4 found recordings before late November are 0.5 Hz, so a fixed count of 30 per 60 s threw away about two-thirds of their airborne rows): `FlightPlotsData.rowStepMs(times)` = the median step between consecutive rows, clamped to [1000, 4000] ms; `FlightPlotsData.halfWindowCount(stepMs, windowMs)` = `Math.ceil(windowMs / 2 / stepMs)`. `half(w)` below means `halfWindowCount(rowStepMs(times), w)` for the file. Every count threshold on a time window uses it: the 60/300 s features, `windowMeans` (its `minCount` default becomes `half(windowMs)`), the oil 60 s means, and later the 30 s smoothing. At 1 Hz this gives the old 30/150.
- **Missing readings** (*ruling R9*): `MP` = 0 and `Fuel Flow` = 0 are treated as missing (NaN) before any filter or average; the recorder writes 0 for a missing value, and neither can be 0 with the engine running (seen: Fuel Flow 0 in flight on 2026-12-12).
- **Radio filter:** let p = i−1, the pre-rise row. When `mp[i] − mp[p] ≥ 1.5`, look for the first j > i with `mp[j] ≤ mp[p] + 0.5` (*call*: "returns" means back within 0.5 inHg) and `times[j] − times[p] ≤ 8000`. If every k in [i, j) has `|rpm[k] − rpm[p]| ≤ 20` and `|ff[k] − ff[p]| ≤ 0.5`, set `mp[k] = mp[p]` for k in [i, j). Otherwise leave MP as it is.
- **GPS glitch** (*ruling R8*, replaces the 4 s altitude rule: the real KORL glitch is at 14:10:31Z, lasts 8 s, and reads speed ≈ 0 too): `FlightNormal.gpsGlitchMask(times, alt) → Uint8Array(n)`. Scan left to right keeping `ref` = the last altitude not masked. Row i starts a glitch when `|alt[i] − ref| > 2000`; it is a glitch only if some j > i with `times[j] − times[i] ≤ 15000` has `|alt[j] − ref| ≤ 2000` (no RV-9A changes 2,000 ft and back in 15 s). Rows [i, j) are masked and the scan resumes at j; a second jump starting inside [i, j) is part of the same glitch. In masked rows both `altitude_ft` and `speed_kts` are NaN before averaging; the raw plots are not changed. `filterAltGlitch` is removed.
- **Qualifying row:** raw `speed_kts > 70` and raw `RPM > 1800`; all 16 features finite; all 8 outputs finite and none equal to 0.
- **Cruise row:** qualifying, raw `speed_kts > 100`, raw `RPM` between 2200 and 2500 inclusive, and max − min of the filtered altitude over `(t − 120 s, t]` < 300 ft.
- A missing input column gives an all-NaN column, so no row qualifies. Never throw.

- [ ] **Step 1: Write failing tests** in `tests/cockpit/flight-normal.test.js`. Build synthetic 1 Hz `data` objects with a helper, and load the classes with the `new Function` pattern from `flight-plots-fixes.test.js`.
  - `trailingMean`:
    - window (t−60 s, t] includes t and excludes t−60 s
    - 29 finite values in the window give NaN; 30 give the mean
    - NaN cells are skipped
    - a 10-minute gap leaves the first 29 rows after it NaN
  - `filterRadioMp`:
    - a +3 inHg spike lasting 5 s, with RPM and FF flat, comes back as the pre-rise MP
    - a +3 throttle step that stays up 60 s is kept
    - a 5 s +3 spike with RPM +100 is kept
    - a spike lasting 9 s is kept
    - the input array is unchanged
  - `gpsGlitchMask`: 8000 → 0 → 8000 over 1 s masks the 0; an 8-second 8000 → 0 → 8000 with speed 0 masks all 8 rows and rows() sees altitude and speed as NaN there; a 2000 ft jump that returns after 16 s is kept; an 8000 → 5500 step that stays down is kept. `rowStepMs`: 0.5 Hz rows → 2000, 1 Hz → 1000, clamped to [1000, 4000]. `halfWindowCount(2000, 60000)` = 15. Zero `MP` and zero `Fuel Flow` become NaN before the filters.
  - `rows`:
    - qualifying needs speed 70.1 and RPM 1801: (70, 2400) → 0, (71, 1800) → 0, (71, 1801) → 1 after a 300 s warm-up
    - `CHT 3 = 0` → `q = 0`
    - cruise needs alt range < 300 over 120 s: climbing 400 ft over 120 s → `cruise = 0`
    - `X[i*16 + 2] === (RPM60 − 2400)/100` and `X[i*16 + 10] === (MP60 − 24)²`
    - no `Carb Temp` column → all `q = 0`, no throw (Review Focus 3)
  - In `flight-plots-data.test.js`: `parseCsv(...).text.event` holds the `event` cells by row, with '' for blanks; a file without `ml_phase` gives all ''.
- [ ] **Step 2:** `npx vitest run tests/cockpit/flight-normal.test.js tests/cockpit/flight-plots-data.test.js`. Expected: FAIL, `FlightNormal` is not defined.
- [ ] **Step 3:** Implement. `trailingMean` keeps a running sum and count with a two-pointer window: O(n), no per-row rescans (a 10,700-row file must stay fast). Add `<script src="./cockpit/flight-normal.js"></script>` right after `flight-plots-data.js` in `web/index.html`.
- [ ] **Step 4:** Run the same tests. Expected: PASS. Then run `npx vitest run` (all green).
- [ ] **Step 5:** Bump the version, build, and commit: `feat(flight-normal): features, radio-MP and altitude-glitch filters, qualifying rows (v13.37)`.

---

### Task 3: Sums, fit, window means and the mean-difference identity

**Files:**
- Modify: `web/cockpit/flight-normal.js`
- Test: `tests/cockpit/flight-normal-fit.test.js`

**Interfaces:**
- Consumes: `FlightNormal.rows`, `FlightPlotsData.trailingMean`.
- Produces:
  - `Sums = { n, xtx: Float64Array(256), xty: Float64Array(128), sx: Float64Array(16), sy: Float64Array(8), syy: Float64Array(8) }`. Row-major; `xty[term*8 + out]`.
  - `FlightNormal.emptySums() → Sums`; `FlightNormal.addSums(a: Sums, b: Sums) → Sums` (new object).
  - `FlightNormal.sumsOf(rows, mask: Uint8Array) → Sums`
  - `FlightNormal.fit(sumsList: Sums[]) → Model | null`. `Model = { B: Float64Array(128), sd: Float64Array(8), n, id: string }`, where `sd` is the per-row residual SD. Returns null when n < 160 or the system is singular.
  - `FlightNormal.predict(model, x: ArrayLike<number> /*16*/, out: number) → number`
  - `FlightNormal.windowMeans(rows, windowMs = 60000, minCount = half(windowMs)) → { xbar: Float64Array(n*16), ybar: Float64Array(n*8) }`. Means over the *qualifying* rows in `(t − windowMs, t]`. NaN unless row i qualifies and the window holds ≥ minCount qualifying rows.
  - `FlightNormal.residual60(model, wm, i, out) → number`: `ybar − xbar·B`, NaN when either is NaN.
  - `FlightNormal.meanDiff(model, sums) → Float64Array(8)`: `sy/n − (sx/n)·B`; all NaN when `n === 0`.
  - `FlightNormal.summarize(data) → { firstMs, lastMs, maxSpeed, airborne: boolean, sums: Sums, cruise: Sums, series }`. `airborne` = maxSpeed ≥ 60. A ground-only file gets empty sums.
  - `series = { t: Float64Array(m), xbar: Float32Array(m*16), ybar: Float32Array(m*8), oilT: Float32Array(m), oilP: Float32Array(m) }`.
    - Rows are the qualifying rows with finite window means, kept when `t ≥ lastKept + 10000`.
    - `oilT` and `oilP` are `trailingMean(…, 60000, half(60000))` of `Oil Temp` and `Oil Pressure` at those rows.
  - `FlightNormal.spread60(model, seriesList) → Float64Array(8)`: SD of `ybar − xbar·B` over every series row of every recording.
- **Solve** (*call*): centred normal equations on terms 1–15. C = XᵀX/n − x̄x̄ᵀ and c = XᵀY/n − x̄ȳ; Cholesky on the 15×15 C; intercept = ȳ − x̄·β. The system is singular when a pivot ≤ 1e-10 × that diagonal entry of C, or when a term's centred variance is ≤ 1e-12 × its mean square (a constant input; ruling R6).
- **Residual SD:** `rss = syy − 2·Σ B·xty + Bᵀ·xtx·B` per output, `sd = sqrt(rss / (n − 16))`.
- **Model id:** FNV-1a 32-bit hex over the sorted `name|size|modified` strings of the records fitted. Task 6 passes the id in: `fit(sumsList, idSource = '')`.

- [ ] **Step 1: Write failing tests:**
  - **exact recovery:**
    - make 2,000 synthetic rows with all 16 features varying, Y = known B·x, no noise
    - `fit([sumsOf(rows, q)])` gives B within 1e-8 relative, every prediction within 1e-7 °F, and sd < 1e-3 (the noiseless sd floors near 1e-4 from cancellation in syy/n − ȳ² at CHT/EGT magnitudes; harmless at real spreads of 8–30 °F)
  - **additivity:** `fit([sA, sB])` deep-equals `fit([addSums(sA, sB)])`; summing per-file sums equals `sumsOf` over the joined rows (1e-9).
  - **mean-difference identity:** with noisy Y, `meanDiff(model, s)[k]` equals the mean of the row residuals `Y − x·B` over the same rows within 1e-9.
  - **singular (Review Focus 5):** Carb Temp constant at 50 in every row → `fit` returns null and does not throw; 100 rows (n < 160) → null.
  - **windowMeans:**
    - a non-qualifying row is NaN
    - 29 qualifying rows in the window give NaN; 30 give a value
    - `residual60` on a noiseless fit is 0 within 1e-9
  - **summarize:**
    - series spacing ≥ 10 s
    - a ground-only file (max speed 40) has `airborne = false`, `sums.n = 0` and an empty series
    - a file without `altitude_ft` gives `sums.n = 0` and does not throw (Review Focus 3)
  - **spread60:** equals the SD computed by hand over the series rows.
- [ ] **Step 2:** `npx vitest run tests/cockpit/flight-normal-fit.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement the functions above in `flight-normal.js`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Then `npx vitest run` (all green).
- [ ] **Step 5:** Bump the version, build, and commit: `feat(flight-normal): normal-equation sums, Cholesky fit, 60 s residuals (v13.38)`.

---

### Task 4: Parity with numpy on real excerpts

**Files:**
- Create: `tools/freeze_flight_normal_parity_fixture.py`
- Create (local only, git-ignored since ruling R17): `tests/flight-normal-parity/fixtures/*.csv` (4 excerpts), `tests/flight-normal-parity/fixtures/expected.json`, `tests/flight-normal-parity/fixtures/README.md`
- Create: `tests/flight-normal-parity/parity.test.js`

**Interfaces:**
- Consumes: `FlightPlotsData.parseCsv`, `FlightNormal.rows`, `sumsOf`, `addSums`, `fit`, `predict`.
- Produces:
  - `expected.json = { tool_sha256, files: { <name>: { n, n_cruise, fitted: [[t_ms, out, value] …] } }, model: { B: number[128], sd: number[8], n } }`
  - `fitted` holds the first 50 qualifying rows × 8 outputs per file.

- [ ] **Step 1: Pull the recordings.** `~/Android/Sdk/platform-tools/adb forward tcp:19090 tcp:9090`, then `curl -s localhost:19090/flights/list` and fetch every `YYYYMMDD_*.csv` into `/tmp/flight-normal-data/` (reads are open on the tablet server). If the tablet isn't reachable, use `/tmp/fpcheck/data/` and say so in the receipt.
- [ ] **Step 2: Write the Python tool.** It implements the Task 2/3 definitions **independently from the text of this plan and the spec, not by translating the JS**:
  - parse (first row per date+Zulu, drop non-increasing times)
  - filters, trailing means, qualifying and cruise rows, features
  - fit with `np.linalg.lstsq` on the stacked qualifying rows of all 4 files

  It writes the 4 excerpts:
  - each about 1,800 rows (30 min) of the columns `Zulu_Time,date,MP,RPM,Fuel Flow,altitude_ft,Carb Temp,speed_kts,CHT 1–4,EGT 1–4,Oil Temp,Oil Pressure,event,ml_phase`
  - from 4 recordings: a March 2026 flight, `20261022_KLKR-KORL` around 14:07Z (the altitude glitch), a flight with radio-key MP spikes (find one with the Task 2 rule), and a December 2026 flight
  - each window covers climb and cruise

  It also writes `expected.json` and records its own sha256.
- [ ] **Step 3: Write the parity test:**
  - per file, `n` and `n_cruise` match exactly
  - every `fitted` value matches within 1e-6 relative
  - `sd` matches within 1e-6 relative
  - `B` matches within 1e-6 relative to `max(|B_py|, 1e-6 · max|B_py column|)`
  - the test fails when `sha256(tools/freeze_flight_normal_parity_fixture.py) !== tool_sha256`

  **If fitted values match but B does not**, the cause is ill-conditioning, not a port bug. **Stop and report to Dana** with the numbers; don't loosen the tolerance on your own.
- [ ] **Step 4:** `python3 tools/freeze_flight_normal_parity_fixture.py /tmp/flight-normal-data`, then `npx vitest run tests/flight-normal-parity`. Expected: PASS. A mismatch means fixing the JS or the Python against the definition, never editing the fixture.
- [ ] **Step 5:** README: how to refreeze, and that the excerpts are Dana's own recordings. Commit: `test(flight-normal): numpy parity on four real excerpts`. No version bump (no `web/` change).

---

### Task 5: Attention marks and the all-recordings report

**Files:**
- Create: `web/cockpit/flight-attention.js` (class `FlightAttention`, pure)
- Modify: `web/index.html` (script tag after `flight-normal.js`)
- Create: `tools/flight-normal-report.mjs`
- Test: `tests/cockpit/flight-attention.test.js`

**Interfaces:**
- Consumes: `FlightNormal.residual60` (in its series form: `ybar − xbar·B` from the stored `series`), `model.sd60`, `EngineLimits.limits()`.
- Produces:
  - Constants: `FlightAttention.HOLD_MS = 120000`, `MERGE_GAP_MS = 60000` (*call*), `MAX_STEP_MS = 30000` (*call*: a longer step between series rows breaks a run), `OFF_SD = 2.5`, `PULL_CHT_F = 15`, `PULL_EGT_F = 50`.
  - `FlightAttention.runs(t: Float64Array, pass: (i) => boolean) → [{ startMs, endMs }]`: held ≥ HOLD_MS (`endMs − startMs ≥ 120000`), with same-kind runs ≤ MERGE_GAP_MS apart merged.
  - `FlightAttention.marks(model | null, series, limits) → Mark[]`, sorted by `startMs`. `Mark = { kind: 'off' | 'pull' | 'limit', reading: string, level: 'caution' | 'danger' | null, startMs, endMs, peak: number, text: string }`. Text examples: `'CHT 3 +24° vs normal'`, `'CHT 3 18° above the others'`, `'EGT 2 41° below the others'`, `'Oil pressure caution'`, `'CHT 2 danger'`.
  - `FlightAttention.events(times, eventCol: string[]) → [{ t, text }]` for non-blank cells.
- **Rules,** applied per series row:
  - **off:** for a CHT, `|r| > 2.5·sd60`. For an EGT, the same plus the pull condition at that row.
  - **pull:** `|r_k − mean(r of the other 3)| > 15` (CHT) or `> 50` (EGT).
  - **limit:** `ybar` CHT/EGT and `oilT`/`oilP` against `EngineLimits.limits()`:
    - CHT/EGT/oil temp at ≥ caution or ≥ danger
    - oil pressure `< oilPressCautionLow`, `> oilPressCautionHigh`, `< oilPressLow` or `> oilPressDanger`
    - danger supersedes caution in the same run
    - limits are judged on 60 s averages (*call*)
  - `model === null` → only limit marks.

- [ ] **Step 1: Write failing tests,** on synthetic 1 s series:
  - **held:** 119 s over → no mark; 120 s → one mark
  - **merge:** two 130 s runs 50 s apart → one mark; 70 s apart → two
  - **gap:** a 31 s step breaks a run
  - **EGT:**
    - all four EGTs +80 (mixture) → no mark
    - EGT 3 alone +80 → off + pull for EGT 3
  - **CHT:** CHT 2 +25 with sd60 = 8 → off
  - **limit:** oil pressure 96 for 130 s → `'Oil pressure caution'`; CHT 1 at 440 → level `danger`, not also caution
  - **events:** `events` skips blanks
  - **text safety:** text is built only from `reading`, numbers and fixed words; a hostile reading name is passed through as data
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, and add the script tag.
- [ ] **Step 4: Write the report tool.** `node tools/flight-normal-report.mjs <dir>` loads the classes with `new Function`, dedupes with `FlightNormalCache.dedupe` (it is written in Task 6, so this step runs at the end of Task 6; until then, dedupe inline with the same rule), summarises every file, fits, computes `sd60`, and prints:
  - airborne flight count
  - per-output `sd` and `sd60`
  - per flight: date, route, cruise mean difference for CHT 1–4 and EGT 1–4, mark count, and every mark as `HH:MM–HH:MMZ text`

  It also writes the same report as Markdown to `reports/flight-marks-<date>.md`. `reports/` is untracked; don't commit it.
- [ ] **Step 5:** Run the tests (PASS) and the full suite. Bump the version, build, and commit: `feat(flight-attention): mark rules and all-recordings report (v13.39)`.

---

### Task 6: Cache: IndexedDB store, sync, dedupe, refit

**Files:**
- Create: `web/cockpit/flight-normal-store.js` (`FlightNormalStore`, `FlightNormalCache`)
- Modify: `web/index.html` (after `flight-attention.js`)
- Test: `tests/cockpit/flight-normal-store.test.js` (`import 'fake-indexeddb/auto'`)

**Interfaces:**
- Consumes: `FlightNormal.summarize`, `fit`, `spread60`; `FlightAttention.marks`; `FlightPlots.RECORDING_RE`, `TRAFFIC_RE`; `FlightPlotsData.MAX_BYTES`.
- Produces:
  - `FlightNormalStore`:
    - `DB_NAME = 'flytab-flight-normal'`, `STORE = 'recordings'` (keyPath `name`), `DB_VERSION = FlightNormal.FEATURE_VERSION`. An upgrade deletes and recreates the store.
    - `async open()`, `async getAll() → Record[]`, `async put(rec)`, `async delete(name)`, `close()`
    - `open()` rejects when IndexedDB is unavailable.
  - `Record = { name, size, modified, firstMs, lastMs, maxSpeed, airborne, sums, cruise, series, error: string | null, marks: null | { modelId, count } }`. A parse failure is stored with `error` set and no sums, so it isn't re-read on every open.
  - `new FlightNormalCache(store, fetchText: (name) => Promise<string>)`
  - `async cache.sync(listing, { skipName, onProgress(done, total), isCancelled }) → Record[]`
    - Reads only listed recordings that are new, or whose `size` or `modified_ms` changed.
    - Skips `skipName` (the file being recorded), traffic logs and files over `MAX_BYTES`.
    - Deletes records for files no longer listed.
    - Checks `isCancelled()` before each file; each file is `put` alone after it is fully summarised. The text is dropped after `summarize`.
  - `FlightNormalCache.ROUTE_RE = /^(\d{8})_([A-Z0-9]+)-([A-Z0-9]+)(?:_(\d+))?\.csv$/`
  - `FlightNormalCache.dedupe(records) → { keep: Record[], hidden: Set<string> }`
    - Same `size`, `firstMs` and `lastMs` → one recording.
    - Keep the one matching `ROUTE_RE`; if both or neither match, keep the lexicographically smaller name.
  - `FlightNormalCache.model(records) → { model: Model | null, airborne: number, reason: 'few' | 'singular' | null }`
    - Fits the kept, airborne records with `sums.n > 0`.
    - `airborne < 10` → `{ model: null, reason: 'few' }`.
    - A singular fit → `reason: 'singular'`.
    - The model carries `sd60` from `spread60`.
  - `async cache.recount(records, model, limits, isCancelled) → void`: puts `marks = { modelId: model?.id ?? 'none', count }` on every kept record whose `marks.modelId` differs.

- [ ] **Step 1: Write failing tests** (a fake `fetchText` counts calls; synthetic CSV text from a helper):
  - first sync reads all; second sync reads none
  - a changed `size` is re-read; an unlisted file is deleted
  - **active recording (Review Focus 1):** `skipName` is never read or stored
  - **cancel (Review Focus 2):**
    - `isCancelled` turns true after 3 files → exactly 3 records, all complete
    - a new cache on the same DB then reads only the rest
  - a parse error is stored once with `error` and not re-read
  - **dedupe:** the route-named twin is kept and the `HHMMZ` twin hidden; a `_2` file with a different `lastMs` is kept
  - `model()` with 9 airborne → `few`; with 10 → a model
  - recount writes counts with the model id and skips records already current
  - `FEATURE_VERSION` bump: opening with version 2 empties the store
  - IndexedDB unavailable (delete `globalThis.indexedDB` for one test) → `open()` rejects
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement, and add the script tag.
- [ ] **Step 4:** Run the tests (PASS), then finish Task 5 Step 4: `node tools/flight-normal-report.mjs /tmp/flight-normal-data`.
- [ ] **Step 5: Real-data gate.**
  - **CHT spread:** per-row residual `sd` for CHT 1–4 within ±2 °F of 11.3 / 10.9 / 9.1 / 8.5.
  - **EGT spread:** EGT 1–4 within ±2 °F of 28.6 / 28.1 / 27.0 / 26.5.
  - **Nov/Dec step:** for every CHT, (mean cruise difference of flights from 2026-11-30) − (mean of the March–October flights) is between +12 and +25 °F.
  - **CHT 2 change from 12-03:** the CHT 2 cruise offset moves up from 12-03 (spec, real-data check).
  - **Timing:** note the time per file.
  - **If any number misses: stop and report to Dana with the table. Don't tune the features.**
- [ ] **Step 6:** Full suite. Bump the version, build, and commit: `feat(flight-normal): IndexedDB cache, dedupe, refit and recount (v13.40)`.

---

### Task 7: Maintenance log

**Files:**
- Create: `web/cockpit/flight-maintenance.js` (`FlightMaintenanceLog` pure + `FlightMaintenanceEditor` DOM)
- Modify: `web/aircraft-config.json` (add `maintenance_log`), `web/index.html`
- Test: `tests/cockpit/flight-maintenance.test.js`

**Interfaces:**
- Consumes: `CockpitConfig.aircraft('maintenance_log')`, `wireTap`.
- Produces:
  - `FlightMaintenanceLog.KEY = 'flytab_maintenance_log'`, `MAX = 200`, `MAX_TEXT = 80`
  - `FlightMaintenanceLog.validate(e) → { date, text } | null`. `date` must match `/^\d{4}-\d{2}-\d{2}$/` and be a real date. `text` is trimmed, 1–80 chars, and must be a string.
  - `FlightMaintenanceLog.load(seed: unknown[]) → Entry[]`
    - When the key is absent, writes the valid seed entries and returns them.
    - When the key is present, returns the stored valid entries (an empty stored list stays empty: no reseed).
    - Sorted by date, then text.
    - Corrupt JSON gives `[]`.
  - `FlightMaintenanceLog.save(list)` (validates, caps at MAX), plus pure `add(list, e)`, `update(list, i, e)`, `remove(list, i)` → new lists.
  - `new FlightMaintenanceEditor(parentEl, { onChange(list) })` with `.open()` and `.close()`: list rows (date, text, edit, delete), plus a date input and an 80-char text input with Save.
- **Seed** in `aircraft-config.json`, the spec's 5 entries verbatim:
  - 2026-09-20 "Oil change, Phillips 20W-50 + CamGuard"
  - 2026-09-30 "Late Sept: boost pump replaced; tunnel fuel-line insulation removed"
  - 2026-11-01 "Bottom plugs cleaned/regapped"
  - 2026-11-14 "Bottom plugs → NGK BR8EIX"
  - 2026-11-29 "SureFly reinstalled after bench test; plug leads cut off and re-terminated"

  Check each text is ≤ 80 chars and shorten if not. Note in the commit that 09-30 and 11-29 are assumed dates.

- [ ] **Step 1: Write failing tests:**
  - **validate:** 2026-02-30 is rejected; 81 chars rejected; a non-string rejected
  - **seed:** happens only when the key is absent; a stored `[]` stays empty
  - **cap:** 201 entries save as 200
  - **hostile text (Review Focus 4):** the editor renders `<img src=x onerror=alert(1)>` as text (`row.textContent` contains it and `row.querySelector('img') === null`)
  - **round trip:** delete then add round-trips through localStorage
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The editor's styling follows the visual system (Task 8 adds the CSS; inline styles are not allowed).
- [ ] **Step 4:** Run (PASS), then the full suite.
- [ ] **Step 5:** Bump the version, build, and commit: `feat(flight-plots): maintenance log seeded from aircraft-config (v13.41)`. The editor isn't reachable until Task 8, so there is no manual change yet.

---

### Task 8: Visual system and the flight list screen

**Files:**
- Create: `web/cockpit/flight-plots-list.js` (`FlightPlotsList`)
- Modify: `web/cockpit/flight-plots.js` (the list code moves out; the page holds the cache and builds and refits it), `web/cockpit/flight-plots-data.js` (palette, `parseName`, `sortRows`, `color`), `web/style.css` (the Flight Data block rewritten to the visual system), `web/index.html`, both manuals
- Modify tests: `tests/cockpit/flight-plots-style.test.js` (new rules, below), `flight-plots-page.test.js`, `flight-plots-wiring.test.js` (list expectations)
- Test: `tests/cockpit/flight-plots-list.test.js`

**Interfaces:**
- Consumes: `FlightNormalCache`, `FlightNormalStore`, `FlightNormal.meanDiff`, `FlightMaintenanceLog`, `FlightMaintenanceEditor`.
- Produces:
  - `FlightPlotsData.color(name, axis = 'yLeft', indexOnAxis = 0)`:
    - cylinders: `#1b64be #d4570f #008a6e #e05a9e`
    - the first other reading on an axis: `#15181d` (left) / `#7c8796` (right)
    - further other readings: the existing hash palette (*call*)
  - `FlightPlotsData.parseName(name) → { date: 'YYYY-MM-DD' | null, from: string | null, to: string | null, part: number | null }`, using `FlightNormalCache.ROUTE_RE`; non-route names keep the date and give a null route.
  - `FlightPlotsData.SORT_KEY = 'flytab_plot_list_sort'`; `loadSort() → { key: 'date' | 'route' | 'duration', dir: 'asc' | 'desc' }` (default date/desc; invalid → default); `saveSort(s)`.
  - `FlightPlotsData.sortRows(rows, sort) → rows` (new array). `rows: { name, date, route, durationMs, firstMs }`. Date ties break by `firstMs`, then name; nulls sort last in either direction.
  - `new FlightPlotsList(parentEl, { onOpen(name), onMaintenance() })` with:
    - `.render(listing, records, modelInfo, maintenance)`
    - `.setProgress(done, total)` → "Learning normal: 42 of 153"
    - `.setMetric('cht' | 'egt')`
    - `.destroy()`
  - `FlightPlots` keeps `this._store`, `this._cache`, `this._records`, `this._model`. `show()` runs list, sync, model, recount under `this._listToken`; `hide()` cancels.
- **Trend panel:**
  - a Chart.js scatter on the grey panel; x = flight `firstMs`; y = `meanDiff` of cruise sums
  - flights with `cruise.n < 60` are left out (*call*: a 1-minute floor)
  - 10 px dots with a white ring; the 4 cylinders offset by −6/−2/+2/+6 px (*call*)
  - y ±30 °F, widened to fit
  - solid black zero line
  - maintenance lines and their labels drawn by a plugin; labels step down one row when they are closer than their width
  - Chart.js events stay off (`events: []`, as in the existing charts); a tap is hit-tested by FlyTab's own handler: nearest dot within 24 px → `onOpen(name)`
  - with no model, the panel shows "Not enough flights yet to learn normal (N of 10)" or "Couldn't learn normal from these flights" (Review Focus 5)
- **Table:** columns Date | Route | Duration | Marks, with 52 px rows.
  - **Date:** bold "7 Dec", the weekday muted, the year only when it isn't the current year.
  - **Route:** "KLKR → KLKR" or "No route in file name".
  - **Duration:** h:mm, or "—" before the file is cached.
  - **Marks:** the count; "Ground run" when the file isn't airborne; greyed when `marks.modelId !== model.id`.
  - Header tap sorts; a second tap reverses; the sort is saved. Duplicates are hidden.
- **Title bar:** "Flight data", **Maintenance log** (opens the editor), ✕ (still `wireIsolatedTap`).
- **Style test rewrite** (keep the per-rule `it.each`):
  - inside the Flight Data block, hex appears only in the `.fp-page` custom-property rule
  - `font-family` is `var(--font-ui)` or Roboto
  - `font-weight` ≥ 500
  - colours only `var(--fp-…)` or app text tokens
  - title-bar buttons `min-height: 48px`
  - every series colour ≥ 3:1 on white (WCAG non-text contrast; the spec's validator bar replaces the old 4.5:1 text bar)
  - the comment saying the page departs from the cockpit rules is present

- [ ] **Step 1: Write failing tests:**
  - **parseName:**
    - `20261207_KLKR-KLKR.csv`
    - `20261114_KLKR-KAFP_2.csv` (part 2)
    - `20260410_1347Z.csv` → no route
    - `<img…>.csv` is rejected by `RECORDING_RE` before it gets here
  - **sortRows:** three 14 Nov flights order by `firstMs`, not name; route sort; duration sort; reverse
  - **loadSort:** garbage gives the default
  - **list render:**
    - a hostile route-like name shows as text and creates no `img` (Review Focus 4)
    - duplicates are hidden
    - "Ground run" shows for a non-airborne record
    - grey counts show for a stale model id
  - **trend:**
    - 9 airborne → the "(9 of 10)" message
    - a tap on a dot's pixel position calls `onOpen` with that flight
    - a maintenance label containing `<b>` is drawn as text (it reaches only `fillText`)
  - **progress:** the progress text, and `hide()` mid-sync stops further `fetchText` calls
  - **palette:** the new cylinder colours, and the 3:1 rule
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement to the mockup `list.png`. Port the layout from `docs/superpowers/specs/assets/2026-12-13-flight-data/list.html`, using the FlyTab helpers (`_el_`, `_button`, `wireTap`).
- [ ] **Step 4:** Run (PASS), then the full suite.
- [ ] **Step 5:** Manual: rewrite the list part of `### Flight Data`: trend panel, maintenance log, sortable table, marks column, "Learning normal" progress, and the 10-flight minimum. `cmp` the two copies.
- [ ] **Step 6:** Bump the version, build, and commit: `feat(flight-plots): trend panel, sortable flight table, new visual system (v13.42)`.

---

### Task 9: One flight: title bar and overview strip

**Files:**
- Create: `web/cockpit/flight-plots-overview.js` (`FlightPlotsOverview`)
- Modify: `web/cockpit/flight-plots.js` (title bar replaces Back/+/−/Reset; the strip sits above the lanes), `web/style.css`, `web/index.html`, both manuals
- Test: `tests/cockpit/flight-plots-overview.test.js`; update `flight-plots-page.test.js` and `flight-plots-fixes.test.js` where they press the old Back/Reset buttons

**Interfaces:**
- Consumes: `parseCsv(...).text.ml_phase`, `.text.event`; `FlightAttention.marks`, `.events`; `FlightPlots._setRange`, `_reset`, `_zoomButton`.
- Produces:
  - `FlightPlotsOverview.phaseRuns(times, phases: string[], minMs = 180000) → [{ startMs, endMs, phase, label }]`
    - Blank cells break nothing: blank rows join the run around them.
    - A run shorter than `minMs` merges into the longer neighbour.
    - `label` is sentence case from the 12-phase names (`taxi_out` → "Taxi out"); an unknown phase is labelled with its text as data.
  - `new FlightPlotsOverview(parentEl, { onRange(range) })` with `.setData({ times, alt: Float64Array, phases, marks, events })`, `.setRange({ min, max })` and `.destroy()`. It draws on its own `<canvas>`, about 78 px tall, devicePixelRatio aware:
    - phase bands in neutral greys
    - the altitude silhouette
    - start and end times
    - ⚠ markers with short text, and event ticks
    - the zoom frame, with the area outside it veiled
  - Gestures, with FlyTab pointer handlers (no Chart.js):
    - markers closer than 32 px merge into one ⚠ (*ruling R13*): drawn at the earliest start; its text is the most severe mark's (limit danger > limit caution > off normal > pulling away; ties → larger |peak|) plus " +N" for the others; text overlapping the next marker is cut, never overdrawn
    - a tap on a marker (24 px slop) → `onRange({ min: earliest start − 5 min, max: latest end + 5 min })` of that marker's marks, clamped (R13: the whole mark stays in view)
    - a drag that starts inside the frame → pan
    - a tap elsewhere → centre the frame there
- **Title bar:**
  - **‹ Flights** on the left
  - the route at 24/700, then date, `HH:MM–HH:MMZ` and duration as spaced groups (no dot separators)
  - the segmented **− | + | Whole flight** (calls `_zoomButton(2)`, `_zoomButton(0.5)`, `_reset()`)
  - **Edit charts** and ✕ on the right
- The dropped-rows note moves to a line under the title (`this._noteEl`); `_readoutEl` is removed in Task 10.
- With no model, the strip still shows phases, altitude and limit marks.

- [ ] **Step 1: Write failing tests:**
  - **phaseRuns:**
    - flicker (`cruise` 10 min, `descent` 40 s, `cruise` 10 min) → one cruise run
    - blank `ml_phase` everywhere → `[]`
    - hostile phase text is kept as data in `label`
  - **strip:**
    - marker hit → `onRange` start − 5 min … end + 5 min; three marks within 20 px draw one ⚠ with the danger text and "+2"; two marks with the same start are both reachable through the merged marker
    - frame drag of +100 px pans by `100 / width × whole span`
    - range clamped at the flight ends
  - **title:**
    - route, date, times and duration text for `20261022_KLKR-KORL`
    - a non-route name shows the date only
    - ‹ Flights returns to the list
    - Whole flight resets the range
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement to `flight.png` / `flight.html`.
- [ ] **Step 4:** Run (PASS), then the full suite.
- [ ] **Step 5:** Manual: title bar, zoom control, overview strip, tap a ⚠ to zoom, drag the frame. `cmp` the copies.
- [ ] **Step 6:** Bump the version, build, and commit: `feat(flight-plots): flight title bar and overview strip with marks (v13.43)`.

---

### Task 10: Lanes: legend readout, Edit charts, vs normal, smoothing, shading

**Files:**
- Modify: `web/cockpit/flight-plots.js`, `web/cockpit/flight-plots-data.js` (`chartName`, layout `mode`, smoothing key), `web/style.css`, both manuals
- Test: `tests/cockpit/flight-plots-lanes.test.js`; update the `-page`, `-fixes` and `-wiring` tests that read `_readoutEl`, chips or `fp-chip`

**Interfaces:**
- Consumes: `FlightNormal.rows`, `windowMeans`, `residual60`; the page's `this._model`; `FlightAttention.marks` for the open flight (from its cached series, or computed from `summarize` when it isn't cached yet); `FlightPlotsData.trailingMean`.
- Produces:
  - `FlightPlotsData._validLayout` accepts an optional `mode: 'actual' | 'normal'` per chart and drops anything else.
  - `FlightPlotsData.chartName(chart) → string`, in this order:
    - all CHT → "CHT °F"; all EGT → "EGT °F"
    - contains MP or RPM → "Power"; contains `altitude_ft` or `speed_kts` → "Flight"
    - otherwise the readings joined with ", "
  - `FlightPlotsData.SMOOTH_KEY = 'flytab_plot_smoothing'`; `loadSmoothing() → 'smooth' | 'raw'` (default `smooth`); `saveSmoothing(v)`.
  - `FlightPlots._chartMode(i) → 'actual' | 'normal'`: the stored `mode`; otherwise `'normal'` when a model exists and the chart holds a CHT or EGT; otherwise `'actual'`.
- **Lane header:** chart name, then legend keys, then **Actual | vs normal** (only on charts holding CHTs or EGTs; disabled with no model).
  - **Key contents:** swatch, short name ("Cyl 1" for cylinder readings, the column name otherwise), the value at the cursor, the unit, and "right" for right-axis readings. Before the first tap: names only.
  - **vs normal values:** "Cyl 3 +14°", or "no normal here" on a row where `residual60` is NaN.
  - **Key values are recorded values:** in Actual mode the raw row value, not the smoothed one.
- **Cursor:** a tap places a vertical line on every lane and updates every key. `_readoutEl` and `_idleReadout` are removed.
- **Edit charts mode:** every header shows the current editing controls (✕ per reading, + per axis, remove chart, + Add chart, **Raw | 30 s average**). **Done** leaves the mode. There are no chips outside edit mode.
- **Data:**
  - Actual lines are `trailingMean(times, col, 30000, half(30000))` unless smoothing is `raw`.
  - vs normal lines replace each CHT/EGT with `residual60` per row: NaN gives a gap.
  - A zero line is drawn.
  - The y range is fixed to `extent` of the whole-flight residual series including 0.
  - Other readings on that chart stay Actual.
- **Shading:** each mark's span in `#f2a600` at 13 % opacity on every lane, drawn by the existing `fpLines` plugin hook or a sibling plugin. Time labels appear only under the bottom lane; y labels are 58 px on both sides (`Y_AXIS_WIDTH = 58`).

- [ ] **Step 1: Write failing tests:**
  - **default modes:** with a model, a CHT chart defaults to `normal`; the MP/RPM chart has no switch; with no model the switch is disabled and the chart is `actual`
  - **vs normal data:**
    - data are NaN on taxi rows (gap)
    - the key reads "no normal here" there and "Cyl 3 +14°" on a qualifying row (synthetic model with a known offset)
  - **fixed scale:** the vs normal y range stays the same after zoom and pan
  - **smoothing:**
    - Raw makes datasets equal to the raw columns
    - 30 s average equals `trailingMean`
    - the key value stays raw in both
  - **cursor:** a tap updates every lane's keys
  - **edit mode:**
    - Edit charts shows ✕/+ controls; Done hides them
    - layout and `mode` persist through `flytab_plot_layout`
  - **corrupt mode:** `mode: 'x'` in stored layout is dropped
  - **hostile text (Review Focus 4):** a header named `<img src=x onerror=1>` shows as key text with no `img` element
  - **missing input (Review Focus 3):** a file without `Carb Temp` opens; vs normal shows "no normal here" throughout
  - **shading:** one rectangle per mark in range
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement to `flight.png`.
- [ ] **Step 4:** Run (PASS), then the full suite.
- [ ] **Step 5:** Manual: legend keys as the readout, Edit charts, Actual | vs normal, the 30 s average and Raw switch, amber shading, and "no normal here". Remove the chip text. `cmp` the copies.
- [ ] **Step 6:** Bump the version, build, and commit: `feat(flight-plots): lanes with legend readout, vs normal, smoothing, attention shading (v13.44)`.

---

### Task 11: Tablet verification and Dana's acceptance table

**Files:**
- Modify: memory `project_flight_data_plots.md` (status), nothing in the repo unless a bug is found (any fix goes through the owning task's test-first steps)

- [ ] **Step 1:** Install the last APK with the SDK adb; confirm `versionCode` with `dumpsys package app.flywhere.flytab | grep versionCode`.
- [ ] **Step 2: Landscape checks** over CDP (port 9223, PID socket), with a screenshot of each:
  - first-build time and the progress text (record seconds for the full folder)
  - the trend panel with the 5 maintenance lines; a tap on a dot opens that flight
  - list sort by Date/Route/Duration and back; the sort survives a reopen
  - KORL: overview marker tap zooms to the mark ± 5 min; clustered marks show one ⚠ with "+N"; frame drag pans
  - legend values at the cursor; Edit charts / Done; vs normal toggle; Raw
  - the y scales stay fixed while zooming
  - close mid-build, reopen: the build resumes
  - the logbook's PLOT ENGINE DATA still opens a flight
- [ ] **Step 3: Restore Dana's state.** Restore `flytab_plot_layout`, and leave `flytab_maintenance_log` as seeded unless a test changed it (put the original value back if so).
- [ ] **Step 4: Dana's review.** Run `node tools/flight-normal-report.mjs` on the tablet's full folder and give Dana the marks table (flight, time, text). **Thresholds are tuned only on Dana's word**, each change going through Task 5's tests.
- [ ] **Step 5:** Report with a receipt: commands, test counts, APK sha256s, screenshot paths, timings. Name what wasn't tested: portrait, real fingers, a flight being recorded live, the 12-03 CHT 2 offset if the report didn't show it.

---

## Rulings after the final whole-branch review (Dana, 2026-12-13)

- **R16 — limit marks on every airborne row at power.** The final review found that limit marks used only rows that qualify for the model, so a missing or zero MP, fuel flow, altitude or carb temp (or a dead probe on another cylinder) hid a red-line exceedance. Dana chose: `FlightNormal.summarize` adds `series.limits = { t, cht: Float32Array(m*4), egt: Float32Array(m*4), oilT, oilP }` over rows with masked GPS speed > 70 kt and RPM > 1800, at least 10 s apart, each value the 60 s trailing mean of that reading's own valid values (finite; CHT/EGT non-zero) over rows in the limits set (R18), half-window minimum count (a row whose means are all NaN is skipped before the spacing, R18); `FlightAttention.marks` takes limit marks from `series.limits` and off-normal/pull marks from the reduced series as before; the cache's record version is bumped so every recording is re-read once; `FlightNormalCache._valid` checks the new arrays. Same hold (120 s), merge gap, danger-over-caution and peak rules as before.
- **R17 — real flight data stays out of git.** The parity excerpts, `expected.json`, the fixture README, the mockup assets (`korl.json`, `trend.json`, the PNG and HTML mockups) and `reports/` are git-ignored and were removed from the unpushed commits (backup branch `backup/flight-data-plots-pre-scrub-20261213`, local only; copies in `~/flytab-private/flight-data-2026-12-13/`). The parity test skips with a clear message when the fixtures are absent; the freeze tool still writes them locally.

---

## Follow-up after the tablet test (Dana, 2026-12-13)

Dana found five problems on the tablet (v13.46) and questioned the normal's inputs. Rulings R19 (model) and R20 (display) record her decisions; Tasks 12 and 13 implement them. Version v13.47 (Task 12) and v13.48 (Task 13).

**Evidence for R19** (per-row fits on 80,849 airborne-at-power rows of 62 flights, residual SD °F, CHT 1–4 / EGT 1–4): current 11.8 11.1 9.8 10.2 / 27.6 28.3 28.0 25.1; current + the Pi's LEAN/RICH state 11.7 11.0 9.6 9.8 / 24.0 22.5 21.3 20.5. The Pi computes `Operating_Condition` (`engine-monitor/engine_monitor.py` `calculate_engine_parameters`): RICH when smoothed fuel flow ≥ 0.95 × the best-power flow expected from RPM × MP, LEAN when ≤ 1.05 × the best-economy flow, else PEAK; blank when RPM is 0.

### Task 12: the normal learns the Pi's mixture state (R19, v13.47)

- **Files:** `web/cockpit/flight-plots-data.js` (parseCsv keeps `Operating_Condition` text), `web/cockpit/flight-normal.js`, `web/cockpit/flight-normal-store.js` (via `FEATURE_VERSION`), `tools/freeze_flight_normal_parity_fixture.py`, `tests/flight-normal-parity/parity.test.js`, the flight-normal tests, both manuals.
- **Model:** `N_TERMS` 16 → **18**. Terms 0–15 unchanged. Term 16 = 60 s mean of LEAN (1 on a row whose `Operating_Condition` is `LEAN`, 0 on `PEAK` or `RICH`); term 17 = 60 s mean of RICH (1 on `RICH`, 0 on `LEAN`/`PEAK`). A blank or other value is missing (NaN), like MP 0. The two terms are not centred or squared (fractions in [0, 1]). `parseCsv` adds `text.Operating_Condition` beside `ml_phase`/`event` (`''` when blank or the column is absent; trimmed; any other text kept as text but treated as missing by the model). A recording without the column has no qualifying rows.
- **Everything sized by the term count follows N_TERMS:** sums (xtx 18×18, xty 18×8, sx 18), centred Cholesky on 17×17, sd divisor n − 18, the minimum n becomes **10 × N_TERMS = 180** (was 160), the R6 guard per term. Series `xbar` stride 18.
- **FEATURE_VERSION** 2 → **3** (cache rebuilt once; the limits series of R16/R18 is unchanged).
- **Parity:** the Python tool implements the same two terms independently from this text; its excerpts must carry `Operating_Condition`. Refreeze locally (`python3 tools/freeze_flight_normal_parity_fixture.py /tmp/flight-normal-data`; the fixtures stay git-ignored, R17); parity must pass at the same tolerances. Copy the refrozen fixtures to `~/flytab-private/flight-data-2026-12-13/parity-fixtures/`.
- **Tests:** parseCsv keeps `Operating_Condition`; a row with blank state does not qualify; a synthetic flight where EGT depends on LEAN/RICH is fitted with a small sd only with the new terms; a record of FEATURE_VERSION 2 is invalid; all existing tests updated for 18 terms.
- **Report:** run `node tools/flight-normal-report.mjs /tmp/flight-normal-data`; give the per-output spread (sd60) and the marks summary before and after, and list marks that appear or disappear.
- **Manual:** the sentence that lists what the normal is learned from adds "and the Pi's LEAN / PEAK / RICH mixture state".

### Task 13: five display fixes (R20, v13.48)

1. **Recordings with no engine data** (parseCsv `'no data'`: no row has a time — GPS-only recordings and header-only files) are not listed and not in the trend. One muted line under the table: "N recordings have no engine data (not shown)" (singular "1 recording has"). Other unreadable files still get a row ("Couldn't read file"), **once**: error records with the same size and the same date prefix count as one, preferring the route-named file.
2. **vs normal gaps are explained.** In vs normal mode, every stretch ≥ 30 s where a cylinder line of that chart has no normal is drawn as a light grey band (`--fp-grid`-family token, never amber) across that lane, with a reason label when it fits (cut, never overdrawn), first match wins:
   - "On the ground or low power" — speed ≤ 70 kt or RPM ≤ 1800 (or missing);
   - "No normal: fuel flow reads 0" / "No normal: MP missing" / "No normal: carb temp missing" / "No normal: GPS glitch" / "No normal: mixture state missing" — the first required input that is missing at the stretch's middle row;
   - "No normal: averages filling" — otherwise (window warm-up after a gap).
   The reason is computed from the open flight's rows (no cache change). Bands sit under the lines and the amber mark shading.
3. **Overview strip breaks:** the altitude silhouette bridges empty pixel columns when the time between the neighbouring rows is ≤ 5 s; it breaks only on gaps > 5 s (the manual's rule for lines).
4. **Mixed charts:** a chart holding exactly one cylinder group (CHT or EGT) plus other readings is named by the group ("CHT °F" / "EGT °F") and its cylinder keys read "Cyl N". In vs normal, its other readings are hidden and the header shows a muted note "<display names> hidden in vs normal"; in Actual everything shows. A chart with both CHTs and EGTs keeps column-name keys (unchanged).
5. **Labels:** display names — `altitude_ft` "Altitude" (ft), `speed_kts` "Ground speed" (kt), `Final_Percent_Power` "% power" (%), `Fuel Flow` "Fuel flow" (gph), `Oil Temp` "Oil temp" (°F), `Oil Pressure` "Oil pressure" (psi), `Carb Temp` "Carb temp" (°F), `RPM` "RPM" (rpm), `MP` "MP" (inHg); any other column shows its own name. Used in legend keys, edit chips, the add-reading picker and chart names; the stored layout keeps column names. Every key reads "Name value unit" and a right-axis reading appends ", right" — the same rule for every reading (before the first tap: "Name" / "Name, right").
- Tests for each; manuals updated (no-data note, grey bands and their reasons, display names); screenshots of 12 Dec (whole and the 15:57–16:06 stretch) and the list.
