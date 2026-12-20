# Debrief replay: find weather/traffic files that kept their start-time name

Short design. Approved by Dana 2026-12-19 ("yes").

## Intent

The flight replay shows WEATHER (and sometimes TRAFFIC) as NONE for flights whose recorded
companion files were never renamed to the flight's route name. On the tablet (listed read-only
over ADB, 2026-12-19) this affects:

| Flight CSV | Companion actually on the tablet | First CSV row (Zulu) |
|---|---|---|
| `20261027_KTBR-KLKR.csv` | `20261027_2046Z_weather.ndjson`, `20261027_2046Z_traffic.ndjson` | 20:47:32 |
| `20261218_KTTA-KLKR.csv` | `20261218_2013Z_weather.ndjson` | 20:13:15 |
| `20261130_KLKR-KLKR.csv` | `20261130_2019Z_weather.ndjson` | 20:19:52 |
| `20261203_KLKR-KLKR_2.csv` | `20261203_2045Z_weather.ndjson` | 20:45:49 |

The replay looks only for `<csv stem>_weather.ndjson` / `_traffic.ndjson`, so these load as NONE
though the data is on the tablet. Dana wants these flights replayed with their weather/traffic.

## Goals / non-goals / anti-goals

- Goal: the replay finds a time-named companion for a flight whose route-named one is missing.
- Non-goal: fixing the recorder's rename (why `fisb-logger.js` sometimes misses its rename) — a
  separate investigation of in-flight code, later.
- Non-goal: renaming or touching any file on the tablet.
- Anti-goal: any change to what runs in flight. Only the debrief load path changes.
- Anti-goal: attaching another flight's weather. A miss (NONE) is better than a wrong match.

## Approaches

1. **Match by name time via `GET /flights/logs` (chosen).** The tablet already lists every
   `*_weather.ndjson` / `*_traffic.ndjson` (TileServer `handleFlightLogsList`, used by
   `flight-upload.js`). A time-named file's name is the logger's start minute (UTC), which sits
   0–2 minutes before the flight CSV's first row in every case above; the next nearest wrong
   candidate is over an hour away.
2. Read the `t0` header inside every weather file — 60+ fetches per replay start; traffic files
   have no header. Dropped.
3. Link through the leftover time-named CSV copy (same size as the route CSV) — exists only for
   10/27, not for 12-18 / 11-30 / 12-03. Dropped.

## Design

- Exact names first: if `/flights/logs` lists `<stem>_weather.ndjson` (resp. `_traffic`), use it.
  A route-named file always wins.
- Only for a kind whose exact name is not listed: take the time-named file
  `YYYYMMDD_HHMMZ_<kind>.ndjson` whose name time (UTC, start of that minute) lies within
  **3 minutes before to 30 seconds after** the flight's first recorded time (`data.times[0]`,
  epoch ms). Several qualify → the nearest; none → keep the exact name (it loads as NONE, as today).
- If the listing fails (error, timeout, older APK without the endpoint), use the exact names, as today.
- The listing request obeys the replay's abort signal and the existing stall limit.
- A fallback match is logged (DiagLog `debrief`), with the file name chosen.
- Manual: one line in the replay section saying weather/traffic files that kept their start-time
  name are found by start time, and that two engine runs started within 3 minutes of each other
  can be confused.
- Version v13.68.

## Known limit

Several engine runs started within 3 minutes (e.g. the 10/27 ground restarts at 14:49–15:00Z)
can pick a neighbouring run's file. Accepted (ground restarts are short; flights are far apart).

## Left to the builder

Function names and where the picker lives (a pure function in `flight-replay-layers.js`,
next to `companionNames`, is the expected place); test layout. Tests use synthetic names and times only.
