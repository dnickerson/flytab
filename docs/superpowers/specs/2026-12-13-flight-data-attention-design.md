# Flight Data: show what needs attention

Date: 2026-12-13. Builds on `2026-12-08-flight-data-plots-design.md` (PR #221, branch
`feat/flight-data-plots`, v13.34). Decisions marked **(Dana)** are theirs; **(call)** are the
designer's and can be changed.

## Why

The plots exist to **point Dana at stretches of a flight that deserve a look, from relative trends,
not from reading numbers (Dana)**. Today the page plots raw values, so finding something means
scanning every trace by eye.

"Deserves a look" means **different from this engine's normal (Dana)**. Dana's rule: cylinder
temperatures react to what the pilot sets (MP, RPM, altitude); all cylinders should move together,
and with the settings steady the CHTs and EGTs should stay steady **(Dana)**. Added **(call)**:
mixture (fuel flow) is a setting too; outside air and airspeed change cooling; CHT takes minutes to
settle after a change.

Engine changes are logged, but **the normal is not reset at a change: Dana wants to see a change in
performance after maintenance (Dana)**.

Primarily a ground tool, mostly used in landscape (1385 × 866 CSS px on the TB520FU); it needn't
match the cockpit instrument fonts **(Dana, 2026-12-10)**.

## Goals, non-goals, anti-goals

- **Goals**
  1. A learned *normal* for each CHT and EGT, from all of this engine's recorded flights.
  2. **One flight:** each cylinder can be shown as its difference from normal, with an overview
     strip marking where something stands out.
  3. **Across flights:** one point per flight per cylinder over time, with maintenance changes drawn
     as vertical lines, so a step after a change is visible.
  4. A **maintenance log** on the tablet.
  5. Dana's earlier list items:
     - a sortable flight list (date, airports) that doesn't waste space
     - a less cluttered page: the look Dana approved on 12-13 (below)
     - less visual noise
- **Non-goals:** use in flight; changing the in-flight ML badge or its model (retraining is an
  `~/engine_analysis` job); diagnosing causes. The page points; the pilot and the A&P decide.
- **Anti-goals** (failure even if it works):
  - **Marks everywhere.** If a normal flight gets many marks, Dana will stop looking, as happened
    with the in-flight `ML:ALERT` badge (see `2026-12-08-ml-alert-usable-design.md`).
  - **A second % power that disagrees with the D-180.** Dana reads % power on the D-180 screen. The
    recorded `Final_Percent_Power` and `Operating_Condition` are the Pi's own estimate
    (`engine_monitor.py`: RPM/2700 × MP/29, no altitude or temperature term; RICH/PEAK/LEAN from fuel
    flow against that estimate, never from EGT). Neither is used by the model or the new views. They
    stay pickable as raw readings, as today.
  - **Work while flying.** Nothing runs until Flight Data is opened (as in the 12-08 spec).

## Approaches (Dana picked A)

- **A. The tablet learns the normal itself. Chosen.** FlyTab reads every recording, keeps a small
  summary of each, and refits the normal when new recordings appear.
  - For: self-contained and offline.
  - Against: the most app code; the fit must be checked in JS.
- **B. Learned on the PC** (`~/engine_analysis`, Python), shipped to the tablet as a settings file
  like `phase_spec.json`.
  - For: a fixed reference; checked with the analysis tools.
  - Against: updating the normal is a manual step, and the work spans two repos.
- **C. Retrain the in-flight ML autoencoder** with MP and altitude and record per-feature errors.
  - Against: it gives one score, not "°F from normal" per cylinder, so it can't draw either view, and
    only future flights would have it.

**ML in the display (call):** the learned normal *is* the ML here, in °F. The recorded `ml_score` /
`ml_anomaly` are not used for marks:
- scores before 2026-12-08 came from a drifted threshold and an oil-pressure sender fault (12-07:
  99 % of cruise flagged)
- they say *when*, not *which* cylinder

`ml_score` stays pickable as a raw reading.

## The normal

### Inputs and outputs (call; checked on real data, below)

- **Outputs**, one model each: `CHT 1`–`CHT 4`, `EGT 1`–`EGT 4` (°F, CSV column names).
- **Inputs**, from the same row's CSV columns, each a trailing average over the last **60 s**:
  - `MP` (inHg), `RPM`, `Fuel Flow` (gph)
  - `altitude_ft` (GPS)
  - `Carb Temp` (°F): the only outside-air stand-in; the recordings have no OAT column (`Thermalcouple`
    reads −111 to −71, `GP 2`/`GP 3` are text)
  - `speed_kts` (GPS ground speed): there is no airspeed column
- Plus **300 s** trailing averages of `MP`, `Fuel Flow` and `speed_kts`, for CHT lag.
- Plus the squares of the six 60 s inputs.
- Plus the Pi's mixture state (ruling R19, 2026-12-13): the 60 s trailing averages of LEAN (1 on a row whose
  `Operating_Condition` is `LEAN`, 0 on `PEAK` or `RICH`) and of RICH (1 on `RICH`, 0 on `LEAN` or `PEAK`), not
  centred or squared. A blank or any other cell is missing, like MP 0; a recording without the column has no
  qualifying rows. The Pi sets the state from smoothed fuel flow against the best-power and best-economy flows
  expected at that RPM × MP. In the evidence fit behind R19 (a rough per-row fit on 80,849 airborne-at-power
  rows of 62 flights, not the shipped model) it cut the per-row EGT residual SD from about 27 °F to about 22 °F.
  The shipped model (Task 12, measured on the recordings) gains less: per-row EGT 1–4 residual SD
  28.5 / 27.7 / 27.0 / 26.5 → 27.2 / 26.1 / 25.6 / 25.9 °F, and the 60 s spread (sd60) 24.5 / 23.8 / 23.0 / 21.4
  → 22.7 / 21.3 / 20.9 / 20.5 °F.
- Model: ordinary least squares with an intercept (18 terms since R19: the intercept, the 6 + 3 averages, the 6 squares
  and the 2 mixture-state averages; 16 before R19, corrected from "17" on 2026-12-13). The outputs fitted are the **raw**
  CHT/EGT readings of each row (not averaged).
- **Trailing averages** need at least half their window: at least 30 rows in the last 60 s and 150 in
  the last 300 s at one row per second; for 0.5 Hz recordings (before late November 2026) half the window is 15 and 75 rows: the count is half the window divided by the file's median row step (ruling R7, 2026-12-13). Otherwise the row doesn't qualify. Averages never span files.
- **Qualifying rows:** first row per `Zulu_Time` second (as `FlightPlotsData.parseCsv` already keeps);
  `speed_kts` > 70, `RPM` > 1800; every input and the output finite; inputs averaged only over rows of
  the same file.
- Ground-only files (max `speed_kts` < 60) contribute nothing. That keeps the cowl-off ground runs
  (11-29, probably 11-01 and 11-13) out without a list.
- A row with a 0 in **any** CHT or EGT (probe dropout; `0` is written for a missing value) is left out
  of all eight fits. One row set means one `XᵀX` per file.

### Radio-transmit MP filter (call)

Keying the radio raises the MP reading 2–4 inHg for 4–6 s while RPM, fuel flow and EGT don't move
(`~/engine_analysis/CLAUDE.md`, "Known data artifacts").
- **Rule:** before averaging, an MP rise of ≥ 1.5 inHg that returns within 8 s, with `RPM` within
  ±20 and `Fuel Flow` within ±0.5 of the pre-rise row, is replaced by the pre-rise MP.
- The raw MP plot is not changed.
- **GPS altitude glitches (call):** a one-sample drop of `altitude_ft` to near 0 (seen in
  `20261022_KLKR-KORL` near 14:07Z, 8,000 ft → 0 → 8,000 ft) is treated as a gap before averaging.
  Rule: a change of > 2,000 ft from the previous row that reverses within 4 s. **Revised 2026-12-13 (ruling R8):** the real
  glitch lasts 8 s and reads speed ≈ 0 too, so the window is 15 s and both altitude and speed are treated as gaps in those rows.
  `MP` and `Fuel Flow` readings of 0 are missing values (ruling R9).

### Which flights (Dana + call)

- **All recordings** feed the normal, including the one being viewed **(call: one flight among ~50
  airborne ones moves the fit little)**. Not reset at maintenance **(Dana)**.
- **Duplicates (call):** the folder holds byte-identical copies, `YYYYMMDD_HHMMZ.csv` plus the
  route-named copy (14 pairs in the `~/engine_analysis` copy, e.g. `20260410_1347Z` =
  `20260410_KLKR-KAFP`).
  - Two files with the same size, the same first `date` + `Zulu_Time` and the same last `Zulu_Time`
    are one recording.
  - The route-named one is listed and used; the other is hidden from the list and the fit.
  - `_2`, `_3`… files and `_merged` files are separate recordings unless they match by that rule.
- With an all-flights fit, a lasting step after a change still shows in the across-flights view as a
  step, split above and below zero.

### Measured (2026-12-11, 47 airborne flights 2026-03-22 → 12-07, numpy, same features)

Fit on the 37 oldest, tested on the newest 10. Route-named files over 300 kB only, which had no
duplicates.
- This was an ad-hoc check, not the spec:
  - all rows, every 5th kept, repeated seconds not removed
  - partial windows allowed
  - fitted raw outputs
- Treat these numbers as **targets within ±2 °F** (spreads) and **±3 °F** (the Nov/Dec step). The
  parity fixture (Tests) is the exact reference.

- **Typical spread** (one standard deviation) on the fitted flights: CHT 7–10 °F, EGT 25–26 °F.
  CHT is tight enough to show a cylinder drifting. EGT is better judged cylinder against cylinder.
- **All four CHTs ran +10 to +20 °F above the March–October normal from early November**, and
  +15 to +22 °F on every flight from 11-30.
  - Cause unknown: season (carb temp is a weak OAT stand-in), the ignition work, or leaning.
  - It is the kind of step the across-flights view must show.
  - Builder: reproduce these numbers in the JS fit (see Tests).

### Storage and refit (call)

- Each recording is reduced once to:
  - **normal-equation sums** `XᵀX` (16×16), `XᵀY` (16×8), `ΣX`, `ΣY`, `n` over all qualifying rows,
    plus the same sums over its **cruise** rows (below)
  - a **reduced series** for marks: qualifying rows every 10 s, with the 16 features and the 8
    outputs. A 3 h flight is about 1,000 rows.
  - a **limits series** for limit marks (ruling R16, Dana 2026-12-13): rows with GPS speed > 70 kt
    (glitch rows masked, as for the features) and RPM > 1800, at least 10 s apart, each with the
    60 s trailing means of CHT 1–4, EGT 1–4, oil temp and oil pressure. Each mean uses only that
    reading's own valid values (finite; CHT and EGT also non-zero) over rows in the limits set
    (R18: takeoff roll, taxi and idle descent never enter it), with the same half-window minimum
    count, and is NaN otherwise; a row whose means are all NaN is skipped before the 10 s spacing
    (R18). It does not depend on MP, fuel flow, altitude or carb
    temp, so a missing or zero unrelated reading can no longer hide a limit exceedance; a missing
    reading drops only its own mark.
- Stored in a **new IndexedDB database `flytab-flight-normal`** (store `recordings`), keyed by file
  name + `size_bytes` + `modified_ms` from `/flights/list`.
  - Not localStorage: about 11 KB of sums plus the series per file is too much for 150+ files.
  - Not the existing `flypi-flights` database: a version bump there risks the logbook.
  - A changed or new file is re-read; a deleted one is dropped. Bump the database version if the
    features change.
- **Refit** = sum the cached matrices and solve (16×16, Cholesky or Gaussian elimination with
  partial pivoting): milliseconds.
- A flight's mean difference from normal = `ΣY/n − (ΣX/n)·B`, exactly, for a linear model. So the
  across-flights view needs no file reads after the cache is built.
- **First build** reads every recording: 153 on the tablet on 12-10; the 50 largest are 33 MB.
  - It runs only while Flight Data is open, with progress ("Learning normal: 42 of 153"), and stops
    if the page is closed.
  - Expect well under a minute: one 10,700-row file parses and draws in ~174 ms on the tablet.
    Builder: measure on the tablet.

**Cruise rows (call):** `speed_kts` > 100, `RPM` 2200–2500, and altitude change < 300 ft over the
trailing 120 s, **for every file**.
- `ml_phase` is not used for this: it is blank in some files (e.g. `20261018_*`, `20260823_1355Z`),
  and its taxonomy changed in July 2026 (8 → 12 phases). Using it could draw a false step in the
  across-flights view.
- The overview strip's phase bands use `ml_phase` only where it has values.

**Too few flights (call):** fewer than 10 airborne flights → no normal; show "Not enough flights yet
to learn normal (N of 10)".

## What the pilot sees

### The look (Dana approved the mockups, 2026-12-13)

Mockups, built from real data: `~/flytab-mockups/flight-data-2026-12-13/flight.png` and `list.png`
(local copies with their HTML sources in `docs/superpowers/specs/assets/2026-12-13-flight-data/`,
git-ignored, and in `~/flytab-private/flight-data-2026-12-13/`: they hold real flight data, which
stays out of the public repo — ruling R17, Dana 2026-12-13).
The HTML sources sit beside them (`flight.html`, `list.html`; Chart.js 4.4.1 from `web/lib`). Build to
these. Dana: "much better for on the ground analysis".

**Visual system (call, shown in the mockups):**
- **Surfaces:** white `#ffffff` page; `#f4f6f8` for the overview strip and the trend panel.
- **Ink and rules:**
  - ink `#15181d`, secondary `#434b57`, muted `#5f6875`
  - rules `#dfe3e8`, grid `#edf0f3`: horizontal hairlines plus faint time lines, no dashes anywhere
- **Lines:** 1.75 px, solid.
- **Cylinder colours** `CHT/EGT 1–4`: `#1b64be` blue, `#d4570f` orange, `#008a6e` teal, `#e05a9e` pink.
  - They replace today's palette, whose cylinder 1 red and cylinder 2 green are ΔE 3.6 apart for
    deuteranopes.
  - The new four pass the dataviz validator for **all pairs** in light mode (CVD ΔE ≥ 8,
    normal-vision ≥ 15, ≥ 3:1 on white).
  - Red is left out because it means danger in FlyTab.
- **Other readings:** charcoal `#15181d` on the left axis, slate `#7c8796` on the right.
- **Amber** `#f2a600` is only for attention markers, always with the ⚠ icon and text.
- **Type:** Roboto, which is on the tablet; `Inter` in `--font-ui` is not, so Roboto is what renders
  today.
  - Sentence case, no all-caps labels; tabular figures for values.
  - Sizes: title 24/700, chart names 14/700, legend 14 (value 600), axis ticks 12/500.
  - These depart from the cockpit type rules on purpose: ground tool **(Dana, 2026-12-10)**. Say so in
    a CSS comment.
- **Touch targets:** 48 px buttons in the title bar; segmented controls 30–48 px. Ground tool.
- Dana's 12-13 rules still hold: **solid lines** and **fixed vertical scales**.

### Flight list screen

- **Title bar:** "Flight data", **Maintenance log**, ✕.
- **Trend panel** (top, ~40 % of height, grey panel):
  - title "CHT in cruise, compared with normal" and a one-line explanation
  - legend dots Cyl 1–4, and a **CHT | EGT** segmented control
  - one dot per cylinder per airborne flight (10 px, white ring), the cylinders of one flight offset
    slightly so they don't overlap
  - value = the flight's mean cruise difference from normal; flights with no cruise rows are left out
  - solid black zero line; y-axis ±30 °F (call: widen to fit if a value falls outside)
  - maintenance entries as thin solid vertical lines with right-aligned labels, stepped down a row
    when two are close
  - tap a dot to open that flight
- **Table:** Date (bold `7 Dec` plus muted weekday; year shown when not the current year), Route
  (`KLKR → KLKR`, or "No route in file name"), Duration (`h:mm`), Marks (count; "Ground run" for files
  that never reach 60 kt).
  - 52 px rows; no file size.
  - Sort by tapping a header (Date default, newest first; Route; Duration). A second tap reverses.
    Remembered in localStorage `flytab_plot_list_sort`.
  - **Same-day ties sort by first `Zulu_Time`**, not by name: the mockup sorted by name and got the
    three 14 Nov flights out of order.
- Names are parsed with `^(\d{8})_([A-Z0-9]+)-([A-Z0-9]+)(?:_(\d+))?\.csv$`. What's listed is
  unchanged (`RECORDING_RE`, no `*_traffic.csv`, not the file being recorded, duplicates hidden).

### One flight

- **Title bar:**
  - **‹ Flights**
  - the route large, then date, `HH:MM–HH:MMZ` and duration as spaced groups (no dot separators)
  - a grouped zoom control **− | + | Whole flight** (replaces Back/+/−/Reset)
  - **Edit charts**, ✕
- **Overview strip** (~78 px, under the title bar), the page's one bold element:
  - the whole flight: phase bands (`ml_phase` runs, flicker under 3 min merged; neutral greys, labels
    in sentence case)
  - an altitude silhouette
  - start and end times
  - attention markers (⚠ plus a short text)
  - the **zoomed window** as a black frame with the outside veiled
  - tap a marker → zoom to it (±5 min); drag the frame to pan
  - It replaces the "attention strip" idea, and is shown even before a normal exists (phases and
    altitude need none).
- **Charts ("lanes"):** each has a one-line header:
  - the chart's name ("CHT °F", "EGT °F", "Power", "Flight"; a custom chart is named after its
    readings)
  - its **legend keys** (line swatch, short name, **value at the cursor**, unit; right-axis readings
    say "right")
  - the **Actual | vs normal** switch on charts holding CHTs or EGTs
- **The legend keys are the readout:** tapping a chart places a vertical cursor on all charts, and the
  keys show the values there. The separate readout line goes away, and the out-of-time-order note
  moves under the title.
  - Before the first tap, the keys show names only.
- **Removable chips go away.** **Edit charts** switches every header into edit mode, with the current
  chip editing (✕ on each reading, **+** per axis, remove chart, + Add chart). **Done** leaves it.
- **Attention findings** are also shaded (amber at 13 % opacity) across every chart.
- Time labels only under the bottom chart; y-axis labels 58 px wide on both sides so the charts line
  up.
- ***vs normal*** replaces each CHT/EGT on that chart with its difference from normal (raw reading
  minus expected), averaged over the trailing 60 s, with a zero line.
  - **Rows that don't qualify** (taxi, run-up, below 70 kt or 1800 RPM, short windows) are **gaps**,
    because the model is only fitted on airborne rows.
  - The key value reads e.g. "Cyl 3 +14°"; on a row that doesn't qualify, "no normal here".
  - Default when a normal exists: CHT and EGT charts in *vs normal*.
- **Noise (call, not in the mockup):** *Actual* lines are a 30 s trailing average by default, with a
  **Raw** switch in Edit charts. Legend values are always the recorded value.

### Attention marks (call: rules and numbers to be tuned on all recorded flights before merge)

Rules 1 and 2 are computed for airborne qualifying rows only (the reduced series); rule 3 on the
limits series (R16). A finding needs its condition held **≥ 120 s**, which
covers settling after a power change. Overlapping findings of the same kind merge.

1. **Cylinder off normal:**
   - CHT: |difference from normal| > 2.5 × that output's typical spread, ≈ 20 °F. The spread is the
     SD of the **60 s-averaged** residual over all qualifying rows, the same quantity that is drawn,
     not the per-row residual SD.
   - EGT: same rule, but only if the cylinder also differs from the other three (rule 2). With
     ~25 °F spread and mixture moving all four together, all-four EGT offsets alone don't mark.
2. **Cylinder pulling away:** a cylinder's difference minus the mean difference of the other three
   exceeds 15 °F (CHT) or 50 °F (EGT).
3. **Limit:** CHT, EGT, oil temp or oil pressure at caution or danger, by `EngineLimits.limits()`
   (`web/shared/engine-limits.js`, the ENG page's rules), on the limits series (R16): every
   airborne row at power, whatever the other sensors read.
   - Carb temp is not marked: carb-ice range covers most flights.
   - Oil pressure caution is marked; Dana knows its sender reads high since 10-02.
4. **Pilot marks:** `event` column (`runup_start`/`runup_end`, `mag_L`/`mag_R`/`mag_BOTH`) as small
   neutral ticks, not counted in Marks.

**When marks are computed (call):**
- Marks for every recording are computed from the cached reduced series (no CSV re-read).
- They are computed after the first build, and again after every refit (new or changed recordings)
  while the page is open. That takes seconds, not a re-read of every file.
- Counts are stored with an id of the normal they came from. Until the recount finishes, the list shows
  the previous counts, greyed.

**Acceptance before merge:** run the mark rules over every recording (a node script in `tools/`), and
give Dana a table of marks per flight with times. Dana judges whether the marks are worth looking at.
Thresholds are tuned until they are.

### Maintenance log (call)

- localStorage `flytab_maintenance_log`: `[{ date: 'YYYY-MM-DD', text: string }]`, max 200
  entries, text ≤ 80 chars, shown with `textContent` only.
- Opened from **[Maintenance]** on the list screen: list, add, edit, delete.
- **Seeded once** (only when the key is absent) from `web/aircraft-config.json` →
  `maintenance_log`, with the entries already recorded in `~/engine_analysis/CLAUDE.md`:
  - 2026-09-20 Oil change, Phillips 20W-50 + CamGuard
  - late Sept: boost pump replaced and tunnel fuel-line insulation removed. Exact date unknown; use
    2026-09-30, text says "late Sept".
  - 2026-11-01 Bottom plugs cleaned/regapped
  - 2026-11-14 Bottom plugs → NGK BR8EIX
  - 2026-11-29 SureFly reinstalled after bench test; plug leads cut off and re-terminated
    (installed incorrectly before). Date assumed from the engine_analysis notes.
- `localStorage` keys use the `flytab_` prefix, never `flypi_` (CLAUDE.md).

## Answered (Dana, 2026-12-13)

1. **Automatic zoom:** no automatic fitting of the vertical scale. Zooming and panning change only the
   time scale; every y axis stays fixed to its readings' whole-flight range. Built in v13.36
   (`FlightPlotsData.extent` → `suggestedMin/Max`). This applies to the *vs normal* charts too.
   Tapping an attention marker to zoom there stays in the design.
2. **Plug leads, 11-29:** the existing leads were cut off and re-terminated (installed incorrectly
   before). No new harness. The 11-29 date is assumed from the engine_analysis notes.

## Tests

- **Parity fixture.** A Python script in `tools/` fits the normal on 4 small real CSV excerpts with
  numpy and writes the coefficients and residual SDs to a JSON fixture. The JS fit must match within
  1e-6 relative. Same pattern as `tests/sticky-valve-parity/`, except that the excerpts and
  `expected.json` are Dana's real flights and stay local (ruling R17): `tests/flight-normal-parity/fixtures/`
  is git-ignored (copy in `~/flytab-private/flight-data-2026-12-13/parity-fixtures/`), and the parity
  test skips, saying so, when the fixtures are absent.
- **Unit tests:**
  - trailing averages over gaps and file starts
  - MP radio filter: a 5 s +3 inHg spike is removed; a real throttle step is kept
  - qualifying-row filter
  - cache keying and invalidation
  - mean-difference identity: `ΣY/n − (ΣX/n)·B` equals the mean of the row residuals
  - name parsing and sorting, including "(no route)"
  - mark rules on synthetic series: held 119 s gives no mark, 120 s gives one
  - maintenance-log validation, plus escaping of hostile text and file names
- **On the tablet (landscape):**
  - first build time and progress
  - trend view with the maintenance lines
  - overview-strip tap-to-zoom and drag-to-pan; legend values at the cursor; Edit charts mode
  - *vs normal* toggle, list sort
- **Real-data check:** the Nov/Dec CHT step and the CHT 2 cruise offset change from about −10 °F to
  −3 °F from 12-03 (engine_analysis memory) both visible in the trend view.

## Left to the builder

- Exact colours and sizes within FlyTab tokens; strip marker shapes; the maintenance editor's form.
- Splitting `flight-plots.js` (now 631 lines) into modules, e.g. `flight-normal.js` for the model
  and cache, `flight-attention.js` for marks.
- Linear-solve method, provided parity holds.
- Version bumps and the user manual (both copies) in the same commits, as CLAUDE.md requires.
