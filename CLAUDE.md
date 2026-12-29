# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

FlyTab is an Android cockpit app for experimental aircraft. It runs as a Capacitor web app (vanilla JavaScript, no framework) and communicates with a Raspberry Pi running a Python engine monitor and an unmodified Stratux ADS-B/GPS receiver.

## There Is No iPad — "FlyPi" and "flypi" Are Legacy Naming, Not a Second System

FlyTab's predecessor was an iPad-based product called **FlyPi**. It was deprecated (see commit `0fe8ad2`, "deprecate flypi") and fully replaced by FlyTab running on an Android tablet via Capacitor. **There is no iPad anywhere in the current system, and there is no separate "FlyPi" product.** If you encounter a comment, docstring, or doc that talks about an iPad or describes something as "FlyPi," treat it as stale — it was never updated after the cutover, not evidence that an iPad exists.

That cleanup was never fully finished, though, and the codebase still contains real, **functional** identifiers carrying the old `flypi`/`flypi_*` prefix — not just leftover text. These are load-bearing and hold real pilot data on tablets already in the field:

- `localStorage` keys: `flypi_active_plan`, `flypi_saved_plans`, `flypi_user_cockpit`/`flypi_user_aircraft`, `flypi_fuel_history`, `flypi_oil_events`, `flypi_track`, `flypi_checklist_state`, and others — plus `Settings._key()` (`web/shared/settings.js`), which generates ~18 more (`flypi_stratux_ip`, `flypi_flytab_api_key`, etc.) from a single template.
- IndexedDB database/store names: `NasrDB.DB_NAME = 'flypi'` (`web/shared/nasr-db.js`), and the shared `'flypi-flights'` database (`web/shared/trip-store.js` + `web/cockpit/logbook.js`) with stores `flypi_logbook`/`flypi_ml_logs`.
- A stored **data value**, not just a key: `logbook.js` writes `source: 'flypi'` into saved logbook entries.
- Real Pi infrastructure: `deploy-pi.sh` stops/disables a systemd service literally named `flypi` and cleans real paths under `/opt/flypi/`. `engine_monitor.py`'s `_is_aircraft` check compares against the Pi's actual OS hostname, which may still literally be `flypi` — unverified from the repo, check the real device before touching that line.

**Do not rename any of these to "clean up the naming."** They are not currently causing a bug, and a blind rename (or a well-meaning find-and-replace) would silently orphan real, already-stored flight plans, logbook history, fuel records, and settings — the app would just start reading from empty new keys with no error. If a rename is ever actually warranted, it needs a deliberate migration (read the old key/value if the new one is absent, then write forward, or a dual-read compatibility shim) and, for the Pi-side pieces, verification against the real device — not a text substitution.

## Network Constraint — Tablet Has No Internet During Flight

**The tablet is on Stratux WiFi during every flight. It has no internet access, ever, in the air.**

All real-time data must come from Stratux (ADS-B/FIS-B) or the Pi (engine monitor). Any feature that requires internet data (NMS-API, AWC, tiles, etc.) must pre-fetch on the ground before departure and cache locally. Never design an in-flight feature that requires a live internet call — it will silently fail in the air.

This applies to: NOTAM text (NMS-API), weather advisories (AWC), internet NEXRAD, METARs from internet sources, and any other external API.

## Build Policy

Run `bash build.sh` automatically after any code change is complete — no need to wait for the user to ask. Always increment `FLYTAB_VERSION` in `web/app.js` before building (build.sh reads it to set versionCode/versionName).

If the change touches any file under `web/shared/planning/`, run `npm test` first and fix failures before building.

## Tap Handler Regression Rule

Any change to the three map tap handlers (`onAirportClick`, `onNavaidClick`, `onFixClick` in `app.js`) **must** verify that the airport info popup still opens on a normal tap before the work is considered complete. Tapping an airport to see its popup is a primary cockpit interaction — breaking it is a critical regression. This cannot be verified by the test suite; it requires manual confirmation or explicit acknowledgment that UI testing was not performed.

## User Manual

`docs/user-manual.md` is the pilot-facing reference for FlyTab. **Update it whenever a user-visible feature is shipped.** This means any change that adds, removes, or meaningfully alters something the pilot sees or interacts with — new layer panel toggles, new map overlays, new tab content, new MORE drawer items, changed behavior of existing controls.

Update the manual as part of the same commit as the feature code. Do not batch manual updates for later.

What counts as user-visible:
- New or renamed toggle in the layer panel
- New map overlay or marker type
- New tab, panel, or drawer item
- Changed behavior a pilot would notice (e.g. a polygon now expands, an arrow now appears)
- New status bar badge or changed badge semantics
- Any new workflow step the pilot must follow

What does not need a manual update:
- Bug fixes that restore previously correct behavior
- Internal refactors with no visible effect
- Performance improvements with no behavioral change
- Developer tooling (tools/, scripts)

## Build & Deploy Commands

```bash
# Build Android APK (syncs web assets, compiles, copies APK to data/)
bash build.sh

# Deploy engine monitor to Pi
bash deploy-pi.sh          # Basic deploy
bash deploy-pi.sh --clean  # Also removes old tiles/NASR/plates
bash deploy-pi.sh --full   # Also restarts services

# Start home server (tiles, plates, NASR, CIFP) on port 8090
bash ~/flytab-pipeline/start-home-server.sh

# Test the full data pipeline (serial → engine monitor → FlyTab)
bash test-pipeline.sh
bash test-pipeline.sh --rate 30        # 30x playback speed
bash test-pipeline.sh --file <name>    # Specific file
bash test-pipeline.sh --stop           # Stop test
```

The planning library (`web/shared/planning/`) has a vitest test suite in `tests/`. Run with `npm test`. All other app JS is loaded directly via `<script>` tags in `web/index.html` — no test coverage there.

## Architecture

### Data flow

```
Stratux (unmodified)  ──WebSocket──▶  web/shared/stratux-client.js
                                       └─ GPS, ADS-B traffic, FIS-B weather

EDM serial port  ──▶  engine-monitor/engine_monitor.py (Python, HTTP/WS on :8080)
                       └─ EGT, CHT, RPM, MP, fuel flow  ──HTTP──▶  web/shared/engine-client.js

Home server (:8090)  ──HTTP──▶  map tiles, approach plates, NASR, CIFP data
```

### Frontend (`web/`)

- **Entry point**: `web/app.js` — `FlyTabApp` class instantiates and wires all modules.
- **`web/index.html`** — loads all libraries and modules via `<script>` tags (no bundler).
- **`web/cockpit/`** — 40+ specialized UI components (map, engine, weather, checklists, logbook, etc.).
- **`web/shared/`** — client libraries shared across components:
  - `stratux-client.js`, `engine-client.js`, `fisb-client.js`, `weather-client.js`
  - `flight-plan-model.js`, `gps-source.js`, `nasr-db.js`
  - `fuel-engine.js`, `fuel-state.js`, `wb-calculator.js`, `cockpit-config.js`
- **`web/lib/`** — vendored third-party libs: Leaflet, Chart.js, PDF.js, jszip.

### Backend (`engine-monitor/`)

- `engine_monitor.py` (v3.5.1) — HTTP server + WebSocket on Pi, parses EDM serial data. Capture files in `/opt/capture_v5` are on the SD card, outside the Stratux RAM overlay: they are fsynced about once a second (`FSYNC_INTERVAL_S`), and at the next capture start a power cut's leftovers are kept as `capture_orphan_<time>[_n].txt` / `flight_orphan_<time>[_n].csv` (counter suffix: no RTC, every boot has the same clock time). `/download/` serves only plain `stream_*`/`flight_*` files directly in that folder.
- `data_simulator.py` — replays captured flight files as virtual serial for testing.

#### Pi ↔ FlyTab contract version — bump discipline

`engine_monitor.py`'s `get_status()` publishes `PI_API_CONTRACT` (currently 3) and `PI_CAPABILITIES` alongside `VERSION`. Contract 3 removed the Pi fuel tracker (`FuelTracker`, every `/api/fuel/*` endpoint, the status `fuel` block and the `fuel_tracker` capability): fuel is tracked on the tablet, and the Pi only forwards the Dynon EMS fields (`Fuel_Flow`, `Fuel_Remaining`, `Fuel_Left`, `Fuel_Right`) in `data`. FlyTab's `web/shared/engine-client.js` reads `data.api_contract` and compares it against `EngineClient.MIN_PI_CONTRACT`; a Pi reporting older than that (or no field at all — treated as contract 0) gets a status-bar badge + an ENG-page banner naming both versions and telling the pilot to run `deploy-pi.sh`. See issue #113.

**`VERSION` is for humans. `PI_API_CONTRACT` is what code compares — bump it whenever you change:**
- a payload field name or nesting (e.g. `flight_fuel_used` moving under `fuel`)
- a unit
- a shared physical constant the client also hardcodes or reads from `aircraft-config.json` (e.g. `usable_capacity_gal`)

**Do NOT bump it for an ordinary bug fix** that doesn't change the wire shape or a shared constant.

**When you bump `PI_API_CONTRACT` in `engine_monitor.py`, also bump `EngineClient.MIN_PI_CONTRACT`** in `web/shared/engine-client.js` to match — the two are meant to move together; the client requiring anything less than what the Pi now publishes just means the warning never fires for the case you were fixing.

### Android wrapper (`android/`)

Standard Capacitor/Gradle project. Mixed HTTP content is explicitly allowed in the Capacitor config so the WebView can reach the Pi and home server over HTTP.

**On-tablet file server** (`tileserver/TileServer.java`, NanoHTTPD on `127.0.0.1:9090`): serves tiles, plates, NASR/CIFP, terrain and flight files to the WebView, and writes them (sync, flight recorder, logbook). It listens on 127.0.0.1 only. **POST, PUT and DELETE are accepted only with `Origin: http://localhost`** (FlyTab's WebView; `CapacitorHttp` is disabled, so every `fetch` sends it); anything else gets 403, and `Access-Control-Allow-Origin` is `http://localhost`, not `*`. Reads stay open. A new write path from native code or another origin will be refused: send the app origin or extend `TileServer.allowed()` deliberately. `fetch-zip`, `fetch-mbtiles` and `/verify` take http(s) URLs only. Plate prune and verify compare file names case-insensitively, because shared storage is case-insensitive. Known limit: another app on the tablet can forge the Origin header; a web page cannot.

## Configuration Files

| File | Purpose |
|------|---------|
| `web/cockpit-config.json` | UI defaults: map layers, overlays, chart limits, FIS-B settings |
| `web/aircraft-config.json` | Aircraft performance: speeds, power settings, W&B (RV-9A N194JT, Lycoming O-360 A1A) |
| `web/checklist.json` | VFR checklist sections |
| `capacitor.config.ts` | Capacitor/Android settings |

## Data Pipeline Dependencies

- **`pyshp` required for Class B/C/D/E airspace**: `~/flytab-pipeline/build_nasr.py` parses Class B/C/D/E airspace from FAA shapefiles (`Additional_Data/Shape_Files/Class_Airspace.*` inside the NASR zip). Without `pyshp` installed, the class-airspace step is skipped, and `require_complete()` then stops the NASR build without writing the bundle (since Oct 2026; before that, a bundle with only the 26 ARTCC boundaries — no controlled airspace around airports — was published). Install with `pip install pyshp --break-system-packages`.
- **Home server data directory**: `start-home-server.sh` serves directly from `~/flytab-pipeline/data/`. All data (NASR, CIFP, plates, terrain, tiles, mbtiles) lives there — no symlinks needed in `~/flytab/data/`. If the pipeline directory is missing the server fails at startup.
- **NASR update on tablet**: After rebuilding the bundle, start the home server and restart FlyTab on the tablet while on home WiFi — the app fetches and imports the bundle automatically at startup. The staleness check compares `sua_count` in the home server's `cycle_info.json` against what's stored in IDB meta — if they differ, it re-imports from the home server automatically.
- **Do not import data into the tablet via CDP/DevTools** — writing directly to the WebView's IndexedDB bypasses app integrity checks and can cause protection errors.
- **SAA AIXM boundary parsing**: All 1234 SUA XML files have `gml:PolygonPatch/LinearRing/pos` with pre-computed coordinates — use this as primary boundary source. `gml:Curve` (arcs/circles) is only present in 795 files; keep as fallback only. Files without `Curve` (e.g. R-6001A/B) were silently skipped before this fix.
- **SAA AIXM designator scoping**: `root.iter('{aixm}designator')` picks up `OrganisationAuthority` designators (FAA, USAF, USN…) that appear before the `AirspaceTimeSlice`. Always scope to `root.iter('{aixm}AirspaceTimeSlice')` and find `designator` within that element.
- **SUA layer is off by default**: `sua: false` in `cockpit-config.json`. Pilot must enable in the layer panel. The layer renders R/P/W/A/MOA areas from z6 up.
- **IDB transaction hang**: An extremely long JS execution during NASR import (parsing 18MB JSON + writing 98k records) can leave IDB connections in a blocked state where new `indexedDB.open()` calls never resolve. Force-stopping the app clears it.

## AWC Network Calls Must Go Through the flywhere Proxy

**Never fetch `aviationweather.gov` directly from app code.** The Capacitor WebView runs as `http://localhost` — AWC sends no `Access-Control-Allow-Origin` header on any endpoint, so the browser silently blocks every direct AWC fetch. The error is swallowed and the feature just doesn't work.

All AWC calls must route through `Settings.workerBase` (defaults to `https://www.flywhere.app/api`):

```javascript
const base = (typeof Settings !== 'undefined' && Settings.workerBase)
    ? Settings.workerBase : 'https://www.flywhere.app/api';
const url = `${base}/weather?type=windtemp&region=all&level=low&fcst=${cycle}`;
```

The proxy at `flywhere/app/api/weather/route.ts` accepts `type=` values: `metar`, `taf`, `windtemp`, `pirep`, `airsigmet`, `fcstdisc`, `gairmet`. All other query params are forwarded to AWC verbatim.

**When adding a new AWC endpoint type to the proxy**, verify the response branch in `route.ts` includes `'Access-Control-Allow-Origin': '*'` — the text/plain and JSON branches are separate and both must carry the header. Missing it on the plain-text branch is how `windtemp` was broken (May 2026).

## Display Bugs From External Data — Inspect Before Fixing

**When a UI bug involves rendering data from an external API, hit the live endpoint and inspect the actual response BEFORE writing any fix.** Field names, value formats, and special tokens are routinely surprising and can't be inferred from the symptom or the existing parser. Guessing at semantics produces fixes that look correct in the diff but fail in production — and burns multiple iterations to discover what 30 seconds of `curl | jq` would have shown up front.

This rule applies whenever the bug is "display X looks wrong" and X comes from a network source: AWC, FAA NMS-API, NWS, Stratux FIS-B JSON frames, etc. It does NOT apply to bugs in pure local logic (touch handling, layout, state machines).

### AWC G-AIRMET data conventions (verified April 2026)

These caught me five times before I inspected the raw API. Endpoint: `https://aviationweather.gov/api/data/gairmet?format=json`.

- **Numeric altitudes are in HUNDREDS of feet, not feet.** `"260"` means FL260 (26,000 ft). `"080"` means 8,000 ft. `"040"` means 4,000 ft. Apply `*100` when parsing.
- **`base: "FZL"` is a literal string token** for ICING G-AIRMETs, meaning "from the freezing level." The freezing-level range is in `fzlbase`/`fzltop`. Display as `FZL–<top>` with the FZL range as supplementary description, not "Below 160."
- **FZLVL G-AIRMETs are LINEs, not areas.** `geometryType: "LINE"`, with the freezing altitude in the `level` field. 11 of 13 active FZLVL items in a typical fetch are lines. Render with `L.polyline` (no fill); never `L.polygon`. Skip them in popup hit-tests — they're map overlays, not tappable weather areas.
- **Empty fields come back as empty strings (`""`), not null.** `?? null` does NOT normalize them. Use `(v != null && v !== '') ? v : null` or check both at the display site.
- **MT_OBSC and IFR have no altitude data at all** — all altitude fields are empty strings. Don't display "—" as a bug; that's correct (these are surface-to-ceiling advisories described entirely in `due_to`).

The shared parser/formatter for these lives in `web/shared/altitude-utils.js` (`parseAltFt`, `formatAlt`, `formatAdvisoryAltBand`). Use those — don't write inline alt-formatting closures.

## Leaflet Touch Handling

Leaflet's `.on('click')` and `.bindPopup()` are **unreliable on Android tablets** — Leaflet's drag handler swallows synthetic click events and `L.Map.Tap` is not loaded. Never rely on Leaflet's click pipeline for tap targets on map layers.

**Correct pattern — custom touchend + SVG CTM hit-test:**

```javascript
// Constructor:
this._tapStart = null;
this._onTapStart = (e) => {
    if (e.touches.length === 1)
        this._tapStart = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
    else this._tapStart = null;
};
this._onTapEnd = (e) => {
    if (!this._tapStart || e.changedTouches.length !== 1) { this._tapStart = null; return; }
    const ts = this._tapStart; this._tapStart = null;
    const dx = e.changedTouches[0].clientX - ts.x;
    const dy = e.changedTouches[0].clientY - ts.y;
    if (dx*dx + dy*dy > 400) return;        // >20px = drag
    if (Date.now() - ts.t > 500) return;    // >500ms = long-press, not tap
    this._handleTap(e.changedTouches[0].clientX, e.changedTouches[0].clientY);
};

// init(): register on map container
// IMPORTANT: capture:true on touchstart — Leaflet's disableClickPropagation
// (set via bubblingMouseEvents:false on airport/navaid markers) calls stopPropagation
// in the bubble phase, silently dropping touchstart if you listen in bubble phase.
const container = this._map.getContainer();
container.addEventListener('touchstart', this._onTapStart, { capture: true,  passive: true });
container.addEventListener('touchend',   this._onTapEnd,   { capture: false, passive: true });

// destroy(): remove both listeners (pass same capture flag used during add)

// Hit-test polygon elements via SVG coordinate transform:
_handleTap(clientX, clientY) {
    for (const entry of this._polygons) {
        const svgPath = entry.polygon.getElement();
        if (!svgPath) continue;
        const svg = svgPath.ownerSVGElement;
        if (!svg) continue;
        try {
            const pt = svg.createSVGPoint();
            pt.x = clientX; pt.y = clientY;
            const local = pt.matrixTransform(svgPath.getScreenCTM().inverse());
            if (svgPath.isPointInFill(local) || svgPath.isPointInStroke(local)) {
                entry.polygon.openPopup();
                return;
            }
        } catch (_) {}
    }
}
```

**Popup sizing** — use `bindPopup` options, not CSS on `.leaflet-popup-content-wrapper` (Leaflet overrides wrapper styles internally):

```javascript
polygon.bindPopup(html, { minWidth: 480, maxWidth: 600, className: 'my-popup-container' });
```

Style inner content only; enlarge close button via the container class:

```css
.my-popup-container .leaflet-popup-tip { display: none; }
.my-popup-container .leaflet-popup-close-button {
    width: 44px !important; height: 44px !important;
    font-size: 28px !important; line-height: 44px !important;
}
```

## Spec Quality Requirements

Apply these rules to any spec or plan that touches more than one file:

**Interface contracts** — Name the exact field at every module boundary. "Pass altitude" is not enough; say "waypoint.altFt (number, feet) consumed by `recomputeLegs`; `route-table.js` reads `wp.altFt`, not `wp.alt`." Mismatches here produce silent null display bugs with no error.

**Trigger conditions** — Every picker, modal, or action must list all conditions that fire it — not just the primary one. "Fuel stop picker fires when route exceeds limit" is incomplete; say "fires on Plan tap AND on leg-limit button tap when a route already exists."

**State lifecycle** — For any async state or modal state, note what exists and when it's cleared. (`_lastPlan` is set by `plan()`, cleared on `open()`, never cleared by a leg-limit change.)

## EngineML Plugin

The `EngineML` Capacitor plugin runs a TFLite Conv1D autoencoder on 60-second rolling windows of engine data and produces anomaly scores, per-feature reconstruction errors, and rule-based advisories.

### Files

| File | Purpose |
|------|---------|
| `android/app/src/main/assets/anomaly_v2.tflite` | TFLite model (currently float32, ~379K) |
| `android/app/src/main/assets/anomaly_v2_metadata.json` | Normalization stats, per-phase thresholds, feature list |
| `android/app/src/main/java/.../engineml/InferenceEngine.java` | TFLite wrapper — dtype detection, inference, MSE |
| `android/app/src/main/java/.../engineml/EngineMLPlugin.java` | Capacitor bridge — rolling window, calls InferenceEngine + EngineAdvisor |
| `android/app/src/main/java/.../engineml/EngineAdvisor.java` | Rule-based advisories — trends, mixture, carb ice, fuel (no sticky-valve check — see below) |
| `web/cockpit/engine-ml.js` | JS bridge — calls plugin at 1Hz, exposes `window.engineML.lastResult` |
| `web/phase_spec.json` | Shared 12-phase taxonomy, thresholds, transitions, dwell times — copied verbatim from `~/engine_analysis/phase_spec.json`. Single source of truth for both repos; do not hand-edit divergently. |
| `web/shared/phase-detector.js` | Causal 12-phase FSM (`PhaseDetector` class) — computes `phase` before the Capacitor `processSample` call. Loaded as a classic script (not `type="module"`), same as `engine-ml.js`. |
| `web/shared/phase-detector-classify.js`, `web/shared/phase-detector-helpers.js`, `web/shared/phase-spec-loader.js` | Supporting modules for the above — row classifier, causal signal-window helpers, spec loader/validator. |

### Feature Array — 12 Features, No Altitude

The v2 model takes **12 features**: `[RPM, EGT1, EGT2, EGT3, EGT4, CHT1, CHT2, CHT3, CHT4, OilTemp, OilPress, FuelFlow]` (indices 0–11).

**Altitude is NOT a model feature.** It is extracted from the JS call separately and passed only to `EngineAdvisor.addSample()`. If the training model is retrained with altitude as a feature (index 12 like v1), `EngineAdvisor.java` and `EngineMLPlugin.java` both need updating — they currently expect 12-element feature arrays.

### Phase Detection — Bridge Change (2026-07)

`phase` is computed in JS (`web/shared/phase-detector.js`, a causal port of `~/engine_analysis/train_anomaly_model.detect_phases()`) and sent as an INPUT field on the `processSample` payload. `EngineMLPlugin.java` no longer computes phase — it reads `call.getString("phase", "cruise")` and defaults to `"cruise"` on anything missing/unparseable. `PhaseDetector.java` was deleted in this change; do not re-add Java-side phase computation — see `docs/superpowers/specs/2026-06-21-flight-phase-detection-redesign.md` for the full design rationale, and `docs/superpowers/plans/2026-07-14-flight-phase-detection-runtime.md` for what shipped.

The 12-phase taxonomy (`startup, warmup, taxi_out, runup, takeoff, climb, cruise, descent, approach, landing, taxi_in, shutdown`) replaces the old 8-phase one. `phase_spec.json` (checked into both repos) is the only place any threshold/transition/dwell value should live — never hardcode a phase threshold in JS or Python again.

`engine-ml.js`'s old `_computeGPSPhase` was **not** deleted outright — it was trimmed and renamed to `_updateLaunchState`. The brief's plan assumed the whole function was a "cosmetic GPS phase override" safe to remove once `PhaseDetector` owned phase computation, but it turned out to also drive shared state (`_hasLaunched`, `_fieldElev`, `_altHistory`) that the "airborne only" physics advisories and the emergency-glide joint trigger's landing-flare AGL guard read directly. `_updateLaunchState` keeps computing that state every sample (field-elevation estimate, altitude history, launched/landed detection) — it just no longer returns a phase string, since `phase-detector.js` owns that now. See the comment above `_updateLaunchState` in `engine-ml.js` for the one intentional behavior change (an old `altHistory.length < 10` guard was dropped, which can only make `_hasLaunched` arm sooner, never later).

**Sticky-valve detection runs in JS, not in `EngineAdvisor.java`.** It is the pre-takeoff sticky-exhaust-valve check (NTSB SA-109, Lycoming SB 388C), advisory only. Do not add a second sticky-valve rule on the Java side (the old rise-lag `addStickyValveCheck` was deleted from `EngineAdvisor.java` for this reason). It is fed straight from `EngineClient`'s `engine:data`, so it needs neither the EngineML plugin nor a GPS-derived phase (`PhaseDetector` only classifies with a Stratux position, often missing right after engine start). Three pieces live in `web/shared/sticky-valve.js` (`window.stickyValve` is the monitor):
- **`StickyValve`** — spec loader/validator (`validateSpec`, `loadSpec`), `buildConfig` (spec sections + the three phase thresholds it shares with `phase_spec.json`), `monitorConfig` (monitor-only `speed_landing_max_kts`), `applyCockpitOverrides` (`enginePage.stickyValveThresholdPct` -> `cold_cylinder.egt_ratio`; `stickyValveWindowMinutes` -> `verdict.fallback_min`, the verdict time limit, **not** a detection window), and `REFERENCES`. These two `cockpit-config.json` keys override the spec **on the tablet only**: neither the Python replay nor the parity fixtures see them, so any edit makes the tablet diverge from what the replay tuned and parity checks (the shipped defaults, 50 and 10, equal the spec's 0.5 and 10).
- **`StickyValveDetector`** — a line-for-line port of `~/engine_analysis/sticky_valve.py` (its module docstring is the spec: order of work per sample, window definitions, run-end order). **Do not change one side without the other.** Pure, causal, per-sample; time is `sample.t` only; every window is in seconds of sample time, not sample counts.
- **`StickyValveMonitor`** — loads the spec (frames are buffered, up to 900, until it arrives; a failed load shows NOT CHECKED), turns `engine:data` frames plus Stratux ground speed (ignored if older than 5 s) into samples on the wall clock, holds the verdict state and the latch/dismiss policy, and fires `change` for `cockpit/sticky-valve-banner.js` (one banner over the map, one on the ENG page; one dismiss for both). In flight (`state.phase === 'airborne'`: takeoff power seen in this run, an in-flight restart, or a fresh Stratux ground speed > `speed_landing_max_kts` — the last is display-only, so a FlyTab restart in flight at cruise MP still gets the pill) the map banner collapses every verdict except a spec-load NOT CHECKED to a compact pill in its colour (`NO-GO · CYL 3`, `CAUTION · CYL 4`, `VALVES OK`, `VALVE CHECK PARTIAL` / `NOT RUN` / `…`; `.sv-banner--compact`, no DISMISS; Dana 2026-11-06); the ENG page `'inline'` banner keeps the full text and the amber in-flight block is never compacted. The latch is in memory only: an app restart clears it (Dana 2026-11-06: a NO-GO need not survive an app restart). Days since the last logbook flight are set from `app.js`.

**Spec files and parity.** `web/sticky_valve_spec.json` is byte-identical to `~/engine_analysis/sticky_valve_spec.json` — both must change together (`cmp` them). Every threshold lives there with a provenance entry (`pi-rule`, `SA-109`, `old-python-rule`, `replay-tuned`, `placeholder`, `claude-call`); only the `replay-tuned` entries came from the replay of all recorded flights (the rest are `pi-rule`, `SA-109`, `old-python-rule`, `claude-call` or `placeholder`; `~/engine_analysis/docs/sticky_valve_replay_report.md`: 0 NO-GO across 162 engine runs; it shows the rules do not false-alarm on recorded starts, not that they catch a real sticky valve). `slow_heatup` (R2) is `min_others_rise_f` 70 °F / `rise_ratio` 0.6, chosen by Dana on 2026-11-06 from the replay's gate-sensitivity table (the plan's formula gate gave 0.38, below its 0.40 STOP). The golden-parity test `tests/sticky-valve-parity/` demands identical event lists from `StickyValveDetector` and the Python reference on 11 frozen fixtures (see `fixtures/README.md`). Each fixture JSON carries `spec_sha256`, `phase_spec_sha256` and `detector_sha256` (sha256 of `~/engine_analysis/sticky_valve.py`); engine_analysis's `tests/test_sticky_valve_parity_pin.py` fails when `sticky_valve.py` or the spec changes there without a refreeze (and `cmp`s `web/sticky_valve_spec.json`), so a Python-only change cannot slip past parity. Refreeze with `python3 tools/freeze_sticky_valve_parity_fixture.py` whenever `sticky_valve.py`, either spec copy, or `phase_spec.json` changes; a parity mismatch is a port bug, never edit a fixture by hand. `tests/shared/sticky-valve*.test.js` and `tests/cockpit/sticky-valve-banner.test.js` cover the monitor and banner.

**Rules** (R1-R4 run on the ground until takeoff power; R5 runs after it):
- **R1 cold_cylinder** — one cylinder's EGT < `egt_ratio` (0.5) of the other valid EGTs' mean for `persist_sec` (30 s) continuous, others averaging >= `min_egt` (200°F). The Pi's original rule. NO-GO.
- **R2 slow_heatup** — on a cold settle (mean CHT <= `cold_cht_max_f`), at `window_sec` after settle a cylinder's EGT rise < `rise_ratio` x the others' mean rise (only if the others rose >= `min_others_rise_f`). NO-GO. A window with no comparison is "not run" (PARTIAL, never VALVES OK).
- **R3 cht_lag** — same comparison on CHT, `window_sec` 180. CAUTION on its own; NO-GO if the same cylinder also has an R1/R2 finding.
- **R4 roughness** — at steady idle (`stop_rpm` <= RPM < run-up RPM), over a `window_sec` window with MP within `mp_band_inhg`: RPM std > `rpm_std_max`, or one cylinder's EGT std > `egt_std_ratio_max` x the others' median (and >= `egt_std_min_f`). CAUTION, same escalation as R3.
- **R5 divergence (airborne)** — after an MP drop of `mp_drop_inhg` within `mp_drop_window_sec`, within `watch_sec` one cylinder's EGT falls >= `fall_f` while another rises >= `rise_f`. Amber in-flight warning only; never a finding, never NO-GO.
- Context notes (yellow, never change the verdict): days since last flight, long ground idle, heat soak (carb temp stands in for OAT). A fourth, `low_climb_gs`, exists only in the offline Python adapter.

**Verdict states.** CHECKING (R2/R3 window open), NOT CHECKED, PARTIAL (some ground rules not run), VALVES OK (all four evaluated, no finding), CAUTION, NO-GO; the shown verdict only rises. A run's verdict appears once, at the first of: ground speed >= `taxi_speed_kts` (3), RPM >= run-up RPM, or `fallback_min` (10) minutes after the start. Findings made earlier are held until then. A run starts at RPM > 500 and settles after 10 s above it (at once for the first sample after a gap).

**Latch policy** (rulings R-3, R-14, R-15, R-16; Dana's decisions of 2026-11-06):
- NO-GO has no DISMISS until a seen stop (`run_end` reason `rpm`); a gap keeps it. A stop is RPM < `stop_rpm` (300) for `stop_sec` (30), wall clock. EGT 0 is a reading (only missing/non-finite values are skipped; don't change that without real dead-probe data).
- NO-GO persists until dismissed: at any run end (seen stop or gap) every NO-GO finding not dismissed while shown is carried and survives every later run start until the pilot taps DISMISS while it is shown. Dismissable after a seen stop; carried across a gap, not dismissable until a seen stop. A carried finding dismissed while shown is dropped at once (it cannot come back with a later verdict).
- CAUTION: one made before the verdict trigger in a run that ends is shown at run end and survives restarts until dismissed (R-14). One carried across a gap stays into the next run; once a seen stop follows, it is dropped at the next start, dismissed or not. Otherwise a run after a seen stop starts without the previous run's CAUTIONs.
- In-flight restart after a data gap (ended run airborne, fresh GPS > `speed_landing_max_kts`): no neutral verdict or context banner; its ground-rule findings appear as amber in-flight advisories.
- The monitor never synthesizes samples on `engine:stale` / disconnect; an outage is a gap in sample time that the detector sees at the next current frame. Gaps > `gap_sec` (4 s) break persistence; a gap > `stop_sec` or a backwards clock ends the run. Wall clock (`Date.now()`) so tablet sleep shows as a gap.

**Decided (Dana, 2026-11-06):** a shown NO-GO survives restarts until dismissed (above); in flight the map banner is the compact NO-GO pill; there is **no known-bad-probe setting** (a dead probe reading 0 keeps giving NO-GO until it is fixed). **Still open:** `roughness.rpm_std_max` = 198 against a normal-idle median of about 72 RPM catches only gross RPM roughness (the manual says so).

### Dtype — Detect at Runtime, Never Assume

The `anomaly_v2_metadata.json` `"quantization"` field is documentation only and has been wrong before. `InferenceEngine.java` always calls `interpreter.getInputTensor(0).dataType()` after loading and branches on `isFloat32`. **Never hard-code INT8 or float32 assumptions in the inference path.**

**What breaks when dtype is wrong:**
- INT8 code on a float32 model: allocates 1/4 the required buffer → `interpreter.run()` hangs indefinitely, blocking the Capacitor main thread and all subsequent plugin calls
- Float32 code with XNNPACK partial delegation: `ByteBuffer` input/output is incompatible → `ArrayIndexOutOfBoundsException` inside the interpreter

**Always use Java arrays for float32** (`float[1][windowSize][nFeatures]`), not `ByteBuffer`. XNNPACK replaces 20 of 55 ops on this device and does not accept raw ByteBuffer for float32 models.

### Delegate Selection on Snapdragon 8 Gen 3 (TB520FU)

**As of v10.31, NNAPI/NPU is the active delegate.** Confirmed on-device (2026-08-11): `InferenceEngine: NNAPI delegate loaded (warmup: 0ms → NPU (NNAPI))`, real inference latency **~1.4ms** per 60-sample window (down from the prior CPU/XNNPACK path's ~2.5ms).

The blocker was never runtime code — `tryQnnDelegate()`'s dtype detection and delegate selection were already dynamic and NPU-ready. It was the model graph: the Keras `Input` layer had no fixed batch size (`keras.Input(shape=(WINDOW_SIZE, n_features))`, `batch_size=None`), and `export_tflite()` converted straight from that Keras model, so the exported `.tflite`'s `shape_signature` carried a dynamic (`-1`) batch dim through 41 of 91 tensors. NNAPI rejects any graph with a dynamic-shaped tensor outright (`"static-sized tensors only, graph has dynamic tensors"`).

Fixed by re-exporting the same trained weights (no retraining) through a fixed batch-1 signature: `keras.export.ExportArchive` + explicit `input_signature=[tf.TensorSpec(shape=(1, WINDOW_SIZE, n_features), dtype=tf.float32)]`, then `TFLiteConverter.from_saved_model()` instead of `TFLiteConverter.from_keras_model(model)`. Result: 0 dynamic tensors, metadata unchanged, inference output bit-identical to the prior model. This lives in `~/engine_analysis/train_anomaly_model.py`'s `export_tflite()` (commit `89d9aa6`) — **do not revert to `from_keras_model()`**, it silently reintroduces the dynamic batch dim and drops back to CPU/XNNPACK.

A dead end worth avoiding if re-deriving this: `tf.function(lambda x: model(x))` + `TFLiteConverter.from_concrete_functions()` looks like a simpler fix for the same dynamic-batch problem, but on this TF/Keras version it silently drops ~95% of the model's weights and produces all-NaN inference with no conversion error. Use `ExportArchive`, not that pattern.

Check logcat on first launch after any model change:
```
InferenceEngine: NNAPI delegate loaded (warmup: 1ms → NPU (NNAPI))  ← NPU active
InferenceEngine: Using CPU delegate                                   ← NNAPI rejected
```

### Deploying a New Model

1. Replace `anomaly_v2.tflite` and `anomaly_v2_metadata.json` in `android/app/src/main/assets/`
2. Verify `n_features` in metadata matches what `EngineMLPlugin.N_FEATURES` sends (currently 12)
3. **Before building**, confirm the model dtype with Python:
   ```python
   import tensorflow as tf
   interp = tf.lite.Interpreter('anomaly_v2.tflite')
   interp.allocate_tensors()
   print(interp.get_input_details()[0]['dtype'])   # must match InferenceEngine path
   print(interp.get_input_details()[0]['shape'])   # must be [1, 60, 12]
   ```
4. After installing, run the on-device CDP test to confirm a score is returned:
   ```bash
   adb forward tcp:9223 localabstract:webview_devtools_remote_<PID>
   node /tmp/cdp-fill-window.js   # fills 60-sample window then checks for score
   ```
   A working result includes `"score"`, `"threshold"`, and `"featureErrors"` in the JSON.

### CDP Debugging

The FlyTab WebView inspector uses a PID-specific socket — not the default `chrome_devtools_remote`:
```bash
adb forward tcp:9223 localabstract:webview_devtools_remote_$(adb shell pidof app.flywhere.flytab)
curl http://localhost:9223/json   # should show title: "FlyTab", url: "http://localhost/"
```
Port 9222 is Chrome browser's DevTools — do not use it for FlyTab.

### ADB — use the SDK binary, not the distro one

There are two `adb` installs on this machine:

| Path | Version | Use? |
|------|---------|------|
| `~/Android/Sdk/platform-tools/adb` | **36.x** | ✅ Always use this one |
| `/usr/bin/adb` → `/usr/lib/android-sdk/...` | 34.0.4-debian | ❌ Stale, breaks wireless pairing |

Whichever binary starts the server on port 5037 owns it. If the old **v34** server answers the v36 client, `adb pair` fails with `error: protocol fault (couldn't read status message): Success` — every time, instantly. This is NOT a bad code/port/IP; it's the version mismatch.

**Before wireless pairing, force a clean v36 server:**
```bash
pkill -9 adb; sleep 1
~/Android/Sdk/platform-tools/adb start-server
~/Android/Sdk/platform-tools/adb pair <ip>:<pairing_port> <code>
```
Wireless-debugging pairing windows are single-use and short-lived — the code/port change every time the "Pair device with pairing code" dialog is reopened, and the pairing port closes after one attempt (success or fail). Have the fresh code/port ready and run `pair` immediately. After a successful pair, mDNS auto-connects (`adb devices` shows the device as `device`); no separate `adb connect` needed. The tablet (TB520FU) is on DHCP — its IP drifts (seen at .62/.63), so confirm the current IP rather than assuming.

## Key Conventions

- **Versioning**: The app version lives at the top of `web/app.js`. `build.sh` reads it and sets `versionCode`/`versionName` in `build.gradle` automatically.
- **No bundler**: Add new JS modules as `<script>` tags in `web/index.html`. Load order matters — shared modules must come before cockpit components.
- **Styling**: All CSS is in `web/style.css` (monolithic). High-contrast cockpit design is intentional for sunlight readability. Always use the design token system — never hardcode hex colors or raw px font sizes in component CSS or inline styles. See **Design Token Standards** below.

## Design Token Standards

All new UI must use CSS custom properties from `web/style.css`. Never use hardcoded hex colors, raw font-weight integers below 700, or brand-specific sizing constants.

### Color tokens

| Token | Role | Light value |
|-------|------|-------------|
| `var(--bg-primary)` | Page / overlay background | `#ffffff` |
| `var(--bg-surface)` | Card, section, input backgrounds | `#f5f5f5` |
| `var(--text-primary)` | Headings, primary values | `#1a1a2e` |
| `var(--text-secondary)` | Body text, field values, section labels | `#444444` |
| `var(--text-label)` | Column headers, field labels | `#666666` |
| `var(--text-muted)` | Hints, arm display, timestamps | `#888888` |
| `var(--accent)` | Accent buttons, active tabs | `#0066cc` |
| `var(--border)` | Card borders | `#e0e0e0` |
| `var(--border-light)` | Table row dividers | `#f0f0f0` |
| `var(--border-strong)` | Header borders, input underlines | `#b0b0b0` |
| `var(--color-success)` | In-limits, OK badges | `#00e87a` |
| `var(--color-caution)` | Caution (non-urgent) | `#ffc000` |
| `var(--color-danger)` | Out-of-limits, warnings, over-gross | `#ff3030` |
| `var(--color-info)` | Informational | `#00aaff` |

These four values were wrong in this table until 2026-08 (this file documented dead
values from a `[data-mode="cockpit"]` block that is never applied — FlyTab is
light-theme only, see `feedback_light_theme_tablet` memory). The values above are
now what's actually live in `style.css`'s unconditional `:root` block.

**Status badge pattern** (solid fill, matches `fo-grade-*`):
```css
/* OK / in-limits */
background: var(--color-success); color: #000;

/* Warning / out-of-limits */
background: var(--color-danger);  color: #fff;

/* Caution */
background: var(--color-caution); color: #000;
```

Never use semi-transparent rgba approximations of these colors for badges — use the solid token.

**These four are FILL colors only — never use them as foreground text color on a
light surface.** They're bright/saturated (tuned for the old dark cockpit theme)
and measure as low as 1.5:1 as text on `--bg-surface` (#f5f5f5) — invisible in
direct sunlight. For text (not a filled badge), use the light-safe equivalents
instead:

| Token | Contrast on `#f5f5f5` |
|-------|------------------------|
| `var(--color-caution-on-light)` (`#6b4a00`) | 7.40:1 |
| `var(--color-danger-on-light)` (`#a30d0d`) | 7.35:1 |

`--status-warning` / `--status-danger` (used by e.g. `.pt-amber`/`.pt-red` in the
PowerTradeoff panel) are the same class of bright fill color and have the same
text-contrast problem, with no dedicated `-on-light` variant yet — reuse
`--color-caution-on-light` / `--color-danger-on-light` for that text too rather
than inventing new tokens.

### Font tokens

| Token | Use case |
|-------|----------|
| `var(--font-instrument)` | All numeric instrument values (weights, altitudes, speeds, CG) |
| `var(--font-ui)` | Labels, section titles, button text, unit suffixes |

**Font weight rules** — minimum 700 for anything the pilot reads:
- Section titles, column headers: `font-weight: 800`
- Instrument / data values: `font-weight: 900`
- Unit suffixes, secondary labels: `font-weight: 700`
- Never use `font-weight: 600` or lower in cockpit UI

### Touch target

```css
min-height: var(--touch-min, 56px);   /* all interactive elements */
min-height: var(--touch-preferred, 64px);  /* primary actions */
```

Never hardcode `48px` as a touch target — use `var(--touch-min, 56px)`.

### Chart.js colors

Chart.js cannot read CSS custom properties at runtime. Use the light-theme design-system values directly (they are stable):

| Semantic | Hex to use |
|----------|------------|
| Success / in-envelope | `#1a8c35` |
| Danger / out-of-envelope | `#cc2222` |
| Accent / highlight | `#0066cc` |
| Muted / grid lines | `#b0b0b0` |

### New panel checklist

When writing a new cockpit overlay or panel, verify:
- [ ] All colors use `var(--…)` tokens — no hardcoded hex
- [ ] All numeric displays use `var(--font-instrument)` with `font-weight: 900`
- [ ] All section labels use `font-weight: 800; color: var(--text-secondary)`
- [ ] Status badges use solid `background: var(--color-success/danger/caution)` fill
- [ ] Touch targets use `min-height: var(--touch-min, 56px)` or larger
- [ ] The panel works in the light theme (do NOT set `data-mode="cockpit"` — see memory)
- **Storage**: App state uses `localStorage` and `IndexedDB` on the client. No cloud storage.
- **`wireTap` double-fire guard**: `tap-utils.js` uses a module-level `_wireTapLastTouchAt` timestamp to suppress synthetic clicks for 350ms after any touch. This is required because DOM rebuilds in `_renderWaypoints()` / `_onEdited()` replace the original element before the browser fires its synthetic click — a per-element flag doesn't survive the rebuild. Do not revert to per-closure `touchHandled` flags. `route-table.js` touchend delegation also updates this global.
- **Map taps while the route table is editing**: `app.js` `onAirportClick` / `onNavaidClick` / `onFixClick` each check `if (this.routeTable?.isEditing())` and then **add the tapped airport, navaid or fix to the route** (`routeTable.addWaypointSmart`) instead of opening its popup; a fix tap does nothing otherwise. Each also ignores a tap within 500 ms of a `wireTap` touch (`_wireTapLastTouchAt`). Intentional — keep these checks when refactoring. (The old route editor, and its `routeEditor?.isVisible()` read-only lock, were removed in `e341715`.)
- **Two route planners, one switch**: `cockpit-config.json` `routePlanner: "legacy" | "new"` (default `legacy`; the pilot sets it in MORE → Configuration → Route Planner, saved in `flypi_user_cockpit`). EDIT, a new route, Direct-To, Load procedure and plan sync's Replan open `app.activeRoutePlanner()`; the route table's REV plans with it. The new planner (`RoutePlannerV2`, `route-planner-v2.js`) is a subclass of the current one (`RoutePlannerPanel`) and, beside it, uses its route engine, airway cache and T-route wizard (the pilot uses "new" with T-routes on). Do not remove the current planner until step 3 of `docs/superpowers/plans/2026-10-16-route-planner-replacement.md` is done and tablet-tested.
- **Worktree build artifact**: Building from a git worktree rewrites `android/capacitor.settings.gradle` with worktree-relative paths (`../../../node_modules/`). Never stage or commit this file from a worktree — it will break the main build.
- **Worktree version drift**: A worktree only sees the *committed* `FLYTAB_VERSION`. If `web/app.js` has an uncommitted version bump on main, the worktree builds from a stale lower version. The merged APK then fails to install ("cannot install this app") because the tablet has a higher versionCode. Always commit the version bump before creating a worktree, or verify the version after creation. `versionCode` is derived by stripping `v` and removing the dot (e.g. `v5.99` → `599`, `v5.100` → `5100`). Note: `v6.0` → `60` — a major version reset produces a *lower* code than `v5.99`.
