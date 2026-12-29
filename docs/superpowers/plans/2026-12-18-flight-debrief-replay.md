# Flight Debrief Replay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replay a recorded flight on the live FlyTab map from the Flight Data one-flight view, with one shared moment between the Map view and the engine charts, and no effect on FlyTab in flight.

**Architecture:** A pure data module (`FlightReplayData`) turns the already-parsed flight into track segments and per-moment values. `CockpitMap` gains a small debrief API (one hold flag, save/restore, a fail-safe it owns). A controller (`FlightReplay`) owns the replay layer, the playback bar and the timer on the live map. `FlightPlots` adds the Map / Engine switch and the shared moment.

**Tech Stack:** vanilla JS classic scripts (no bundler), Leaflet (vendored), vitest + jsdom; tests load scripts with `new Function(readFileSync(f) + '\nreturn Name;')()`.

**Spec:** `docs/superpowers/specs/2026-12-18-flight-debrief-replay-design.md` (approved by Dana 2026-12-18).

## Global Constraints

- FlyTab must be bulletproof for flights: the replay never calls `StratuxClient`, `GpsSource`, `EngineClient`, the flight recorder (except the read-only `isOnHomeStratux()` / `recording`), logbook, fuel, sticky-valve, Engine ML, alerts, route table or any live layer.
- Contact with the live map is exactly: add/remove one replay layer group; the debrief hold; the fail-safe inside `CockpitMap`; save/restore of centre, zoom, `_autoPan`, `_followHold`. Nothing else in `map.js` changes.
- Guard thresholds: `CockpitMap.DEBRIEF_GS_KT = 10`, `CockpitMap.DEBRIEF_GS_FRESH_MS = 5000`; home / backup Stratux ground speed ignored (same rule as the recorder).
- Track breaks: `FlightPlotsData.GAP_MS` (5000 ms) between rows; lat/lon not finite or both 0; frozen position = lat/lon unchanged for more than 5000 ms while `speed_kts` > 30; a jump implying more than 400 kt between consecutive rows.
- Speeds `[1, 4, 16, 60]`; remembered in localStorage key `flytab_replay_speed` (never a `flypi_*` key).
- Copy (exact): switch buttons `Map` / `Engine`; disabled reasons `No GPS position in this recording`, `Not available during a flight`; marker label `REPLAY`; bar during a break `No GPS position`; button `Follow replay`.
- Offline only. Light theme; Flight Data's `--fp-*` tokens and ground-tool type scale; touch targets as on the Flight Data page; DOM buttons with `wireTap` (no Leaflet click handlers).
- Real flight data never committed (public repo): tests use synthetic CSV / data.
- Edit `docs/user-manual.md` only; `web/user-manual.md` is a build artifact (`build.sh`) and is committed after the build. Bump `FLYTAB_VERSION` in `web/app.js` (check main's current version first; v13.60 at plan time) and run `bash build.sh`. Never commit `android/capacitor.settings.gradle` from the worktree.

## Review Focus

1. A recording that starts (`flightsync:started`) or a live ground speed ≥ 10 kt while the Map view is open: the debrief must close and the live map follow own-ship again — test in Task 2 and Task 4.
2. Leaving the debrief by any route (✕, ‹ Flights, opening another flight, any tab-bar tap via `hide()`, logbook closed underneath) while playing: no timer, layer or hidden page left behind — test in Task 4.
3. The tablet going off screen and back while the debrief is open: `_onScreenChange` must not re-centre on own-ship — test in Task 2.
4. A recording whose position stops partway (Stratux dropout → frozen position) or starts without a fix: track breaks there, the marker shows greyed with `No GPS position` — test in Task 1 and Task 3.
5. A 3-hour flight (~11,000 rows): the drawn track is decimated, and switching Map ↔ Engine repeatedly does not re-parse the file or stack layers — test in Task 3 and Task 4.

---

### Task 1: FlightReplayData — track and moment values

**Files:**
- Create: `web/cockpit/flight-replay-data.js`
- Test: `tests/cockpit/flight-replay-data.test.js`

**Interfaces:**
- Consumes: the `FlightPlotsData.parseCsv` result `data = { times: number[] (ms, increasing), columns: {[name]: Float64Array (NaN = blank)}, ... }`; `FlightPlotsData.GAP_MS`, `FlightPlotsData.indexAt(times, ms)`, `FlightPlotsData.formatZulu(ms)`.
- Produces (all static on `class FlightReplayData`):
  - `FROZEN_MS = 5000`, `FROZEN_MIN_KT = 30`, `MAX_JUMP_KT = 400`, `MAX_DRAW_POINTS = 3000`.
  - `track(data) -> { segments: number[][] }` — each segment is an increasing list of row indices with a usable position; consecutive segments are separated by a break (rules in Global Constraints). Rows inside a frozen stretch after its first 5000 ms are excluded (the first row of the stretch stays).
  - `hasPosition(data) -> boolean` — at least one segment with ≥ 2 rows.
  - `decimate(segment: number[], max: number) -> number[]` — keeps first and last, evenly strided, length ≤ max.
  - `positionAt(data, trackObj, ms) -> { idx, lat, lon, course, noFix }` — `idx` = `indexAt(times, ms)`; if `idx` is in a segment, its position (`noFix: false`); otherwise the last segment row before `ms` with `noFix: true` (or the first segment row if none before).
  - `advance(data, ms, wallMs, speed) -> { ms, ended }` — `ms + wallMs * speed`; if that lands between two rows more than `GAP_MS` apart, it moves to the later row's time (a gap is crossed, not waited out); clamped to the last row with `ended: true`.
  - `barValues(data, idx) -> { zulu: string, altFt, gsKt, rpm, mp, ff, maxCht: { value, cyl } }` — numbers or `null` when blank/missing column; `maxCht` over `CHT 1`..`CHT 4`, `cyl` 1–4.

- [ ] **Step 1: Write the failing tests** — build synthetic `data` objects directly (helper `mk(rows)` where each row is `{ t, lat, lon, gs, course, alt }`), and assert:
  - `track` breaks at a 6000 ms gap, at a blank lat, at lat=0&lon=0; a jump of 0.2° lat in 1 s (≈ 720 kt) splits; 8 s of identical lat/lon at `speed_kts` 120 keeps the first 5 s and breaks; 8 s of identical lat/lon at `speed_kts` 0 (on the ramp) does not break.
  - `hasPosition` false for a file with no lat/lon column and for one with a single position row.
  - `decimate` of 11,000 indices to 3000 keeps index 0 and 10,999 and has length ≤ 3000; a segment shorter than max is returned unchanged.
  - `positionAt` inside a segment → `noFix: false`; inside a frozen break → last good row, `noFix: true`.
  - `advance`: 1 s wall at 16× moves 16 000 ms; landing in a 60 s gap jumps to the row after it; past the end returns last row time and `ended: true`.
  - `barValues`: `maxCht` picks the highest of four CHTs and its cylinder; a missing `Fuel Flow` column gives `ff: null`.
- [ ] **Step 2: Run** `npx vitest run tests/cockpit/flight-replay-data.test.js` — expected FAIL (FlightReplayData not defined).
- [ ] **Step 3: Implement** `web/cockpit/flight-replay-data.js` (pure, no DOM, no Leaflet). Load `flight-plots-data.js` first in the test the same way the Flight Data tests do.
- [ ] **Step 4: Run** the test file — expected PASS; then `npm test` — expected all pass.
- [ ] **Step 5: Commit** `feat(debrief): FlightReplayData — track segments, moment, playback step`.

### Task 2: CockpitMap debrief hold and fail-safe

**Files:**
- Modify: `web/cockpit/map.js` (constructor fields; `_updateOwnship` ~1103; follow condition ~1149; first-fix pan ~1146; `_holdFollow` ~1426; `_onScreenChange` ~1479; auto-pan button ~2000)
- Modify: `web/cockpit/flight-recorder.js` (`_onHomeStratux` ~1083)
- Test: `tests/cockpit/map-debrief.test.js` (harness like `tests/cockpit/map-follow.test.js`: `Object.create(CockpitMap.prototype)` + fake map)

**Interfaces:**
- Produces on `CockpitMap`:
  - `static DEBRIEF_GS_KT = 10`, `static DEBRIEF_GS_FRESH_MS = 5000`.
  - `debriefBlocked() -> null | 'flight'` — `'flight'` when `window.app?.flightRecorder?.recording` or `Date.now() - this._lastFastGsAt < DEBRIEF_GS_FRESH_MS`.
  - `beginDebrief(onAbort: () => void) -> boolean` — false if `debriefBlocked()`; else saves `{ center, zoom, autoPan: this._autoPan, followHold: this._followHold }`, sets `this._debriefHold = true`, hides `this._autoPanBtn`, stores `onAbort`. Calling it again while active returns true without re-saving.
  - `endDebrief() -> void` — idempotent; clears `_debriefHold`, restores `_autoPan`, `_followHold`, the button, centre/zoom (`setView`, no animation); then if `_autoPan && !_followHold` and own-ship is shown, pans to own-ship. Every step runs even if an earlier one throws. Never writes `Settings.autoPan`.
  - `isDebriefing() -> boolean`.
- Fail-safe (inside `CockpitMap`): at the top of `_updateOwnship(sit)` (before the fix check), when `Number.isFinite(sit?.ground_speed) && sit.ground_speed >= DEBRIEF_GS_KT` and not `window.app?.flightRecorder?.isOnHomeStratux?.()`, set `this._lastFastGsAt = Date.now()`; if debriefing, call `_abortDebrief()`. A `window` listener for `flightsync:started` also calls `_abortDebrief()`. `_abortDebrief()` = `endDebrief()` then the stored `onAbort` (in try/catch, called once).
- While `_debriefHold`: the follow branch, the first-fix pan, `_firstPanPending` and `_onScreenChange` do not pan; `_holdFollow()` returns without change.
- Produces on `FlightRecorder`: `isOnHomeStratux() -> boolean` — the condition of `_onHomeStratux()` without its `_homeLogged` side effect; `_onHomeStratux()` calls it and keeps its logging behaviour.

- [ ] **Step 1: Write the failing tests**:
  - begin → a situation at 0 kt with a fix does not call `panTo`; a two-finger `_holdFollow()` leaves `_followHold` unchanged; end restores `_autoPan`/`_followHold` exactly for each of the four combinations (true/false × true/false) and calls `setView` with the saved centre/zoom; `Settings.autoPan` setter never called.
  - fail-safe: situation `ground_speed: 12` while debriefing → `isDebriefing()` false and `onAbort` called once; same with `isOnHomeStratux` returning true → still debriefing; `flightsync:started` event → aborted.
  - guard: `beginDebrief` returns false with `recording: true`, and within 5000 ms of a 12 kt situation (fake timers), true after 5001 ms.
  - `_onScreenChange({ onScreen: true })` while debriefing → no `panTo`.
  - `endDebrief()` twice → second call does nothing; with `setView` throwing → `_debriefHold` still false and the button restored.
  - recorder: `isOnHomeStratux()` matches `_onHomeStratux()` for on/off cases and does not change `_homeLogged`.
- [ ] **Step 2: Run** `npx vitest run tests/cockpit/map-debrief.test.js` — expected FAIL.
- [ ] **Step 3: Implement** the API and the conditions above. Keep the pilot's `_followHold` logic untouched outside the `_debriefHold` checks. Remove the `flightsync:started` listener in the map's existing destroy path if it has one.
- [ ] **Step 4: Run** the new test plus `tests/cockpit/map-follow.test.js`, `offscreen-work.test.js`, `map-pilot-move-and-leg.test.js`, then `npm test` — expected all pass.
- [ ] **Step 5: Commit** `feat(debrief): map debrief hold with its own fail-safe; recorder isOnHomeStratux()`.

### Task 3: FlightReplay — replay layer, playback bar, timer

**Files:**
- Create: `web/cockpit/flight-replay.js`
- Modify: `web/style.css` (append a `.fr-bar` block next to the Flight Data block; `--fp-*` tokens), `web/index.html` (load `flight-replay-data.js` and `flight-replay.js` after `flight-plots-overview.js`, before `flight-plots.js`)
- Test: `tests/cockpit/flight-replay.test.js` (fake `L` like `traffic-render.test.js`: `layerGroup`, `polyline`, `marker`, `divIcon`; fake `cockpitMap` with the Task 2 API and a fake Leaflet `map`)

**Interfaces:**
- Consumes: Task 1 `FlightReplayData`; Task 2 `cockpitMap.beginDebrief/endDebrief/debriefBlocked`; `wireTap`.
- Produces `class FlightReplay`:
  - `static SPEEDS = [1, 4, 16, 60]`, `static SPEED_KEY = 'flytab_replay_speed'`, `static TICK_MS = 200`.
  - `constructor(cockpitMap)`.
  - `start({ data, momentMs, onEngine: (ms) => void, onAbort: () => void }) -> boolean` — false (nothing added) if `beginDebrief` refuses; else builds the layer (decimated full track per segment, a stronger "flown" polyline up to the moment, the `REPLAY` marker rotated by `course`), fits the map to the track on the first start for this `data`, shows the bar, paused at `momentMs` (or the first position row when `momentMs` is null).
  - `stop() -> void` — idempotent: stops the timer, removes the layer and the bar, calls `endDebrief()`; every step runs even if one throws.
  - `get momentMs -> number | null`, `seek(ms)`, `play()`, `pause()`, `setSpeed(n)` (only values in `SPEEDS`; saved to `SPEED_KEY`).
  - Bar (DOM, `wireTap`): play/pause, speed buttons, scrubber (`input type=range` over `times[0]..times[last]`), Zulu time, `altFt` ft, `gsKt` kt, RPM, MP, FF, hottest CHT with cylinder, `Engine` button → `onEngine(momentMs)` after `pause()`, and `Follow replay` shown only after a map `dragstart`. During a break the marker is greyed and the bar reads `No GPS position`.
  - While playing with follow on: pan (no animation) when the marker leaves the middle 50% of the map.

- [ ] **Step 1: Write the failing tests**:
  - `start` returns false and adds nothing when `beginDebrief` returns false.
  - after `start`: one layer group added; each drawn polyline has ≤ `MAX_DRAW_POINTS` points for an 11,000-row synthetic flight; marker label text `REPLAY`; `fitBounds` called once; a second `start` with the same `data` after `stop` does not call `fitBounds` again.
  - playback with fake timers: `setSpeed(16)`, `play()`, advance 1000 ms → `momentMs` advanced 16 000 ms; at the end → paused at the last row.
  - `seek` into a frozen break → marker greyed, bar text contains `No GPS position`.
  - `stop()` → no pending timers (`vi.getTimerCount() === 0`), layer removed, bar removed from the DOM, `endDebrief` called; `stop()` again → no throw, `endDebrief` not called twice; with `removeLayer` throwing → bar still removed and `endDebrief` still called.
  - `Engine` button → `onEngine` called with the current `momentMs`, timer stopped.
  - `setSpeed(5)` ignored; `setSpeed(4)` saved under `flytab_replay_speed`.
- [ ] **Step 2: Run** `npx vitest run tests/cockpit/flight-replay.test.js` — expected FAIL.
- [ ] **Step 3: Implement** `flight-replay.js`, the `.fr-bar` CSS (bar over the bottom of the map, above Leaflet attribution; replay colour distinct from own-ship and from the route; greyed marker style), and the two `<script>` tags.
- [ ] **Step 4: Run** the test file, `tests/cockpit/flight-plots-style.test.js` (if it scans new CSS) and `npm test` — expected all pass.
- [ ] **Step 5: Commit** `feat(debrief): FlightReplay — track, REPLAY marker, playback bar on the live map`.

### Task 4: Flight Data Map / Engine switch, shared moment, manual, build

**Files:**
- Modify: `web/cockpit/flight-plots.js` (`_buildDOM` title bar; `open`, `show`, `hide`, `_backToList`; new `_openMap()`, `_showEngine(ms)`, `_endReplay()`)
- Modify: `web/style.css` (`.debrief-away { display: none !important; }`, switch styles)
- Modify: `docs/user-manual.md` (Flight Data section: the Map / Engine switch, playback bar, speeds, follow, the two disabled reasons, that it is closed by any tab tap and by a flight starting)
- Modify: `web/app.js` (`FLYTAB_VERSION`), then `bash build.sh` (updates `android/app/build.gradle` and `web/user-manual.md`)
- Test: `tests/cockpit/flight-debrief.test.js` (page harness like `tests/cockpit/flight-plots-page.test.js`, with `FlightReplay` real and a fake `window.app.cockpitMap`)

**Interfaces:**
- Consumes: Task 1 `FlightReplayData.hasPosition`; Task 3 `FlightReplay`; Task 2 `cockpitMap.debriefBlocked()`; existing `this._data`, `this._readoutT`, `_setReadout(ms)`, `_setRange`, `this._range`, `this._bounds`, `_setMapControlsVisible`.
- Produces on `FlightPlots`:
  - Title bar (plot view only): a `Map` | `Engine` segmented switch (`.fp-view-seg`, buttons `.fp-view-map` / `.fp-view-engine`). `Map` is disabled with its reason shown (title + a short line under the title bar) when `!FlightReplayData.hasPosition(this._data)` → `No GPS position in this recording`, or `window.app.cockpitMap.debriefBlocked()` → `Not available during a flight` (re-checked on each tap).
  - `_openMap()`: creates `this._replay = new FlightReplay(window.app.cockpitMap)` once per page; adds `.debrief-away` to `this._el` and to every other `.logbook-page.visible` (remembered in `this._awayEls`); `_setMapControlsVisible(true)`; `this._replay.start({ data: this._data, momentMs: this._readoutT, onEngine: (ms) => this._showEngine(ms), onAbort: () => this.hide() })`; if `start` returns false, undo the away classes and show the reason.
  - `_showEngine(ms)`: `this._replay.stop()`; remove `.debrief-away` from `this._awayEls` and `this._el`; `_setMapControlsVisible(false)`; `_setReadout(ms)`; if `ms` is outside `this._range`, `_setRange` to the same width centred on `ms`, clamped to `this._bounds`.
  - `_endReplay()`: idempotent; `this._replay?.stop()` and restore the away elements; called first in `hide()`, `show()`, `open()` and `_backToList()`.
  - The logbook path needs nothing more: the logbook page is one of `this._awayEls` and comes back on Engine or close.

- [ ] **Step 1: Write the failing tests**:
  - a flight with positions: tap `Map` → page has `.debrief-away`, `beginDebrief` called with a function, controls visible; tap the bar's `Engine` → page shown, `_readoutT` equals the replay moment, the range contains it with its width unchanged.
  - chart cursor at `t` then `Map` → replay `momentMs === t`.
  - no lat/lon column → `Map` disabled, reason text `No GPS position in this recording`, `beginDebrief` never called.
  - `debriefBlocked()` returning `'flight'` → reason `Not available during a flight`, nothing hidden.
  - a visible `.logbook-page` behind → hidden on `Map`, shown again on `Engine` and after `hide()`.
  - leaving while playing — `hide()`, `_backToList()`, `open(other)`, and the map calling `onAbort` — each leaves zero timers, `endDebrief` called, no `.debrief-away` in the document.
  - `Map` → `Engine` → `Map` five times on an 11,000-row flight → `parseCsv`/fetch called once; at most one replay layer group added at any moment.
- [ ] **Step 2: Run** `npx vitest run tests/cockpit/flight-debrief.test.js` — expected FAIL.
- [ ] **Step 3: Implement** the switch and methods, the CSS, and the manual text in `docs/user-manual.md`.
- [ ] **Step 4: Run** `npm test` — expected all pass (note the count).
- [ ] **Step 5: Bump and build.** Check main's `FLYTAB_VERSION` (`git show main:web/app.js | sed -n 6p`); set this branch's to the next version above it; run `bash build.sh`; confirm the APK name and that `unzip -p <apk> assets/public/cockpit/flight-replay.js | head -1` prints the file header.
- [ ] **Step 6: Commit** code, CSS, `docs/user-manual.md`, `web/user-manual.md`, `web/app.js`, `android/app/build.gradle` (not `android/capacitor.settings.gradle`): `feat(debrief): Map / Engine switch in Flight Data — replay a flight on the map (vX.YY)`.

### Task 5 (controller, not a subagent): tablet check

Requires Dana's tablet on adb and Dana's OK to use it. Install the APK; on the ground with the aircraft Stratux off: open a flight → Map → play at 16×, scrub, drag, Follow replay, Engine and back several times on the KORL ~3 h flight; close by ✕ and by a tab tap; then confirm on the live map: own-ship followed, auto-pan button and two-finger hold as before, Leaflet controls back, an airport tap opens its popup. Screenshots by `adb exec-out screencap` (CDP screenshots render Chart.js blank). Report anything not checked.
