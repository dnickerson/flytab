# Flight data plots on the tablet

Date: 2026-12-08. Asked for by Dana; decisions marked **(Dana)** are theirs, **(call)** are the
designer's and can be changed.

## Why

Dana reviews engine data from past flights by plotting it on a computer (the `~/engine_analysis`
scripts). They want to do this on the tablet: pick a recorded flight and plot it, typically **EGTs and
CHTs together with other data**, choosing what goes on the **left and right Y axes**, and zoom in and
out **(Dana)**.

## What it is

A full-screen page that plots one recorded flight (one CSV from the tablet's flights folder).

- **Up to 4 charts**, stacked, sharing one time axis **(Dana)**.
- Each chart has a **left-axis** and a **right-axis** set of readings, chosen by the pilot **(Dana)**.
- **Zoom and pan apply to all charts the same way (Dana)**: one time range drives all four.
  - Pinch (horizontal) on any chart zooms in or out around the pinch point; one-finger drag pans;
    buttons **+**, **–**, **Reset** (whole flight) **(call)**.
  - The range is clamped to the flight; the smallest span is 30 s **(call)**.
- **Tap a chart**: a vertical line at that time on all charts and a readout of each plotted value at
  that second, with the Zulu time **(call)**. Tap elsewhere to move it; Reset clears it.
- **Default layout** the first time **(Dana)**: because of the temperature difference, **CHTs and
  EGTs are on separate charts**: chart 1 has CHT 1–4 on the left axis, chart 2 has EGT 1–4 on the left
  axis. **The right axis of each chart is for the pilot to choose** (empty by default) **(Dana)**.
  The pilot can add charts (up to 4), remove them, and change any axis.
- **The selections are remembered (Dana)**: which charts, which readings on which axis, kept across
  restarts and used for the next flight opened. A reading the newly opened file doesn't have is left
  out of that chart silently, and comes back when a file has it.
- **Colours** **(call)**: cylinders 1–4 get the same four colours in EGT and CHT (EGT 2 and CHT 2 are
  easy to match); right-axis lines are dashed so it is clear which axis they read against; other
  readings get distinct colours from a fixed palette. Each chart shows a small legend.

```
┌ 20261207 KLKR-KLKR (21:04–21:32Z) ──────────────── [+] [–] [Reset] [X] ┐
│ Chart 1  Left: [CHT 1][CHT 2][CHT 3][CHT 4][+]  Right: [RPM][+]     [🗑] │
│  400┤      ______ CHT (solid)                        ├ 2700             │
│  300┤ ____/   - - - RPM (dashed, chosen)             ├ 2000             │
│ Chart 2  Left: [EGT 1][EGT 2][EGT 3][EGT 4][+]  Right: [+]          [🗑] │
│ 1500┤ ~~~~~~~~ EGT                                                      │
│ 1000┤ ____/                                                             │
│     └──────┬──────┬──────┬──────┬──────┬────                            │
│          21:05  21:10  21:15  21:20  21:25  Z                           │
│ [+ Add chart]                                                           │
└─────────────────────────────────────────────────────────────────────────┘
```

### Opening it **(call)**

**Any time, including while FlyTab is recording (Dana)**, but the file being recorded (still
growing) is not offered: it is left out of the list (`flightRecorder.recording` and `.fileName`), and the logbook has no entry for it yet.

- **MORE → Flight Data**: the flights folder's CSVs (`GET localhost:9090/flights/list`, newest
  first, name and date), tap one to plot it. This includes ground runs and flights with no logbook
  entry (runups, cowl-off runs).
- **Logbook entry → "Plot engine data"** button when the entry has a `csvFilename`, opening that file
  directly.

## Goals, non-goals, anti-goals

- Goals: the above, usable on the ground at the airport or at home, without a network.
- **Non-goals** (not now): overlaying two flights (asked; not chosen); use in flight; editing data;
  exporting images; live data; markers for the `event` column (mag checks) — a natural follow-up.
- **Anti-goals** (failure even if it works):
  - Anything that slows or disturbs the cockpit. The page loads nothing until opened; no background
    work; closing it frees the charts and data.
  - New third-party code. **Chart.js 4.4.1, already bundled (`web/lib/chart.min.js`), with FlyTab's
    own zoom/pan handling (Dana chose this approach).**
  - Trusting file contents. The flights folder is shared (other apps can write there): file names,
    column names and values are shown as text only (`textContent` / escaped), never as HTML; a
    malformed or huge file fails with a message, not a hang or crash.

## Approaches (Dana picked 1)

1. **Chart.js (bundled) + own zoom/pan** — no new code from outside; ~150 lines of gesture code; one
   range object applied to every chart keeps them in step. **Chosen.**
2. Chart.js + chartjs-plugin-zoom (+ hammer.js) — less gesture code, but two third-party libraries
   in an app that flies, and the four-chart sync still has to be wired by hand.
3. uPlot — built-in sync and fast, but a second charting library the rest of FlyTab doesn't use, and
   pinch still needs custom code.

## Data

Source: `GET http://localhost:9090/flights/<name>` (the file must be one listed by `/flights/list`,
name matching `^[A-Za-z0-9_-]+\.csv$`, as `logbook.js` already checks).

Facts from real files (`~/engine_analysis`, 2026):
- Header is `FlightRecorder.CSV_HEADER` for current files; **older files have fewer columns** (no
  `event`, no `ml_*`). Build the reading list from the file's own header.
- **Time**: `Zulu_Time` is the engine monitor's Zulu time, usually 12-hour (`3:23:05 PM`); older files
  can be 24-hour (`19:58:48`, e.g. `20260130_KLKR-KUZA_merged.csv`). Accept both; use `Zulu_Time`
  only (`time_z` can disagree by minutes in older files). The `date` column comes from the tablet clock,
  so near 00:00Z it can be a day off from `Zulu_Time`: apply the same ±12 h jump correction as
  `Logbook.mlFromCsv` so a midnight crossing stays in order. A row whose time can't be parsed is
  skipped (some files repeat the header line mid-file).
- **Repeated seconds**: engine data refreshes every 2 s but rows are written at 1 Hz, so a second is
  often written twice (`20261114_KLKR-KSVH.csv`: 3,755 rows, 1,878 seconds). **Keep the first row per
  `Zulu_Time`**, as the analysis scripts and `Logbook.mlFromCsv` do; checklist marks (`event`) are
  written on the first row of a new second (`flight-recorder.js`). The repeats are not always
  identical (GPS/ML columns change while engine data is frozen); the first row wins.
- **Size**: typical 1,500–3,800 rows; the longest so far ~10,700 rows (`20261022_KLKR-KORL.csv`).
  Must stay responsive to at least 4 h (14,400 s).
- **Plottable readings**: every numeric column. Not plottable: `Zulu_Time`, `date`, `time_z`,
  `Operating_Condition`, `ml_phase`, `event`, any column with no numeric value in the file, and any
  column that is 0 in every row (e.g. `Thermalcouple` on some files).
- **Zeros are drawn as recorded (Dana).** The recorder writes `0` (not blank) for a missing reading
  (`flight-recorder.js` `d.EGT1||0` etc.), so a probe dropout shows as a line to 0, as it does on the
  computer, and a cylinder that really reads 0 stays visible. Only blank or non-numeric cells are
  gaps (the line breaks).
- Picker groups **(call)**: Engine temps (EGT/CHT/Oil Temp/Carb Temp/spreads/Max EGT), Engine
  (RPM, MP, Fuel Flow, Percent power…), Pressures (Oil, Fuel), Electrical (Volts, Amps), Fuel,
  GPS (altitude, speed, course…), ML (`ml_score`, `ml_anomaly`), Other (anything else).

## How it is built

- New classic script `web/cockpit/flight-plots.js` (class `FlightPlots`), loaded from `index.html`
  like the other cockpit pages, opened from `tab-bar.js` (MORE) and `logbook.js`.
- **Pure, unit-tested parts** (no DOM): `parseCsv(text)` → `{ times: number[] (ms, sorted, one per
  second), columns: { name: Float64Array (NaN = gap) }, plottable: string[] }`; time-range maths
  (`zoom(range, factor, centerMs, bounds)`, `pan(range, deltaMs, bounds)`, clamping, 30 s minimum);
  layout validation/persistence (localStorage, unknown readings dropped, at most 4 charts);
  value-at-time lookup for the readout.
- **Charts**: Chart.js `line`, `animation: false`, `parsing: false` with `{x, y}` points,
  `pointRadius: 0`, `spanGaps: false`, the built-in `decimation` plugin (min-max) so long flights
  stay fast; **linear x axis in ms with ticks formatted HH:MM Z** (the bundled Chart.js has no date
  adapter, so no `time` scale). Two y axes per chart (`yLeft`, `yRight`), each hidden when empty.
  One shared `{min, max}` range: every gesture/button updates it and calls `chart.update('none')`
  on every chart. Chart.js's own tooltips are off; the readout is FlyTab's.
- Touch targets ≥ the glove size (`var(--touch-min, 56px)`), as everywhere in FlyTab.
- Closing the page destroys the charts (`chart.destroy()`) and drops the parsed data.
- **Version** bump in `web/app.js`; **user manual** (`docs/user-manual.md`) gets a "Flight Data"
  section in the same change.
- **Tests**: vitest for the pure parts with hand-derived expectations, including a real CSV
  excerpt with repeated seconds, an older header without `event`/`ml_*`, a midnight crossing, blank
  cells, and a malicious column name (`<img onerror>`) shown as text. DOM-level tests for: synced
  range across 4 charts, layout saved/restored, logbook button only with a valid `csvFilename`.

## Left to the builder

- Exact palette, line widths, legend placement, chart height split (equal heights is fine).
- Gesture tuning (pinch sensitivity, drag threshold vs tap), zoom step for +/– (×2 is fine).
- Decimation threshold and sample count.
- Whether the picker is a sheet or a dropdown, within the glove-size rule.
