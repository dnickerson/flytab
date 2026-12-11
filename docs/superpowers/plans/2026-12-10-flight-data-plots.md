# Flight Data Plots Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A full-screen FlyTab page that plots one recorded flight CSV in up to 4 stacked charts with pilot-chosen left/right axes, zoom/pan applied to all charts together, and remembered selections.

**Architecture:** Pure data logic (CSV parsing, time-range maths, layout) in `web/cockpit/flight-plots-data.js` (`FlightPlotsData`, static methods, no DOM), unit-tested with hand-derived values. The page `web/cockpit/flight-plots.js` (`FlightPlots`) builds the DOM, reads files from the tablet's local server, and drives Chart.js charts from one shared `{min, max}` range. Opened from MORE → Flight Data and from a logbook entry.

**Tech Stack:** Plain JS classic scripts (no modules), Chart.js 4.4.1 already bundled (`web/lib/chart.min.js`), vitest + jsdom (`new Function(src + 'return X')()` loading, as other tests do).

**Spec:** `docs/superpowers/specs/2026-12-08-flight-data-plots-design.md`

## Global Constraints

- No new third-party code. Chart.js 4.4.1 as bundled; **no `time` scale** (no date adapter): x is a `linear` axis in epoch ms with ticks formatted `HH:MM` Zulu.
- File contents (names, headers, values) are untrusted (shared flights folder): render with `textContent` or `FlightUpload._esc`-style escaping, never raw `innerHTML`.
- File name must match `^[A-Za-z0-9_-]+\.csv$` before any fetch; fetch `http://localhost:9090/flights/<name>` with `encodeURIComponent(name)`.
- Nothing loads until the page is opened; closing destroys every chart (`chart.destroy()`) and drops parsed data.
- Touch targets ≥ `var(--touch-min, 56px)`.
- **No limit on how many readings are plotted (Dana, 2026-12-10)**: the picker offers every plottable column, and an axis takes any number of them (a prototype elsewhere capped it at 8, which was not enough). No `MAX` on readings per axis or per chart.
- Up to 4 charts. Default layout: chart 1 left `CHT 1..CHT 4`, chart 2 left `EGT 1..EGT 4`, right axes empty.
- Selections persist in localStorage key `flytab_plot_layout`.
- Smallest zoom span 30 000 ms; zoom buttons ×2 / ÷2.
- Zeros are data (drawn); only blank / non-numeric cells are gaps (`NaN` → `y: null`).
- First row per `Zulu_Time` wins.
- Version `v13.30` in `web/app.js`; `docs/user-manual.md` updated in the same change.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never commit `android/capacitor.settings.gradle`.

## Review Focus

1. A file larger than `MAX_BYTES` or with more than `MAX_ROWS` rows → a message on the page, no parse, no hang (Task 1, Task 4).
2. The file disappears or fails between listing and opening (404 / fetch error) → a message, the list stays usable (Task 4).
3. A saved layout naming readings the opened file lacks (older CSV without `ml_*`) → those readings skipped, charts still draw; an axis left empty is hidden (Task 3, Task 4).
4. A flight shorter than 30 s, or one row → range = whole flight, zoom buttons do nothing, no exception (Task 2).
5. Tapping where a reading is a gap → the readout shows `—` for it, not `NaN` or `0` (Task 2, Task 4).

---

### Task 1: CSV parsing

**Files:**
- Create: `web/cockpit/flight-plots-data.js`
- Test: `tests/cockpit/flight-plots-data.test.js`

**Interfaces:**
- Produces:
  - `FlightPlotsData.MAX_BYTES = 20 * 1024 * 1024`, `FlightPlotsData.MAX_ROWS = 100000`
  - `FlightPlotsData.NON_PLOTTABLE = ['Zulu_Time', 'date', 'time_z', 'Operating_Condition', 'ml_phase', 'event']`
  - `FlightPlotsData.parseTime(date: string, time: string) -> number|null` — epoch ms; accepts `h:mm:ss AM|PM` and `HH:mm:ss`; `null` if either part doesn't parse.
  - `FlightPlotsData.parseCsv(text: string) -> { times: number[], columns: Object<string, Float64Array>, plottable: string[] }` — throws `Error('too many rows')` past `MAX_ROWS`, `Error('no data')` if no row has a parsable time.

- [ ] **Step 1: Write the failing tests** (`describe('parseCsv')`), each on a small inline CSV:
  - `keeps the first row per Zulu_Time`: rows `3:23:05 PM` (RPM 770), `3:23:05 PM` (RPM 999), `3:23:06 PM` (RPM 780) → `times` equals `[Date.UTC(2026,10,14,15,23,5), Date.UTC(2026,10,14,15,23,6)]`, `columns.RPM` equals `[770, 780]`.
  - `accepts 24-hour times`: `19:58:48` with date `2026-01-30` → `Date.UTC(2026,0,30,19,58,48)`.
  - `midnight crossing stays in order`: date `2026-12-07` on all rows, times `11:59:59 PM`, `12:00:00 AM` → second time is `Date.UTC(2026,11,8,0,0,0)` (the ±12 h correction: a step back of more than 43 200 000 ms adds 86 400 000).
  - `skips a repeated header line and unparsable times` → those rows absent.
  - `blank and non-numeric cells are NaN, zeros stay 0`: `EGT 1` cells `''`, `'x'`, `'0'` → `[NaN, NaN, 0]`.
  - `plottable`: numeric columns in header order, excluding `NON_PLOTTABLE`, excluding a column that is 0 or NaN in every row (`Thermalcouple` all `0`), excluding a column with no numeric value.
  - `older header without event/ml_*`: header of 20 columns ending `CHT 4` → parses; `plottable` has no `ml_score`.
  - `a row with a different field count is skipped`.
  - `throws past MAX_ROWS`: set `FlightPlotsData.MAX_ROWS = 3` in the test (restore after), 4 data rows → throws `'too many rows'`.
  - `a malicious column name is kept as plain text`: header column `<img src=x onerror=alert(1)>` with numbers → appears verbatim in `plottable` (escaping is the UI's job; this pins that parsing doesn't drop or alter it).

- [ ] **Step 2: Run** `npx vitest run tests/cockpit/flight-plots-data.test.js` — Expected: FAIL (`FlightPlotsData` not defined).

- [ ] **Step 3: Implement `parseTime` and `parseCsv` in `web/cockpit/flight-plots-data.js`** (`class FlightPlotsData` with static members). Split on `/\r?\n/`, header = first line split on `,`. Skip blank lines, lines equal to the header, rows whose field count differs, rows whose time doesn't parse, and rows whose `date + ' ' + Zulu_Time` key was seen. Apply the ±12 h correction against the previous kept row (same rule as `Logbook.mlFromCsv`). Count kept rows; throw at `> MAX_ROWS`. Numbers via `Number(cell)` where `cell.trim() !== ''`, else `NaN`; non-finite → `NaN`.

- [ ] **Step 4: Run** the test file — Expected: PASS.

- [ ] **Step 5: Commit** `feat(flight-plots): CSV parsing for flight plots`.

### Task 2: Time range and readout maths

**Files:**
- Modify: `web/cockpit/flight-plots-data.js`
- Test: `tests/cockpit/flight-plots-data.test.js`

**Interfaces:**
- Consumes: `parseCsv` output (`times`, `columns`).
- Produces (ranges are `{ min: number, max: number }` in ms, bounds = `{ min: times[0], max: times.at(-1) }`):
  - `FlightPlotsData.MIN_SPAN_MS = 30000`
  - `FlightPlotsData.clamp(range, bounds) -> range` — span never below `min(MIN_SPAN_MS, bounds span)`, never wider than bounds, shifted inside bounds.
  - `FlightPlotsData.zoom(range, factor, centerMs, bounds) -> range` — `factor < 1` zooms in; keeps `centerMs` at the same fraction of the span; then `clamp`.
  - `FlightPlotsData.pan(range, deltaMs, bounds) -> range` — shift by `deltaMs`, then `clamp`.
  - `FlightPlotsData.indexAt(times, ms) -> number` — index of the nearest time (binary search); `-1` for empty `times`.
  - `FlightPlotsData.formatValue(v) -> string` — `'—'` for NaN, else the number with up to 2 decimals (`Math.round(v*100)/100`).
  - `FlightPlotsData.formatZulu(ms) -> string` — `HH:MM:SS` UTC (ticks use the first 5 chars).

- [ ] **Step 1: Write the failing tests** (`describe('range')`), bounds `{min: 0, max: 3600000}`:
  - `zoom(full, 0.5, 1800000)` → `{min: 900000, max: 2700000}`.
  - `zoom({min:0,max:3600000}, 0.5, 0)` → `{min: 0, max: 1800000}` (center at the left edge stays there).
  - zooming in repeatedly stops at a 30 000 ms span: `zoom({min:0,max:40000}, 0.5, 20000)` → span `30000`.
  - `zoom(full, 2, 1800000)` → full bounds (never wider).
  - `pan({min:0,max:600000}, -100000)` → `{min:0,max:600000}`; `pan({min:0,max:600000}, 3500000)` → `{min:3000000,max:3600000}`.
  - **Review Focus 4**: bounds `{min:0,max:10000}` (10 s flight): `zoom(...)` and `pan(...)` both return `{min:0,max:10000}`; one-row bounds `{min:5,max:5}` → `{min:5,max:5}`, no throw.
  - `indexAt([0,1000,2000], 1400)` → `1`; `1600` → `2`; `-50` → `0`; `[]` → `-1`.
  - **Review Focus 5**: `formatValue(NaN)` → `'—'`; `formatValue(0)` → `'0'`; `formatValue(1234.567)` → `'1234.57'`.
  - `formatZulu(Date.UTC(2026,11,7,21,4,22))` → `'21:04:22'`.

- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the six functions above.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(flight-plots): zoom, pan and readout maths`.

### Task 3: Layout, groups and colours

**Files:**
- Modify: `web/cockpit/flight-plots-data.js`
- Test: `tests/cockpit/flight-plots-data.test.js`

**Interfaces:**
- Produces:
  - Layout type: `Array<{ left: string[], right: string[] }>`, length 1..4.
  - `FlightPlotsData.MAX_CHARTS = 4`, `FlightPlotsData.LAYOUT_KEY = 'flytab_plot_layout'`
  - `FlightPlotsData.DEFAULT_LAYOUT = [{ left: ['CHT 1','CHT 2','CHT 3','CHT 4'], right: [] }, { left: ['EGT 1','EGT 2','EGT 3','EGT 4'], right: [] }]`
  - `FlightPlotsData.loadLayout() -> Layout` — from localStorage; anything invalid (not an array, 0 or >4 charts, non-string names, names longer than 64 chars) → a fresh copy of `DEFAULT_LAYOUT`.
  - `FlightPlotsData.saveLayout(layout) -> void` — validates, then writes JSON; storage errors swallowed.
  - `FlightPlotsData.forFile(layout, plottable) -> Layout` — same shape, each axis filtered to names in `plottable` (saved layout itself unchanged).
  - `FlightPlotsData.group(name) -> string` — one of `'Engine temps'` (`/^(EGT|CHT)\b|Oil Temp|Carb Temp|Spread|Max EGT/`), `'Engine'` (`RPM|^MP$|Fuel Flow|Percent|SFC`), `'Pressures'` (`Pressure`), `'Electrical'` (`Volts|Amps`), `'Fuel'` (`Gallons|Fuel Level`), `'GPS'` (`longitude|latitude|altitude_ft|speed_kts|bank|pitch|acc_vert|course`), `'ML'` (`^ml_`), else `'Other'`. Checked in that order.
  - `FlightPlotsData.color(name) -> string` — cylinder colours by trailing digit for `EGT n`/`CHT n`: `1 '#e6194b'`, `2 '#3cb44b'`, `3 '#4363d8'`, `4 '#f58231'`; other names a stable pick from `['#911eb4','#42d4f4','#f032e6','#bfef45','#fabed4','#469990','#9a6324','#800000']` by a string hash.

- [ ] **Step 1: Write the failing tests** (`describe('layout')`, `localStorage.clear()` before each):
  - nothing saved → `loadLayout()` deep-equals `DEFAULT_LAYOUT` and is not the same object.
  - `saveLayout([{left:['RPM'],right:['Fuel Flow']}])` then `loadLayout()` → that layout.
  - a layout with 40 readings on one axis saves and loads unchanged (no cap).
  - **Review Focus 3**: `forFile(DEFAULT_LAYOUT, ['CHT 1','CHT 2','EGT 1'])` → `[{left:['CHT 1','CHT 2'],right:[]},{left:['EGT 1'],right:[]}]`.
  - invalid stored values each give the default: `'not json'`, `'{}'`, `'[]'`, five charts, `[{left:[1],right:[]}]`.
  - `group('CHT 3')` → `'Engine temps'`; `group('Oil Pressure')` → `'Pressures'`; `group('ml_score')` → `'ML'`; `group('GP 2')` → `'Other'`.
  - `color('EGT 2') === color('CHT 2') === '#3cb44b'`; `color('RPM') === color('RPM')`.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the members above.
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(flight-plots): layout persistence, picker groups, colours`.

### Task 4: The Flight Data page

**Files:**
- Create: `web/cockpit/flight-plots.js`
- Modify: `web/style.css` (append a `/* Flight Data plots */` block)
- Test: `tests/cockpit/flight-plots-page.test.js`

**Interfaces:**
- Consumes: everything in `FlightPlotsData`; global `Chart`; `wireTap` (`web/shared/tap-utils.js`); `window.app?.flightRecorder` (`.recording`, `.fileName`).
- Produces: `class FlightPlots` with
  - `constructor()` — builds the hidden page (`div.logbook-page.fp-page`, header title "Flight Data", close button `.fp-close`), appends to `document.body`.
  - `show()` — shows the list view and loads `GET http://localhost:9090/flights/list`.
  - `open(name: string) -> Promise<void>` — shows the page if hidden, loads and plots that file.
  - `hide()` — hides, destroys charts, drops data.
  - Testing hooks: `this._charts: Chart[]`, `this._range`, `this._layout`, `this._data`.

Behaviour:
- **List**: rows from `/flights/list` (`[{name, size_bytes, modified_ms}]`), already newest first; skip names failing the name regex and, while `flightRecorder.recording`, the file equal to `flightRecorder.fileName`. Row text via `textContent`. Tap a row → `open(name)`.
- **Open**: refuse (message) when the listed `size_bytes > MAX_BYTES` or the name fails the regex; fetch with `AbortSignal.timeout(15000)`; non-OK or error → message `Couldn't open <name>` (name as text) with a Back button to the list; `parseCsv` errors → message with the error text. Title: file stem plus `HH:MM–HH:MMZ`.
- **Toolbar**: `+` (zoom ×0.5 about the range centre), `–` (×2), `Reset` (bounds, clears readout), `Back` (to list), close.
- **Charts**: one block per layout chart: header rows `Left:` / `Right:` of chips (name as text, tap a chip to remove it) each with a `+` that opens the picker; a remove-chart button (hidden when only 1 chart); a `canvas`. `+ Add chart` under the last chart (hidden at 4) adds `{left:[],right:[]}`. Every change: `saveLayout`, rebuild that chart.
- **Chart.js config** per chart: `type: 'line'`; datasets `{label, data: [{x, y}], borderColor: color(name), borderWidth: 1.5, pointRadius: 0, yAxisID: 'yLeft'|'yRight', borderDash: right ? [6,4] : []}` with `y: null` for NaN; `options: { animation: false, parsing: false, normalized: true, spanGaps: false, responsive: true, maintainAspectRatio: false, interaction: { mode: 'nearest', intersect: false }, plugins: { tooltip: { enabled: false }, decimation: { enabled: true, algorithm: 'min-max' }, legend: { display: true } }, scales: { x: { type: 'linear', min, max, ticks: { callback: (v) => formatZulu(v).slice(0,5) } }, yLeft: { position: 'left', display: left.length > 0 }, yRight: { position: 'right', display: right.length > 0, grid: { drawOnChartArea: false } } } }`.
- **Shared range**: `_setRange(r)` stores `clamp(r)` in `this._range`, sets `chart.options.scales.x.min/max` on **every** chart, calls `chart.update('none')` on each, and moves the readout line.
- **Gestures** on each canvas (pointer events): two pointers → zoom by the ratio of horizontal distances about the midpoint's time; one pointer moved > 10 px → pan by the pixel delta converted with `chart.scales.x.getValueForPixel`; one pointer released with < 10 px movement → readout at that time.
- **Readout**: a vertical line at the tapped time on all charts (a small inline plugin drawing at `chart.scales.x.getPixelForValue(t)`), and above the charts a line `HH:MM:SSZ  CHT 1 371  CHT 2 367 …` built with `textContent`, values from `formatValue(columns[name][indexAt(times, t)])`.
- **Picker**: an overlay listing `plottable` readings grouped by `group(name)` in the group order of Task 3, names as text, each a ≥56 px row; tap adds it to that chart's axis (no duplicates on the same axis).

- [ ] **Step 1: Write the failing tests** with a stub `globalThis.Chart = class { constructor(canvas, cfg) { this.canvas = canvas; this.config = cfg; this.options = cfg.options; this.data = cfg.data; Chart.instances.push(this); } update() { this.updated = (this.updated || 0) + 1; } destroy() { this.destroyed = true; } }` (reset `Chart.instances = []` per test), `fetch` mocked, `window.app = { flightRecorder: { recording: false, fileName: null } }`:
  - `list hides bad names and the file being recorded`: list `['20261207_KLKR-KLKR.csv','../x.csv','20261210_1500Z.csv']`, recording `20261210_1500Z.csv` → one row, text `20261207_KLKR-KLKR.csv`.
  - `open draws the default layout`: CSV with CHT 1–4, EGT 1–4 → 2 charts; chart 0 datasets labels `['CHT 1','CHT 2','CHT 3','CHT 4']` on `yLeft`; `options.scales.yRight.display === false`.
  - `zoom and pan apply to all charts`: after open, add a third chart; tap `+` → every chart's `options.scales.x.min/max` equal `this._range` and each `updated` incremented.
  - `layout change is saved and restored`: add `RPM` to chart 0 right via the picker → `JSON.parse(localStorage.flytab_plot_layout)[0].right` equals `['RPM']`; a new `FlightPlots()` opening the same file → chart 0 has an `RPM` dataset on `yRight` with `borderDash` `[6,4]`.
  - `at most 4 charts`: add charts until the Add button is hidden; `_layout.length === 4`.
  - **Review Focus 1**: listed `size_bytes` = `MAX_BYTES + 1` → `fetch` not called for the file; page shows a message.
  - **Review Focus 2**: file fetch returns 404 → message contains `Couldn't open`; tapping Back shows the list again.
  - **Review Focus 3**: saved layout `[{left:['ml_score'],right:[]}]`, file without `ml_score` → 1 chart, 0 datasets, no throw; layout in storage unchanged.
  - **Review Focus 5**: readout at a time where `EGT 1` is blank shows `EGT 1 —`.
  - `untrusted text stays text`: a column named `<img src=x onerror=alert(1)>` added via the picker → no `img` element in the page; chip `textContent` equals the name.
  - `no limit on readings`: a real 46-column FlyTab header (`FlightRecorder.CSV_HEADER`) with 3 numeric rows; add every plottable reading to chart 0's left axis through the picker → chart 0 has `plottable.length` datasets (> 8, about 40), no picker row is disabled, and the readout lists every one of them.
  - `hide destroys charts and drops data`: after `hide()`, every instance has `destroyed === true` and `_data === null`.
- [ ] **Step 2: Run** `npx vitest run tests/cockpit/flight-plots-page.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement `FlightPlots`** as described, styles in `web/style.css` (page reuses `.logbook-page`/`.logbook-header`; chart blocks share the remaining height equally).
- [ ] **Step 4: Run** the page and data tests — Expected: PASS.
- [ ] **Step 5: Commit** `feat(flight-plots): Flight Data page with synced zoom across up to 4 charts`.

### Task 5: Wiring, manual, version

**Files:**
- Modify: `web/index.html` (after `<script src="./cockpit/flight-upload.js"></script>` add `flight-plots-data.js` then `flight-plots.js`)
- Modify: `web/app.js` (`this.flightPlots = null;` beside `this.flightUpload = null;`; after the Flight Upload block: `if (typeof FlightPlots !== 'undefined') this.flightPlots = new FlightPlots();`; `FLYTAB_VERSION = 'v13.30'`)
- Modify: `web/cockpit/tab-bar.js` (MORE item after Flight Upload: `{ icon: '📈', label: 'Flight Data', action: () => { if (c.flightPlots?.show) c.flightPlots.show(); this._closeMoreDrawer(); } }`)
- Modify: `web/cockpit/logbook.js` `_showForm` (when `isEdit` and `e.csvFilename` matches `^[A-Za-z0-9_-]+\.csv$`, a `PLOT ENGINE DATA` button in `.lb-form-actions` → `window.app?.flightPlots?.open(e.csvFilename)`)
- Modify: `docs/user-manual.md` (new "Flight Data" section near Logbook/Flight Upload: opening it, charts and axes, zoom/pan/Reset, tap readout, remembered selections, zeros drawn as recorded, the file being recorded isn't listed)
- Test: `tests/cockpit/flight-plots-wiring.test.js`

**Interfaces:**
- Consumes: `FlightPlots` (Task 4).

- [ ] **Step 1: Write the failing tests**:
  - `index.html loads flight-plots-data.js before flight-plots.js, after chart.min.js` (string positions in the file).
  - `MORE has a Flight Data item that calls flightPlots.show()` — follow the pattern of an existing tab-bar MORE test (`grep -rl "Flight Upload" tests`); if none exists, assert on the source text of `tab-bar.js` containing `label: 'Flight Data'` and `c.flightPlots?.show`.
  - `logbook edit form shows PLOT ENGINE DATA only for a valid csvFilename`: `_showForm({ csvFilename: '20261207_KLKR-KLKR.csv', ... })` → button present, tap calls `window.app.flightPlots.open` with that name; `csvFilename: '../x.csv'` or missing → no button; new-entry form → no button.
  - `version is v13.30` (`web/app.js` contains `FLYTAB_VERSION = 'v13.30'`).
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** the edits listed under Files.
- [ ] **Step 4: Run the full suite** `npx vitest run` — Expected: all files pass (baseline before this branch: 213 files / 3891 tests, plus the new ones).
- [ ] **Step 5: Commit** `feat(flight-plots): MORE → Flight Data, logbook button, manual (v13.30)`.

### Task 6: Device check (needs Dana's go-ahead to build and install)

- [ ] **Step 1:** `bash build.sh` in the worktree (after `ln -s /home/dananickerson/flytab/node_modules node_modules` and copying `android/local.properties` if missing). Expected: `BUILD SUCCESSFUL`, `flytab-debug-v13.30.apk`; `aapt dump badging` shows `versionCode='1330'`.
- [ ] **Step 2:** With Dana's OK, `adb install -r`, then over CDP: open MORE → Flight Data, open the longest file on the tablet, and time `open()` (target < 2 s for ~10 000 rows); pinch/drag/tap checked by Dana by hand.
- [ ] **Step 3:** Commit `android/app/build.gradle` and `web/user-manual.md` produced by the build (`build: v13.30`), not `android/capacitor.settings.gradle`.
