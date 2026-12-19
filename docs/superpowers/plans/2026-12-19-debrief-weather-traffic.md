# Debrief Replay: Recorded Weather and Traffic — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** During a replay, show the flight's recorded traffic, ADS-B radar and METARs (station dots and the airport panel), hide today's, and let the pilot switch recorded traffic and weather on and off from the bar.

**Architecture:**
- A pure module `FlightReplayLayers` parses the two companion files and answers "what was there at moment ms".
- A streaming loader reads the files from the tablet's file server.
- `CockpitMap` hides today's layers with one CSS class tied to `beginDebrief`/`endDebrief`.
- `FlightReplay` draws the recorded layers and owns the two switches.
- `AirportPopup` asks the replay for the METAR in effect through one hook.

**Tech Stack:** vanilla JS classic scripts (no bundler, `<script>` tags in `web/index.html`), Leaflet 1.9.4 (`web/lib/`), vitest + jsdom. Tests load scripts with `new Function(readFileSync(f,'utf8') + '\nreturn Name;')()`.

**Spec:** `docs/superpowers/specs/2026-12-19-debrief-weather-traffic-design.md` (approved by Dana 2026-12-19). It extends `docs/superpowers/specs/2026-12-18-flight-debrief-replay-design.md`.

## Global Constraints

- **Test data:** synthetic only. Never read, copy or quote a real recorded flight file (`*_traffic.ndjson`, `*_weather.ndjson`, flight CSVs). The repo is public.
- **Recorded text** (callsign, ICAO, METAR raw, any decoded string) reaches the DOM only through `textContent` or `AirportPopup._esc`. Never interpolate it raw into `innerHTML`.
- **Settings:** no persisted setting is written except the new keys `flytab_replay_traffic` and `flytab_replay_weather` ('1'/'0', default on). Never rename or write any `flypi_*` key.
- **Hiding today's layers:** only the class `debrief-live-hidden` on the map container, added in `beginDebrief` after `_debriefHold = true` and removed in `endDebrief` as its own `step`. No layer state, opacity, timer, listener or setting is changed to hide.
- **CSS:** design tokens. Bright fill colours (`--color-*`) never as text. Readable text weight ≥ 700. Touch targets ≥ `var(--fp-touch)` (the bar's existing size). Hide with `display: none !important`.
- **Taps:** `wireTap` for every button. No Leaflet click handlers.
- **Untouched:** `app.js` beyond the `FLYTAB_VERSION` line, and the three map tap handlers.
- **Values:** traffic stale limit 15000 ms. Weather cap 120 MiB (`120 * 1048576`). Traffic cap 40 MiB. Stall timeout 15000 ms. NEXRAD holds from `FisbNexrad.REGIONAL_HOLD_MS` / `CONUS_HOLD_MS`. Traffic colours as the live map: `#ff4444` within 1 nm and 500 ft, `#ffaa00` within 3 nm and 1000 ft, else `#ffffff`. METAR dot colours from `VectorMapLayers.prototype._catColor`.
- **Version and build:**
  - `FLYTAB_VERSION` goes to `'v13.66'` in the last task only. Then run `bash build.sh`, and afterwards `git checkout -- android/capacitor.settings.gradle`; never commit that file.
  - The user manual is edited in `docs/user-manual.md`; build.sh copies it to `web/user-manual.md`, and both are committed.
- **Commits:** every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push.

## Review Focus

1. **A replay that ends by the fail-safe abort while files are still loading:** no fetch keeps running, no layer or canvas is left, today's layers show again. → Task 4, test "abort mid-load".
2. **A weather file with no NEXRAD, or only METARs, or a truncated last line:** the WEATHER switch is usable and shows what there is. A truncated line is counted bad, not fatal. → Task 1 and Task 2 tests.
3. **Seeking backwards then forwards repeatedly:** the radar picture equals a fresh build at that moment; there is no drift. → Task 1, "seek equals fresh build".
4. **An airport panel opened before the replay and still open when it starts, or opened during it and left open when it ends:** never shows recorded weather without the RECORDED heading, and never outlives the replay showing it. → Task 5 tests.
5. **Own-ship altitude 0 / no fix at the moment:** traffic is all shown, white, with no band filter. → Task 1, "missing own altitude".

---

### Task 1: `FlightReplayLayers` — parsing and moment queries (pure)

**Files:**
- Create: `web/cockpit/flight-replay-layers.js` (no DOM, no Leaflet, no fetch).
- Modify: `web/index.html`: add `<script src="cockpit/flight-replay-layers.js">` directly before `cockpit/flight-replay.js`.
- Test: `tests/cockpit/flight-replay-layers.test.js`. It loads `flight-replay-layers.js` with stubbed globals `FisbNexrad = { REGIONAL_HOLD_MS: 900000, CONUS_HOLD_MS: 1800000, _productOf: (b) => (b.radarType === 64 || b.scale > 0) ? 'conus' : 'regional' }`.

**Interfaces — Produces (all static on `class FlightReplayLayers`):**
- Constants: `TRAFFIC_MAX_AGE_MS = 15000`, `WEATHER_MAX_BYTES = 120 * 1048576`, `TRAFFIC_MAX_BYTES = 40 * 1048576`, `STALL_MS = 15000`.
- `parseTrafficLine(line: string) -> { ms, targets: [{ icao, cs, lat, lon, altFt: number|null, hdg: number }] } | null`
  - `ms` is the line's `ts`. Returns null for a malformed line or a non-finite `ts`.
  - Drops a target without a finite lat/lon.
  - `cs` must match `/^[A-Z0-9-]{1,8}$/i` after trim, else ''.
  - `icao` must match `/^[0-9A-F]{6}$/i`, else the target is dropped.
  - `hdg` is a finite number mod 360, else 0.
  - `altFt` is a finite non-zero number, else null.
- `newWeather() -> { t0: number|null, radar: [], metars: Map, seen: Set, bad: number }`
- `addWeatherLine(w, line: string) -> void`
  - A line with `version` and a finite `t0` sets `w.t0` (a later header resets it).
  - A line with `"type":"nexrad"` (substring check before `JSON.parse`) pushes `{ ms: (w.t0 + t) * 1000, blocks }`. Each block is `{ latN, lonW, height, width, intensity: Uint8Array(128), radarType, scale, received_at: ms }`, and is kept only if every number is finite, `intensity.length === 128`, and h and w are > 0.
  - `"type":"metar"` adds `{ ms, icao, raw, observedAt, cat, decoded }` to `w.metars.get(icao)`, unless `icao + '|' + observed_at` is already in `w.seen`.
    - `icao` must match `/^[A-Z0-9]{3,4}$/`.
    - `cat` must be one of VFR/MVFR/IFR/LIFR, else null.
    - `raw` is a string cut to 1000 characters.
    - `decoded` holds the recorded fields `wind_dir, wind_speed, wind_gust, wind_variable, visibility_sm, visibility_plus, ceiling_ft, temp_c, dewpoint_c, altimeter, cb_skies, observed_at`, plus `flight_category: cat`.
  - Other types are ignored without `JSON.parse`. A data line before any header, or bad JSON, adds 1 to `w.bad`.
  - Metar arrays stay sorted by `ms`; radar is sorted by `ms` once, in `finishWeather(w)`.
- `finishWeather(w) -> w`: sorts `w.radar` by `ms`, stably.
- `trafficAt(snaps: Array, ms) -> targets[]`: the targets of the latest snap with `snap.ms <= ms` and `ms - snap.ms <= TRAFFIC_MAX_AGE_MS`, else `[]`. Binary search.
- `styleTraffic(targets, own: { lat, lon, altFt } | null, band: { maxAboveAlt, maxBelowAlt }) -> [{ icao, cs, lat, lon, hdg, color, altLabel }]`
  - `own.altFt <= 0` or not finite counts as missing.
  - With an own altitude: a target outside the band is dropped. `altLabel` is the relative altitude in hundreds of feet with a sign (`+12`, `-04`, `00`), formatted the same way as `CockpitMap._updateTraffic`.
  - A target with `altFt` null is kept, white, with `altLabel ''`.
  - With own missing: nothing is dropped, everything is white.
  - Colours follow the Global Constraints, using the haversine nm from `FlightReplayData._distNm`.
- `class FlightReplayRadar` (in the same file): `constructor(records)`; `at(ms) -> { blocks: Map, changed: boolean }`.
  - Keys are `${FisbNexrad._productOf(b)},${b.latN},${b.lonW}`.
  - Going forward applies only the new records. Going to an earlier `ms` rebuilds from index 0.
  - Before returning, removes blocks older than the product's hold relative to `ms`.
  - `changed` is false when no record was applied and nothing expired.
- `metarAt(w, icao, ms) -> record | null`: the latest with `rec.ms <= ms`.
- `stationCats(w, ms) -> Map<icao, cat>`: every station with a record in effect and a non-null `cat`.

- [ ] **Step 1: Write the failing tests.** Synthetic lines built in the test. Exact assertions:
  - `parseTrafficLine('{"t":3,"ts":1000,"targets":[{"icao":"A1B2C3","cs":"N1<img>","lat":35,"lon":-80,"altFt":0,"hdg":"x"}]}')` gives `{ ms: 1000, targets: [{ icao: 'A1B2C3', cs: '', lat: 35, lon: -80, altFt: null, hdg: 0 }] }`.
  - A line with `"lat":null` → no targets. Text `'{bad'` → null.
  - Weather: a header `{"version":1,"t0":100}`, then `{"t":5,"type":"nexrad","blocks":[<valid block>,<block with 127 intensities>]}` gives one radar record with `ms === 105000` and one block whose `received_at === 105000`.
  - A second header `{"version":1,"t0":200}`, then a nexrad line with `t:1`, gives `ms 201000`.
  - A metar repeated with the same `observed_at` is kept once. A `cat:"XYZ"` gives `cat: null`. A raw of 1500 characters is kept as 1000.
  - A notam line leaves `bad` at 0 and adds nothing. A truncated last line adds 1 to `bad`.
  - `trafficAt`: snaps at 0 and 5000; at 4999 → the 0 snap; at 20001 → `[]` (5000 + 15000 < 20001); before 0 → `[]`.
  - `styleTraffic`:
    - own `{ lat: 35, lon: -80, altFt: 3000 }` with a target 0.5 nm away at 3300 → `#ff4444`, `altLabel '+03'`;
    - 2 nm away at 3800 → `#ffaa00`;
    - 10 nm away → `#ffffff`;
    - a target at 9000 with band `{ maxAboveAlt: 5000, maxBelowAlt: 5000 }` → dropped;
    - own `altFt: 0` → nothing dropped, all `#ffffff`.
  - `FlightReplayRadar`:
    - records at 0 (regional block A), 60000 (block A again, new intensity), 120000 (CONUS block B);
    - `at(90000).blocks` holds A with the 60000 intensity;
    - `at(60000 + 900001)` drops A and keeps B;
    - a sequence `at(130000)`, `at(10000)`, `at(130000)` gives the same keys and intensities as a fresh `new FlightReplayRadar(records).at(130000)` ("seek equals fresh build");
    - a repeat `at` with the same ms → `changed === false`.
  - `metarAt` / `stationCats`: two KLKR reports at 1000 and 5000 → `metarAt(w, 'KLKR', 4000).ms === 1000`; `stationCats(w, 500)` is empty.
- [ ] **Step 2:** Run `npx vitest run tests/cockpit/flight-replay-layers.test.js`. Expected: FAIL (file missing).
- [ ] **Step 3:** Implement the file to the interfaces above.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Commit `feat(debrief): parse recorded traffic, radar and METARs for the replay (pure)`.

### Task 2: Streaming loader

**Files:**
- Modify: `web/cockpit/flight-replay-layers.js` (add the loader).
- Test: `tests/cockpit/flight-replay-layers-load.test.js`.

**Interfaces — Produces:**
- `FlightReplayLayers.companionNames(csvName: string) -> { traffic, weather } | null`
  - null unless `csvName` matches `/^[A-Za-z0-9_-]+\.csv$/`.
  - Otherwise `{ traffic: '<stem>_traffic.ndjson', weather: '<stem>_weather.ndjson' }`.
- `FlightReplayLayers.BASE = 'http://localhost:9090/flights/'`.
- `async FlightReplayLayers.streamLines(url, { maxBytes, stallMs, signal, onLine }) -> { status: 'ok' | 'part' | 'none', bytes }`
  - Return `'none'` on a non-OK response or a network error.
  - A `Content-Length` above `maxBytes` is logged, and reading still runs up to `maxBytes`, then `'part'`. As the spec says, the replay shows what it has.
  - Read with `response.body.getReader()` and `TextDecoder` (`stream: true`). Split on `\n`, call `onLine` for each complete line, and the final unterminated line at the end.
  - Stop with `'part'` when the bytes read pass `maxBytes`, or when `stallMs` passes with no chunk (a timer reset per chunk; `reader.cancel()`).
  - Yield to the event loop (`await new Promise(r => setTimeout(r, 0))`) after each chunk.
  - An `AbortSignal` abort → `'part'` and no further `onLine` calls.
  - Never throws.
- `async FlightReplayLayers.load(csvName, { signal, onStatus }) -> { traffic: snaps[], weather: w, status: { traffic, weather } }`
  - Streams both files at once.
  - `onStatus(kind, status)` is called for `'traffic'` / `'weather'` when each ends.
  - Calls `finishWeather`. Logs one `DiagLog.log('debrief', …)` line per file: status, bytes, bad lines, and for weather `t0 * 1000` minus the first traffic `ms` when both exist.
  - **Ruling:** that difference stands in for the spec's "median offset", which would need the raw CSV rows the replay does not keep. It is a drift indicator, not a correction; if wrong, only the diagnostic is coarser. The builder updates the spec's Clocks paragraph to match.
  - A weather file whose stream is `'ok'` but which yields no radar and no METAR is reported as `'none'`.

- [ ] **Step 1: Write the failing tests.** Use a fake `fetch` returning `{ ok, status, headers: { get }, body: { getReader } }`, with a reader that yields `Uint8Array` chunks from `TextEncoder`. Assertions:
  - A line split across two chunks arrives whole. A final line with no `\n` is delivered.
  - 404 → `'none'`. `Content-Length` 200 with `maxBytes` 100 and a 200-byte body in 50-byte chunks → `'part'`, with `bytes <= 150`.
  - Chunks totalling 150 bytes with `maxBytes` 100 → `'part'`.
  - A reader that never resolves, with `vi.useFakeTimers()` and `stallMs` 15000 advanced → `'part'`, and `cancel` is called.
  - Aborting the signal after the first chunk → `'part'`, and no `onLine` after the abort.
  - `companionNames('../x.csv')` → null. `companionNames('20261218_KLKR-KTTA.csv').weather === '20261218_KLKR-KTTA_weather.ndjson'`.
  - `load()` with a weather body holding only a header → `status.weather === 'none'`.
- [ ] **Step 2:** Run `npx vitest run tests/cockpit/flight-replay-layers-load.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the test. Expected: PASS.
- [ ] **Step 5:** Commit `feat(debrief): stream the recorded traffic and weather files with size, stall and abort limits`.

### Task 3: Hide today's layers during a debrief

**Files:**
- Modify: `web/cockpit/map.js`
  - `beginDebrief` (~1461): after `this._debriefHold = true`, add the class `debrief-live-hidden` to `this.map.getContainer()`. If `this._trafficPopup` is open, close it (`this.map.closePopup(this._trafficPopup); this._trafficPopup = null`). Both go inside try/catch that logs `debrief`.
  - `endDebrief` (~1480): a new `step('live layers', …)` removes the class. It is the **first** step, so the later steps cannot skip it.
  - `_onTrafficTap`: return false at the top while `this._debriefHold`.
  - `className: 'live-radar-tiles'` in the `L.tileLayer` options of `this.radarLayer` (~894) and `InetRadarSource._buildLayers` (~79).
- Modify: `web/cockpit/fisb-nexrad.js` (~1115, ~1142): `className: 'cb-build'` on the CB hull `L.polygon` and the storm-motion `L.polyline`.
- Modify: `web/cockpit/lightning.js`: once its canvas renderer is on the map, its container gets the class `live-lightning`. Verify against `web/lib/leaflet.js` which Renderer property or event exposes the container (`_container` / `getContainer` / the `'add'` event) and use that.
- Modify: `web/cockpit/vector-map-layers.js` `_upsertWxDot`: `className: 'live-wx-dot'` on the circleMarker. It uses the default SVG renderer, so the class reaches the path.
- Modify: `web/style.css`: under `.debrief-live-hidden`, each of `.traffic-icon`, `.fisb-nexrad-canvas`, `.live-radar-tiles`, `.cb-build`, `.cb-build-label`, `.live-lightning`, `.live-wx-dot`, `.radar-loop-controls` gets `display: none !important`.
- Test: extend `tests/cockpit/map-debrief.test.js`. New `tests/cockpit/debrief-live-hidden-style.test.js` checks the CSS text. Add a small assertion test for the fisb-nexrad, lightning and vector-map-layers option changes, reading the source or using the existing harness that fits.

**Interfaces — Produces:** the class name `debrief-live-hidden` on `cockpitMap.map.getContainer()` for exactly the life of the debrief hold.

- [ ] **Step 1: Write the failing tests.**
  - `beginDebrief` adds the class; `endDebrief()` removes it.
  - `_abortDebrief()` removes it.
  - With `_removeDebriefListener` stubbed to throw, `endDebrief()` still removes it.
  - With `map.setView` throwing, it is still removed.
  - `beginDebrief` refused (`debriefBlocked()` true) → no class.
  - `_onTrafficTap({x,y})` returns false while debriefing, with a marker at that point.
  - An open `_trafficPopup` is closed by `beginDebrief`.
  - The style test: each of the eight selectors appears under `.debrief-live-hidden` with `display: none !important`.
  - `radarLayer` and the `InetRadarSource` layers are created with `className: 'live-radar-tiles'`. Use a fake `L.tileLayer` that records its options.
- [ ] **Step 2:** Run `npx vitest run tests/cockpit/map-debrief.test.js tests/cockpit/debrief-live-hidden-style.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run those tests, plus `npx vitest run tests/cockpit/traffic-render.test.js tests/cockpit/fisb-nexrad-loop.test.js`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(debrief): hide today's traffic, radar, lightning and METAR dots while a replay holds the map`.

### Task 4: Draw the recorded layers and add the switches

**Files:**
- Modify: `web/cockpit/flight-replay.js`
  - `start({ data, momentMs, onEngine, onAbort, name })`: builds the layers and switches, then starts `FlightReplayLayers.load(name, { signal })` with a new `AbortController`. Loading must not delay or fail `start()`. A rejected or thrown load leaves both switches `NONE`.
- Modify: `web/cockpit/flight-plots.js` ~358: pass `name: this._name`.
- Modify: `web/style.css`: `.fr-traffic` and its labels, `.fr-radar`, `.fr-wx-dot`, the switch buttons `.fr-layer`, `.fr-layer.fr-on`, `.fr-layer[disabled]`.
- Test: `tests/cockpit/flight-replay-layers-draw.test.js`, extending the fakes in `tests/cockpit/flight-replay.test.js`.

**Interfaces:**
- Consumes: Task 1 (`trafficAt`, `styleTraffic`, `FlightReplayRadar`, `stationCats`, `metarAt`) and Task 2 (`load`, `companionNames`).
- Uses `window.app?.fisbNexrad?._drawToTarget(target, ['conus','regional'], blocks)` for the radar, and `CockpitMap._trafficSvg(hdg, color, false)` for the arrow (numbers and a colour constant only).
- Produces for Task 5:
  - `flightReplay.metarFor(icao) -> { atMs, metar } | null`. null unless the replay is active and `this._cm.isDebriefing()`. `metar` is the `metarAt` record or null.
  - The replay calls `window.app?.airportPopup?.replayMomentChanged?.()` from `_render`, guarded, and `window.app?.airportPopup?.replayEnded?.()` from `_teardown`.
  - On start the replay calls `window.app?.airportPopup?.setReplayWx?.((icao) => this.metarFor(icao))`, and in teardown `setReplayWx(null)`.

**Switches:**
- `TRAFFIC` and `WEATHER` buttons (`fr-btn fr-layer`) at the end of `row1`, before `Engine`.
- Text: `TRAFFIC` / `WEATHER`, followed by a state: `…` (loading, disabled), `NONE` (disabled), `PART` (tappable), or nothing.
- `fr-on` when on. The tap toggles and saves `flytab_replay_traffic` / `flytab_replay_weather` ('1'/'0'; absent means on).

**Drawing** (only while active, not suspended, and the switch is on):
- **Traffic:** an `L.layerGroup`. Markers keyed by `icao`, moved with `setLatLng`, the icon rebuilt only when `hdg|color|altLabel|cs` changes. Own position and altitude come from `positionAt` and `barValues(...).altFt`, with null when `pos.noFix`. The band comes from `CockpitConfig.raw?.traffic`, with defaults 5000/5000 as `map.js` ~1622. The icon is built from DOM nodes; labels use `textContent`. `interactive: false`.
- **Radar:** one `<canvas class="fr-radar">` in `map.getPanes().overlayPane`, sized to `map.getSize()`. Redrawn when `FlightReplayRadar.at(ms).changed` and on `moveend` / `zoomend` / `resize`. Handlers return at once when `!this._active`.
- **METAR dots:** an `L.layerGroup` of `L.circleMarker` (`className: 'fr-wx-dot'`, `interactive: false`, radius 6, colour from `VectorMapLayers.prototype._catColor(cat)`). Positions come from `window.app?.vectorLayers?._aptPositions.get(icao)`; a station without a position is skipped. Rebuilt only when the `stationCats` map differs from the last one drawn.
- **Suspend** leaves the layers in place; the map is covered. Since the replay's track does the same, this departs from the spec's lifecycle table. **Ruling: kept like the track, which costs nothing if wrong**; the builder updates that table row in the spec.

**Teardown additions** (each as its own `step`): abort the controller, remove the two layer groups and the canvas, `off` the three map listeners, `setReplayWx(null)` and `replayEnded()`, then drop the parsed data.

- [ ] **Step 1: Write the failing tests.** Use fake map, L and fetch, and synthetic files.
  - `start()` returns true before the load resolves. The switches show `TRAFFIC …` and are disabled.
  - After the load: snaps at moment `m` draw one marker per styled target. A callsign `'<b>x'` is dropped by the pattern. A target `cs: 'N12'` is shown via textContent, and no element's `innerHTML` contains `<b>`.
  - A WEATHER tap removes the radar canvas and the dots, writes `'0'` to `flytab_replay_weather`, and a second tap restores them.
  - A saved `'0'` at start keeps that layer off.
  - "Abort mid-load": `start()`, then `cockpitMap._abortDebrief()` before the fake fetch resolves:
    - the AbortController is aborted;
    - no layer, canvas or map listener remains;
    - resolving the fetch afterwards draws nothing;
    - `setReplayWx` was last called with null.
  - `stop()` gives the same result.
  - A 404 for traffic → `TRAFFIC NONE` disabled, while weather still draws.
  - The radar canvas is not redrawn on a tick where `changed` is false: spy on `_drawToTarget`.
  - `metarFor('KLKR')` returns the record in effect, and null after `stop()`.
- [ ] **Step 2:** Run `npx vitest run tests/cockpit/flight-replay-layers-draw.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run that test plus `tests/cockpit/flight-replay.test.js`, `tests/cockpit/flight-plots-page.test.js` and `tests/cockpit/flight-debrief.test.js`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(debrief): recorded traffic, ADS-B radar and METAR dots on the replay, with TRAFFIC and WEATHER switches`.

### Task 5: Recorded METAR in the airport panel, manual, version, build

**Files:**
- Modify: `web/cockpit/airport-popup.js`
  - `setReplayWx(fn)` stores `fn` or null.
  - `show(airport)`: first, `const r = this._replayWx?.(airport.icao)`, inside try/catch where an error means null. When r is non-null:
    - build `wx = r.metar ? { metar: { raw: r.metar.raw, decoded: r.metar.decoded, fetched_at: new Date(r.metar.ms).toISOString() }, source: 'recorded', taf: null, nowMs: r.atMs } : null`;
    - call `_showPanel`, or the Leaflet popup when there is no panel;
    - set `this._replayIcao = airport.icao` and `this._replayShownMs = r.metar?.ms ?? null`;
    - return **without** starting the FIS-B, internet-METAR or network listeners or the TAF fetch, after stopping any that a previous `show()` started.
  - With r null, `show()` is unchanged; it also sets `this._replayIcao = null`.
  - `_weatherHtml`:
    - `source === 'recorded'` gives the label `RECORDED`;
    - the time and age line uses `wx.nowMs ?? Date.now()` as now;
    - a recorded section starts with `<div class="wx-recorded-hdr">RECORDED · METAR in effect at HH:MMZ</div>`, the time taken from `nowMs` in UTC.
  - With r non-null and `r.metar` null, the WX pane shows `No METAR from <ICAO> received by HH:MMZ on this flight.`, with the ICAO through `_esc`.
  - `replayMomentChanged()`: if the panel is open and `this._replayIcao` is set, ask `_replayWx(icao)`. If the record's `ms` differs from `_replayShownMs`, or r is null, re-render only the WX pane (`.apt-tab-pane[data-pane="wx"]`).
  - `replayEnded()`: if the panel is open and `this._replayIcao` is set, `close()`.
  - Verify that every recorded string reaching `_weatherHtml` (`raw`, `cb_skies`, any decoded string) goes through `_esc`; fix any path that does not.
- Modify: `docs/user-manual.md`, replay section. Copy:
  - TRAFFIC and WEATHER switches; `…` / `NONE` / `PART`.
  - "During a replay the map shows the traffic, ADS-B radar and METAR dots recorded on that flight, at the replay's moment; today's traffic, radar, lightning, storm build-ups and METAR dots are hidden until the replay ends."
  - "Tap an airport to see the METAR in effect at that moment (RECORDED); TAFs are not recorded."
  - "PIREPs and advisories on the map during a replay are today's, not the flight's."
- Modify: `web/app.js` line 6 → `'v13.66'`. Then `bash build.sh`, then `git checkout -- android/capacitor.settings.gradle`.
- Test: `tests/cockpit/airport-replay-wx.test.js`, using the harness style of `tests/cockpit/airport-taf.test.js`.

- [ ] **Step 1: Write the failing tests.**
  - With `setReplayWx(() => ({ atMs: Date.UTC(2026,11,18,19,42), metar: <KLKR record, raw 'KLKR 181935Z <script>x</script>'> }))`, `show({icao:'KLKR',…})` renders:
    - `RECORDED · METAR in effect at 19:42Z`;
    - the source label `RECORDED`;
    - no `<script>` element, with the raw text visible as text;
    - no TAF;
    - `fetch` never called, and `_fisbClient.getMetar` never called.
  - `metar: null` → `No METAR from KLKR received by 19:42Z on this flight.`
  - `setReplayWx(null)` → `show()` takes the live path; the existing `airport-taf` tests still pass.
  - `replayMomentChanged()` with a newer record re-renders the WX pane. With the same record it does not touch the DOM: spy on the pane's `innerHTML` setter, or compare node identity.
  - `replayEnded()` closes a panel opened in replay mode, and leaves open a panel opened live.
  - The hook throwing → the live path is used.
- [ ] **Step 2:** Run `npx vitest run tests/cockpit/airport-replay-wx.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement, and write the manual text.
- [ ] **Step 4:** Run `npm test`. Expected: all pass, except the known pre-existing skip.
- [ ] **Step 5:** Bump the version, build, and check the APK:
  - `ls ~/flytab/flytab-debug-v13.66.apk` exists;
  - `unzip -p ~/flytab/flytab-debug-v13.66.apk assets/public/cockpit/flight-replay-layers.js | head -3` prints the file header;
  - `cmp docs/user-manual.md web/user-manual.md` is silent;
  - `git status` shows no `capacitor.settings.gradle`.
- [ ] **Step 6:** Commit `feat(debrief): recorded METAR in the airport panel during a replay; manual (v13.66)`.

**Not testable here (for the tablet check, with Dana's OK):**
- A normal airport tap still opens the panel, with and without a replay (the tap-handler regression rule).
- The look of the switches, recorded radar, traffic and dots.
- `getReader` streaming in the WebView on a 28 MB file.
- Live layers returning after Done and after the fail-safe.
