# Flight debrief: replay a flight on the map

Status: draft for Dana's approval (2026-12-18). Branch `feat/flight-debrief-replay`, from main `ebdd739` (v13.60).

## Intent

Dana wants to go over a flight afterwards, on the ground, for self-improvement: watch the flight play
back on the FlyTab map and go back and forth between that replay and the engine data **at the same
moment**. The engine data is the existing Flight Data page (MORE → Flight Data, engine charts); the
replay joins it, so Flight Data becomes the debrief tool.

The overriding rule (Dana): **FlyTab must be bulletproof for flights.** The debrief must not conflict
with the app in flight in any way.

## Goals

- Replay one recorded flight on the live FlyTab map: the whole track, a replay aircraft marker moving
  along it, play / pause, speed, and a scrubber over the whole flight.
- One shared moment between the two views: a spot tapped on an engine chart is where the replay
  aircraft is when you switch to the map; where you scrub or pause the replay is where the engine
  chart cursor is when you switch back.
- Maps render exactly as the live map does (charts, airspace, airports, overlays), because they are
  the live map.

## Non-goals (this step)

- Traffic and FIS-B weather / NEXRAD from the flight (the `*_traffic.ndjson` / `*_weather.ndjson`
  companions). Agreed as a later, separate step once this one has shown it leaves the live map alone.
- Use in flight. Approach / landing scoring, glidepath or centreline analysis. Editing or deleting
  recordings. A second map or a separate app.

## Anti-goals (a failure even if the replay works)

- Anything the replay does reaching the live pipeline: the replay must never feed the Stratux
  situation, `GpsSource`, `EngineClient`, the flight recorder, logbook auto-record, tablet fuel
  tracking, sticky-valve monitor, Engine ML, alerts, route passing, or any live layer.
- The live map left in a changed state after the debrief closes (auto-pan held, view not following
  own-ship, a stray layer, controls hidden), or the debrief able to stay on screen once a flight
  starts.
- Changing how the pilot's own two-finger follow hold behaves.
- Extra memory or timers that outlive the debrief (October 2026: a WebView renderer crash took
  FlyTab down in flight; fixed in v11.15 with a self-restart, but memory in this WebView matters).

## Approaches considered

1. **Draw the replay on the live map** — chosen by Dana. The Flight Data page steps aside to show
   the real map; the replay adds one layer of its own and a debrief-owned pause of auto-pan. Correct
   rendering for free; contact with live-map code limited to one layer and one switch.
2. Open a second `CockpitMap` inside the debrief — same rendering, but the class is written as a
   singleton and starts its own timers, radar/traffic fetches and listeners: roughly double memory
   and work in the flight app's WebView. Rejected.
3. A new plain Leaflet map with chart tiles only — fully separate, but no airspace / airports /
   overlays; the rendering is the non-trivial part (Dana). Rejected.
4. (Earlier) a separate debrief app — strongest isolation, but Dana chose to keep it in FlyTab and
   reuse the map.

Traffic + radar replay: deferred to a second step (Dana: "follow your recommendation").

## What exists today (facts the builder needs)

- **Recordings**: `/flights/<name>.csv` via the on-tablet file server (`localhost:9090`), one row a
  second. Position columns: `latitude`, `longitude` (degrees), `altitude_ft`, `speed_kts` (GPS ground
  speed), `course` (degrees true), `bank`, `pitch`, plus all engine columns. Row time comes from
  `Zulu_Time` (written only from the engine data, `flight-recorder.js:612`) with `date` (tablet clock);
  `FlightPlotsData.parseCsv` already turns a file into `times` (ms) + one series per column, numeric
  where it can. A row with no engine data has no time and is not readable (known recorder gap, not
  fixed here). Latitude / longitude are written with `||`, so a missing or 0 fix is a blank cell;
  altitude and speed default to 0. The recorder writes the Stratux position with no freshness check
  (`flight-recorder.js:638-639`), so a Stratux dropout records the last fix again and again.
- **Flight Data** (`web/cockpit/flight-plots*.js`): a full-screen page (`.logbook-page.fp-page`)
  over the map; hides Leaflet controls while shown (`_setMapControlsVisible(false)`). The one-flight
  view holds the parsed flight in `this._data` and the chart cursor time in `this._readoutT` (`null`
  before the first tap, and cleared again by Whole flight, `open()` and `hide()`). Lines break at gaps > 5 s (`GAP_MS`). Light theme, its own `--fp-*` tokens,
  "ground tool" type scale (Dana 2026-12-10).
- **Live map** (`web/cockpit/map.js`, `CockpitMap`, `app.cockpitMap`, Leaflet at `.map`): follows
  own-ship when `this._autoPan && !this._followHold && !CockpitMap.offScreen()`; a pilot two-finger
  touch or a drag of 20 px or more sets `_followHold` (`_holdFollow()`, map.js:1404-1423); the
  auto-pan button releases it (`releaseFollowHold()`), and when nothing is held it toggles auto-pan
  and saves it (`Settings.autoPan`, map.js:2007-2009).
  First fix and the return from off-screen (`flytab:screen` → `_onScreenChange`) re-centre on own-ship.
- **Flight state**: `app.flightRecorder.recording` (bool); live ground speed is on the Stratux
  situation (`sit.ground_speed`, knots). The recorder ignores ground speed on the home / backup
  Stratux (`_onHomeStratux()`, flight-recorder.js:1018-1023, 1083): standing still it can report
  80–300 kt.
- **Tab bar** (`tab-bar.js:95-115`): any tab tap hides every page, Flight Data included.
- **Logbook path**: PLOT ENGINE DATA opens Flight Data over the logbook page without hiding it
  (logbook.js:361); the logbook is a full-screen page (z-index 800).

## Design

### Entry and the two views

- The Flight Data one-flight view gets a **Map / Engine** switch in its title bar. Engine is today's
  view. Map opens the replay. There is no separate MORE item: Flight Data is the debrief's home, and
  the logbook's PLOT ENGINE DATA path reaches it as today. *(Claude's call.)*
- **Map** hides the Flight Data page without destroying it (its parsed data and chart state stay),
  restores the map's Leaflet controls, adds the replay layer and shows the playback bar.
  **Engine** removes nothing from the map except hiding the playback bar, and shows the page again.
  Switching back and forth costs no re-read of the file.
- Leaving the one-flight view (‹ Flights, ✕, or closing Flight Data) ends the replay: everything in
  "Close" below happens.
- **Tab bar**: any tab tap (LAYERS included) ends the debrief, as it closes Flight Data today. So no
  layer or setting can be changed from inside a replay. *(Claude's call.)*
- **From the logbook**: the Map view also hides the logbook page (without resetting it); Engine shows
  it again under Flight Data; closing returns to the logbook as today. *(Claude's call.)*
- A flight with no usable position rows: the Map switch is disabled with the reason "No GPS position
  in this recording".

### The shared moment

- One time value, owned by the one-flight view (`_readoutT`), is the moment for both views.
- Engine → Map: the replay aircraft is placed at the row nearest `_readoutT`; with no cursor yet, at
  the first row with a position.
- Map → Engine: the moment where the replay is paused or scrubbed becomes `_readoutT`; the engine
  view shows its cursor there and, if that moment is outside the zoomed chart window, moves the window
  to include it (zoom level kept).

### Map view

- **Replay layer** (one Leaflet layer group, added on open, removed on close):
  - the whole track as a line, broken at gaps > 5 s, at rows without a position (lat/lon blank,
    non-numeric or both 0), at a **frozen position** (lat/lon unchanged for more than 5 s while the
    row's `speed_kts` is above 30 — a Stratux dropout), and at a jump between consecutive rows that
    implies more than 400 kt; drawn in the replay colour. During a break the replay aircraft is
    shown greyed at its last good position with "No GPS position" on the bar. *(Thresholds: Claude's
    call.)*
  - the part already flown up to the moment, drawn stronger, so progress reads at a glance;
  - the **replay aircraft** marker at the moment, rotated by `course`, clearly unlike the live
    own-ship marker (different shape and colour, labelled "REPLAY") so the two are never confused.
- **Playback bar** along the bottom, over the map: play / pause, speed **1× · 4× · 16× · 60×**, a
  scrubber spanning the whole flight, and at the moment: Zulu time, altitude, ground speed, and a few
  engine values (RPM, MP, fuel flow, hottest CHT). The **Engine** button sits on the bar too.
  *(Speeds and bar contents: Claude's call.)*
- **View**: on first open the map fits the whole track. While playing, the map keeps the replay
  aircraft in view; a pilot drag stops that until a "Follow replay" button is tapped. Close restores
  the map centre and zoom it had before the debrief opened. *(Claude's call.)*
- Playback advances by flight time: at 16×, one second of wall time moves the moment 16 s. A gap in
  the recording is crossed, not waited out. At the end it stops on the last row.
- The instrument strip and status bar keep showing live data (the tablet on the ramp); only the
  playback bar shows replay values.

### Contact with the live map — the whole of it

1. Add and remove the replay layer group.
2. A **debrief hold** on auto-pan: a new flag in `CockpitMap`, separate from the pilot's
   `_followHold`, set by the debrief on open and cleared on close. While set, nothing re-centres on
   own-ship: the follow condition, the first-fix pan and the off-screen return all respect it.
   On open the map saves `_autoPan` and `_followHold`; while the debrief hold is set, `_holdFollow()`
   does nothing and the auto-pan button is hidden (so a drag in the replay, or a tap meant as "follow
   replay", can change neither, and `Settings.autoPan` is never written); on close both are put back
   exactly as they were. Outside a debrief, the pilot's two-finger / drag hold and the auto-pan
   button behave as today. *(Claude's call.)*
3. **Fail-safe inside `CockpitMap`**: the debrief hold clears itself — and asks the debrief to close —
   when a live Stratux situation reports ground speed ≥ 10 kt (not on the home / backup Stratux —
   the same rule the recorder uses), or the flight recorder starts. This lives in the map, not the
   debrief, so a debrief bug cannot leave the hold on.
4. Save and restore of centre / zoom (and `_autoPan` / `_followHold`, item 2) around the debrief.

Nothing else in `map.js` changes. The replay never calls into `StratuxClient`, `GpsSource`,
`EngineClient`, the recorder, logbook, fuel, sticky-valve, Engine ML, alerts, route table or any
other live layer.

### Guards (bulletproof rule)

- The Map view cannot open while `app.flightRecorder.recording` is true, or a live ground speed
  ≥ 10 kt was reported in the last 5 s by the aircraft Stratux (the home / backup Stratux's speed is
  ignored, as the recorder does, so the debrief works at home). The Map switch shows why ("Not
  available during a flight"). *(10 kt / 5 s and the home-Stratux rule: Claude's call — above taxi,
  below any flying speed; in the aircraft the recorder guard also covers every flight from engine
  start.)*
- If either becomes true while the Map view is open, the debrief closes itself at once: layer
  removed, hold cleared, view restored, Flight Data closed, live map following own-ship.
- Close is idempotent and runs every step even if an earlier one throws.

### Memory and timers

- The replay uses the flight already parsed by the one-flight view — no second read or parse.
- The track line is decimated for drawing (thousands of points, not tens of thousands).
- One playback timer, running only while playing in the Map view; stopped on pause, on switching to
  Engine, and on close. No listeners left behind (the Flight Data `_guard` / token patterns apply).

## Constraints

- Offline: everything comes from the tablet (recording file, map tiles); no network use.
- Light theme and Flight Data's ground-tool look (`--fp-*` tokens; Chart.js hex rules in CLAUDE.md).
  Touch targets as on the Flight Data page.
- Leaflet touch rules (CLAUDE.md "Leaflet Touch Handling"): no reliance on Leaflet click events;
  bar controls are DOM buttons with `wireTap`.
- `docs/user-manual.md` and `web/user-manual.md` updated identically in the feature commit; version
  bump + `build.sh`.
- `flypi_*` keys untouched. Any remembered preference (last speed) uses a new `flytab_replay_*` key.
- Real flight data never committed (the repo is public): tests use synthetic recordings.

## Testing

- Unit (vitest + jsdom): playback timing and speed; nearest-row lookup; the shared moment both ways;
  track segmentation (gaps, blank / 0 positions); guards (recording, ground speed fresh / stale);
  close running every step after a throw; the map's debrief hold and its fail-safe (≥ 10 kt on the
  aircraft Stratux, ignored on the home Stratux; recorder start); `_autoPan` / `_followHold` /
  `Settings.autoPan` identical before and after a debrief that included drags; frozen-position and
  jump segmentation; tab-bar tap and logbook path; no timer or listener left after close.
- Tablet, by hand (cannot be unit-tested): after closing the debrief the live map follows own-ship,
  the auto-pan button and two-finger hold behave as before, Leaflet controls are back, an airport tap
  still opens its popup; switching Map ↔ Engine repeatedly on a long flight (KORL, ~3 h) stays smooth
  and memory does not climb.

## Left to the builder

Colours (within the tokens), the replay marker's exact shape, the playback bar's layout, the
decimation method, and module / file names — following the existing Flight Data patterns.

## Later step (not now)

Traffic and NEXRAD as they were, from the companion logs, with the live traffic and radar layers
hidden while the debrief is open and put back exactly as they were.
