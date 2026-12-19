# Debrief replay: recorded weather and traffic — design

Date: 2026-12-19. Builds on `2026-12-18-flight-debrief-replay-design.md` (the replay itself).

## Intent

Dana replays flights afterwards for self-improvement. A replay should show what the pilot had in the air at each moment: the traffic around the aircraft and the ADS-B radar picture. Each can be switched on and off from the replay bar ("Plan to add weather and traffic. Add the ability to turn on and off weather and traffic display", 2026-12-19).

## Goals

- During a replay, draw the **recorded** traffic and the **recorded** FIS-B NEXRAD radar for the replay's moment. They move with play, seek and the speed setting.
- Tapping an airport during a replay shows the METAR that was in effect at the replay moment, as received during the flight ("I would like to click on an airport and see the metar at the time", Dana 2026-12-19).
- Draw the recorded METAR station dots, coloured by the flight category in effect at the replay moment, in place of today's (Dana chose this, 2026-12-19: "A: I like that idea").
- Add two switches to the replay bar, **TRAFFIC** and **WEATHER**, to show or hide each recorded layer.
- While a replay is on the map, hide the **live** traffic and the **live** radar, so today's data never mixes with the flight's. Every way out of the replay brings them back.

## Non-goals (this round)

- Recorded PIREPs, AIRMET/SIGMET/CWA, winds and NOTAMs. Recorded TAFs do not exist (the weather recorder writes none). They are in the weather file and come in a later round, after this one is seen on the tablet.
- Tapping a replayed target to get a popup.
- A radar loop inside the replay. The radar simply follows the replay clock.
- Any change to the recorders or to the files they write.

## Anti-goals (failure even if it works)

- **Anything that can leave the live map degraded for a flight.** That includes live traffic or radar staying hidden, a setting being changed, or a timer left running. FlyTab "must be bullet proof for flights".
- Today's data drawn as if it were the flight's.
- A replay that stalls or freezes the app while a big weather file loads.
- Recorded text (callsigns) reaching `innerHTML`.

## Approaches considered

Dana chose **1** (2026-12-19, "yes").

1. **Hide the live layers and draw the recorded ones on top (chosen).**
   - The map shows only the flight's data.
   - Cost: the live layers must come back on every exit.
2. **Draw the recorded layers over the live ones.**
   - Simpler, but today's radar and traffic mix with the flight's, which defeats the purpose.
3. **A separate map for replays.**
   - The live map would never be touched. Rejected: it means building and maintaining a second map.

## What is recorded (checked against the 12-18 KLKR–KTTA files, kept local only)

**Engine CSV.**
- `FlightPlotsData.parseCsv` turns `date` + `Zulu_Time` into `times`, in epoch ms (UTC).
- The replay clock (`FlightReplay`) runs in the same ms.

**`<stem>_traffic.ndjson`** (5.9 MB for a 1 h flight). Written by `flight-recorder.js` (~716-735).
- One line per snapshot: `{"t":<csv row index>,"ts":<epoch ms>,"targets":[{icao,cs,lat,lon,altFt,spdKts,hdg,squawk}]}`.
- A snapshot is taken about every 5 s, and only when at least one target exists. Targets older than 30 s are left out.
- **Align on `ts`.** `t` is a row count, not time.

**`<stem>_weather.ndjson`** (28 MB for that flight). Written by `shared/fisb-logger.js`.
- Line 1 is the header `{version, flight, dep_at, t0}`, where `t0` is **epoch seconds**.
- Every other line has `t`, **seconds since t0** (floored), and a `type`.
- NEXRAD lines are `{"t","type":"nexrad","dataTime","blocks":[{lat,lon,h,w,intensity[],radarType,scale}]}`, with about 3.7 blocks per line. NEXRAD is 13 MB of the 28 MB. The rest is NOTAM (8 MB), METAR (6 MB) and PIREP.
- The file is renamed to `<stem>_weather.ndjson` when the flight stops. A flight that was not stopped cleanly keeps its start-time name, and its weather is not found (the replay then says so; see below).

**Clocks.** The CSV time is the Dynon EMS clock; traffic `ts` and weather `t0` are the tablet's clock. Measured on three real flights (12-17, 12-18 ×2, by matching traffic `t` to the raw CSV row): the tablet stamps are 3–4 s later than the CSV row (5th–95th percentile 2.3–4.4 s), which includes the wait for the snapshot after the row. At 150 kt that is under 0.2 nm. **No calibration this round** (my call); the loader logs the weather `t0` minus the first traffic snapshot time to `DiagLog` as a drift indicator (it is not a correction), so a drifting clock shows up.

**Where the files are.** Both sit next to the CSV in `Documents/FlyTab/flights/` and are served read-only by the tablet's file server at `http://localhost:9090/flights/<name>`.

## Design

### 1. Loading (new `web/cockpit/flight-replay-layers.js`, pure parsing in `FlightReplayLayers` statics)

**Names.** `FlightReplay.start()` gets a new `name` parameter (the CSV name `FlightPlots` opened); it does not receive it today.
- Companion names come from the CSV name: `<stem>_traffic.ndjson`, `<stem>_weather.ndjson`.
- The stem is the CSV name the page already accepted with `NAME_RE`, minus `.csv`.
- Nothing else from the file system is used to build a URL.

**When.**
- Both files load when a replay starts, in the background, after the map is shown. The replay is usable at once.
- Until a file has loaded, its switch shows `…`. When the replay ends, the load is aborted with an `AbortController`.

**Streaming.**
- Read through `response.body.getReader()` and a `TextDecoder`, splitting into lines.
- A weather line is passed to `JSON.parse` only if it contains `"type":"nexrad"`. The header line is always parsed.
- Parsing yields to the event loop between chunks, so the UI never blocks for long.
- Size caps: weather 120 MB, traffic 40 MB, checked against `Content-Length` first (the file server sends it and streams the file) and again while reading. Past a cap the load stops and keeps what it has, and the switch shows `PART`.
- A stall timeout: no bytes for 15 s aborts the load and keeps what it has (`PART`).
- A later header line (an in-flight app restart within the same minute appends a new header to the same file) resets `t0` for the lines after it.

**Parsed shapes**, held in memory only.
- Traffic: an array of `{ ms, targets:[{icao, cs, lat, lon, altFt, hdg}] }`, sorted by `ms`.
  - Targets without a finite lat/lon are dropped. `hdg` and `altFt` are forced to finite numbers (`hdg` is put into the arrow's SVG string; a non-number becomes 0, and `altFt` becomes null), so no recorded text reaches HTML.
  - The recorder writes a missing target altitude as 0: `altFt` 0 is treated as unknown (null).
  - `cs` is kept only if it matches `/^[A-Z0-9-]{1,8}$/i`; otherwise it is ''.
- Radar: an array of `{ ms, blocks }`, sorted by `ms`.
  - `ms` is `(t0 + t) * 1000`.
  - Each block is stored in the live store's shape `{latN: lat, lonW: lon, height: h, width: w, intensity: Uint8Array, radarType, scale, received_at: ms}`. It is accepted only if the numbers are finite, `intensity.length === 128`, and h and w are positive.

**Bad input.**
- A malformed line is skipped and counted. The count goes to `DiagLog`.
- A 404 or network error marks that layer `NONE`. The other layer is unaffected.

### 2. Picture at a moment

**Traffic at ms.**
- Use the latest snapshot with `snap.ms <= ms` and `ms - snap.ms <= 15000`. With none, show no targets.
- Apply the same altitude band as the live map (`CockpitConfig.raw.traffic.maxAboveAlt` / `maxBelowAlt`), relative to the recorded `altitude_ft` at the replay row.
- Colour each target by the live map's rules, using the recorded own position and altitude: red within 1 nm and 500 ft, amber within 3 nm and 1000 ft, otherwise white.
- If the own altitude or position is missing, there is no band filter and every target is white. The recorder writes a missing own altitude as 0, so an `altitude_ft` of 0 or below counts as missing.
- A target with an unknown altitude is always shown, white, with no altitude label.

**Radar at ms** (a block map keyed `${product},${latN},${lonW}`, as the live store is).
- Apply every record with `ms <= replay ms`, in order; a later block replaces the earlier one under the same key.
- Then drop the blocks that the live hold rules would have expired at that moment: Regional after 15 min, CONUS after 30 min (`FisbNexrad.REGIONAL_HOLD_MS` / `CONUS_HOLD_MS`).
- Playing forward applies only the new records. A backward seek rebuilds from the start; 9,400 records take a few ms.
- The result is what the live store would have held at that moment.

### 3. Drawing

**Traffic.**
- Draw in a `L.layerGroup` owned by the replay.
- Each target is an `L.marker` with an `L.divIcon` of class `fr-traffic`. Its arrow comes from `CockpitMap._trafficSvg(hdg, colour, false)`, which only takes numbers and a colour constant.
- Altitude (relative, in whole feet with a sign, like the live map) and callsign are added as DOM nodes with `textContent`, never as HTML.
- Markers are kept by `icao` and moved, not rebuilt, as the live map does.
- `interactive: false`, so a tap goes to the map as usual.

**Radar.**
- Draw on the replay's own `<canvas>` (class `fr-radar`) in the overlay pane, below the replay track and marker.
- Drawn with the live `FisbNexrad` instance's `_drawToTarget({map, canvas, ctx}, ['conus','regional'], blockMap)`, as `RadarPage` already does. It reads only `_opacity` from the instance and writes nothing to it for a non-main target.
- Redraw when the block map changes and on map `moveend` / `zoomend` / `resize`. Not every tick. The handlers must tolerate running during teardown: on a fail-safe abort, `endDebrief`'s `setView` fires `moveend` before the replay's teardown.
- The replay's canvas is sized and positioned by the replay itself (the live canvas is twice the map size) and never uses the class `fisb-nexrad-canvas`, which the live hide targets. `_drawToTarget` sets `canvas.style.transform` on it.
- If `window.app.fisbNexrad` is missing, the radar is not drawn; METAR dots still are.

**Order on the map, bottom to top:** chart tiles, recorded radar, the replay track, recorded traffic, the REPLAY marker, the bar.

### 4. Switches on the bar

- **What:** two buttons, `TRAFFIC` and `WEATHER`, in the bar's control row. Each has the replay bar's touch size and is wired with `wireTap`.
- **Shown state:** ON (filled) / OFF, or a reason that is greyed and not tappable: `…` while loading, `NONE` when there is no file or no data, `PART` when a cap was hit. `PART` is still tappable.
- **Off:** turning a switch off removes that recorded layer from the map; turning it on draws it again for the current moment.
- **Saved:** in `localStorage` keys `flytab_replay_traffic` and `flytab_replay_weather` ('1'/'0'; on by default), like `flytab_replay_speed`. No other setting is written.

### 5. Hiding the live layers

**Mechanism.**
- `CockpitMap.beginDebrief` adds the class `debrief-live-hidden` to the map container, after `_debriefHold` is set.
- `endDebrief` removes it, as its own `step(...)` so that a failure elsewhere cannot skip it.
- Every exit from a replay goes through `endDebrief`: Done, the tab bar, the Engine view's end, and the fail-safe `_abortDebrief`. The class is not persisted, so an app restart also clears it.

**CSS hides only these,** under `.debrief-live-hidden`, with `display: none !important` (Leaflet writes inline opacity on tile layers, so opacity cannot be used):
- `.traffic-icon`;
- `.fisb-nexrad-canvas`;
- the live internet radar tile layer (`map.js` ~894) and the radar loop's internet frame layers (`InetRadarSource._buildLayers`, ~79). Both get `className: 'live-radar-tiles'` in their `L.tileLayer` options;
- the CB build-up hulls, storm-motion arrows and labels (`fisb-nexrad.js` ~1110-1145): the hull `L.polygon` and arrow `L.polyline` get `className: 'cb-build'`; the label already has `cb-build-label`;
- the live lightning layer (`lightning.js`, its own `L.canvas` renderer): its container gets the class `live-lightning`;
- today's METAR text labels `.wx-label-stack` and CB/TCU markers `.cb-tcu-label` (`vector-map-layers.js`);
- the radar loop's control panel `.radar-loop-controls` (it sits in the map container, would keep stepping through today's frames, and overlaps the bar). The loop itself keeps running underneath.

Files touched for the hide: `map.js` (class add/remove, two `className`s, the traffic-tap guard, closing an open traffic popup), `fisb-nexrad.js` (two `className`s), `lightning.js` (one class), `vector-map-layers.js` (METAR dot class; the CB/TCU hit-test is skipped while the container has the class), `style.css`.

**What it does not touch.** It changes no layer state, opacity, timer, setting or listener. Live data keeps arriving and is drawn as usual underneath; it is simply not shown. Removing the class shows the current state at once.

**Taps.** `_onTrafficTap` returns no hit while `this._debriefHold` is set, so a tap cannot open a popup for a hidden live target. An open traffic popup is closed when the debrief begins.

**Not hidden in this round:** PIREPs, advisories, TFRs and airspace. They stay live. The manual says so: "PIREPs and advisories on the map during a replay are today's, not the flight's." (Today's METAR dots are hidden; see 5a.)

### 5a. Recorded METARs (airport panel and station dots)

**Parsing.** Weather lines with `"type":"metar"` are parsed too (6 MB of the 12-18 file: 14,162 lines, 1,880 distinct reports from 827 stations). Each is kept as `{ ms, icao, raw, observedAt, cat, decoded }`, where `decoded` holds the recorded fields (`wind_dir`, `wind_speed`, `wind_gust`, `wind_variable`, `visibility_sm`, `visibility_plus`, `ceiling_ft`, `temp_c`, `dewpoint_c`, `altimeter`, `cb_skies`, `observed_at`, `flight_category` from `cat`) in the shape the live FIS-B client hands the airport panel. Repeats of the same `icao` + `observed_at` are dropped, keeping the first receipt. `icao` must match `/^[A-Z0-9]{3,4}$/`; `cat` must be one of VFR / MVFR / IFR / LIFR or it becomes null; `raw` is capped at 1,000 characters. Stored per station, sorted by `ms`.

**In effect at ms:** the station's latest report with `ms <= replay ms` (received, not observed, time: what the pilot could have seen). None: no report.

**Airport panel.**
- `AirportPopup` gets one hook: `setReplayWx(fn)`, where `fn(icao)` returns `null` when no replay is on the map (then the panel is exactly as today), or `{ atMs, metar, loading }` during a replay: `metar` null when none was received yet, `loading` true until the replay's recorded-file load has resolved (false after, whatever its result). The replay calls the panel's `replayMomentChanged()` when that load resolves, as well as on every moment change. `FlightReplay` sets it on start and clears it in its teardown; the hook also returns null whenever `cockpitMap.isDebriefing()` is false, so a missed clear cannot leave recorded weather showing.
- During a replay the WX section shows a heading **RECORDED · METAR in effect at HH:MMZ** and the recorded METAR through the panel's existing METAR rendering, with its age at that moment; or "No METAR from KXYZ received by HH:MMZ on this flight." While `loading` is true it shows "Recorded weather is loading…" instead. No TAF is shown, and the live sources (cache, internet, FIS-B, the TAF fetch and the network and FIS-B listeners) are not consulted or started for that panel.
- While the panel is open and the replay moves past a newer report for that station, the WX section re-renders.
- When the replay ends (any exit, including the fail-safe abort), a panel that is showing recorded weather is closed.
- The three tap handlers in `app.js` are not changed. The airport-tap regression rule still applies, because the panel changes: a normal airport tap must be confirmed on the tablet both with and without a replay on.
- Recorded `raw` text reaches the panel only through its escaping path (`AirportPopup._esc` or `textContent`); the builder verifies that the existing METAR rendering escapes `raw` and every decoded string field, and adds a test with markup in `raw`.

**Station dots.**
- During a replay, today's METAR dots are hidden (`VectorMapLayers._wxDotsLayer` gets a class on its markers, or its pane; CSS under `.debrief-live-hidden`, as in section 5).
- The replay draws its own dots (class `fr-wx-dot`) for every station whose in-effect report exists at the moment, coloured by `cat` with the same colours as the live dots, drawn by the replay in a `L.layerGroup` with `interactive: false`; airport taps go to the map as usual. Redrawn only when a station's in-effect report changes.
- Under the WEATHER switch, with the radar.

### 6. Lifecycle

| Event | What happens |
|---|---|
| Replay `start` | Create the layers. Start both loads. Apply the saved switch states. |
| `suspend` (Engine view) | Leave the recorded layers on the map (the Engine view covers it), as the replay track stays; they are not redrawn while suspended. Loads keep going. (Plan ruling, Task 4: changed from "remove both layers".) |
| `resume` | Draw the switched-on layers for the moment (a map move made while suspended is redrawn then). |
| `stop` / fail-safe abort | Abort the loads. Remove the layers. Drop the parsed data and the canvas. Detach the map listeners. |

## Tests (vitest, synthetic data only — never a real recorded file)

- Parsing:
  - traffic and weather lines, including malformed lines, a missing header, a non-128 intensity, a bad callsign, and lines that are not NEXRAD;
  - `t0` in seconds giving `ms`.
- Traffic at a moment: the 15 s staleness limit, the altitude band, the colour rules, a missing own altitude.
- Radar at a moment:
  - replacement by key and the per-product expiry;
  - a backward seek equal to a fresh build;
  - playing forward applying only new records.
- Switch states: `…`, `NONE`, `PART`, ON/OFF persistence.
- `map.js`:
  - the class is added on begin and removed on `endDebrief` and on `_abortDebrief`, even when another step throws;
  - `_onTrafficTap` returns nothing while debriefing;
  - the radar tile layers carry `live-radar-tiles`.
- Recorded callsign text never in `innerHTML`: a callsign of `<img onerror>` stays text, or is dropped by the pattern.
- Stop during a load aborts the fetch and leaves no layer, canvas or listener behind.

## Left to the builder

- Exact bar layout of the two switches within the existing rows.
- The chunk size and yield method for streaming.
- Whether the parse helpers sit in `flight-replay-data.js` or the new file. Keep parsing pure and testable either way.

## Calls I made (Dana to check)

- PIREPs and advisories stay live this round, with a manual note.
- The METAR in effect is chosen by received time, not observed time, and repeats are dropped.
- An airport panel showing recorded weather closes when the replay ends.
- Traffic older than 15 s is not shown.
- The switches are remembered between replays and are on by default.
- Size caps are 120 MB for weather and 40 MB for traffic, with a 15 s stall timeout. Past either the replay shows what it has, marked `PART`.
- No clock calibration between the Dynon CSV time and the tablet's stamps (measured 3–4 s on three flights); the offset is logged.
- Live lightning, CB build-ups and the radar loop's control panel are hidden along with live radar and traffic.
- A recorded altitude of 0 (own or target) means unknown, because that is how the recorder writes a missing one.
- A weather file with a second header (in-flight app restart) is read across it.
