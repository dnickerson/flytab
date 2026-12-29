# Debrief Replay: Start-Time Companion Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a flight's `<stem>_weather.ndjson` / `<stem>_traffic.ndjson` is not on the tablet, the replay loads the time-named companion (`YYYYMMDD_HHMMZ_<kind>.ndjson`) whose name time matches the flight's first recorded time.

**Architecture:** Pure helpers in `web/cockpit/flight-replay-layers.js` (name-time parse, pick) plus one listing call to the existing TileServer endpoint `GET /flights/logs`; `FlightReplayLayers.load()` resolves the two file names before streaming. `FlightReplay._startLayers` passes the flight's first time. Nothing outside the debrief load path changes.

**Tech Stack:** Vanilla JS classic scripts (no bundler), vitest + jsdom.

**Spec:** `docs/superpowers/specs/2026-12-19-debrief-companion-fallback-design.md`

## Global Constraints

- Only the debrief load path changes. No change to the recorder, `fisb-logger.js`, `flight-upload.js`, TileServer, or anything that runs in flight. No file on the tablet is written, renamed or deleted.
- A route-named (exact) companion always wins over a time-named one.
- Window: a time-named file qualifies when its name time (UTC, start of the minute) is **≥ startMs − 180000 ms and ≤ startMs + 30000 ms**. Several qualify → smallest `|nameMs − startMs|`; tie → the earlier name time. None → the exact name (loads as NONE, as today).
- If the listing fails (non-OK, not an array, network error, stall past `FlightReplayLayers.STALL_MS`, abort), use the exact names — today's behaviour.
- Listing URL: `FlightReplayLayers.BASE + 'logs'` (= `http://localhost:9090/flights/logs`). Only names matching `/^[A-Za-z0-9_-]+_(weather|traffic)\.ndjson$/` are ever used.
- A time-named match is logged through `FlightReplayLayers._log` with the chosen file name.
- Test data synthetic only: never read, copy or quote a real recorded flight file (`~/engine_analysis`, `~/flytab-private`, any real `*.ndjson`/flight CSV). The repo is public.
- Version: `FLYTAB_VERSION` → `'v13.68'` in Task 2 only; `bash build.sh`; then `git checkout -- android/capacitor.settings.gradle` (never commit it). Manual edited in `docs/user-manual.md`; build.sh copies it to `web/user-manual.md`; commit both.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No push.

## Review Focus

1. The listing endpoint is slow or missing → the replay's switches still settle within the stall limit and behave exactly as today (Task 1 test `listLogs stall → null`).
2. Done pressed while the listing is pending → nothing is fetched afterwards (Task 1 test `abort during listing`).
3. A flight starting just after midnight UTC with its file named on the previous date → still matched (Task 1 test `midnight`).
4. Hostile or odd names in the listing (`../`, `.csv`, non-strings) → never fetched (Task 1 test `listLogs filters names`).
5. A route-named file present but a time-named one nearer → the route-named file is used (Task 1 test `exact wins`).

---

### Task 1: Name resolution in `FlightReplayLayers`

**Files:**
- Modify: `web/cockpit/flight-replay-layers.js` (next to `companionNames`, ~line 17; `load`, ~line 109)
- Test: `tests/cockpit/flight-replay-layers-fallback.test.js` (new; load the class as the other `flight-replay-layers*.test.js` files do, and reuse their fake-fetch style from `flight-replay-layers-load.test.js`)

**Interfaces:**
- Produces:
  - `static FALLBACK_BEFORE_MS = 180000`, `static FALLBACK_AFTER_MS = 30000`
  - `static timeNamedMs(name: string, kind: 'weather'|'traffic') → number|null` — epoch ms of `YYYYMMDD_HHMMZ_<kind>.ndjson` (UTC); null for any other name, another kind, or an invalid date/time (month 1–12, day valid for the month, hour < 24, minute < 60).
  - `static pickCompanion(logNames: string[], csvName: string, kind, startMs: number) → { name: string, matched: 'exact'|'time'|null }` — exact = `companionNames(csvName)[kind]`; `matched:'exact'` if listed; else the window rule; else `{ name: exact, matched: null }`. Non-finite `startMs` → never `'time'`.
  - `static async listLogs({ signal, stallMs }) → string[]|null`
  - `load(csvName, { signal, onStatus, startMs })` — new optional `startMs` (epoch ms). Without a finite `startMs`, no listing request is made.

- [ ] **Step 1: Write the failing tests** (synthetic names and times only)

```js
const T = (y, mo, d, h, mi, s = 0) => Date.UTC(y, mo - 1, d, h, mi, s);
// timeNamedMs
expect(L.timeNamedMs('20260105_1430Z_weather.ndjson', 'weather')).toBe(T(2026,1,5,14,30));
expect(L.timeNamedMs('20260105_1430Z_traffic.ndjson', 'weather')).toBeNull();
expect(L.timeNamedMs('20260105_KAAA-KBBB_weather.ndjson', 'weather')).toBeNull();
expect(L.timeNamedMs('20261340_1430Z_weather.ndjson', 'weather')).toBeNull();
expect(L.timeNamedMs('20260230_1430Z_weather.ndjson', 'weather')).toBeNull();
expect(L.timeNamedMs('20260105_2460Z_weather.ndjson', 'weather')).toBeNull();
// pickCompanion — csv '20260105_KAAA-KBBB.csv'
const csv = '20260105_KAAA-KBBB.csv', exact = '20260105_KAAA-KBBB_weather.ndjson';
// exact wins
expect(L.pickCompanion([exact, '20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,31,32)))
  .toEqual({ name: exact, matched: 'exact' });
// time match (92 s before)
expect(L.pickCompanion(['20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,31,32)))
  .toEqual({ name: '20260105_1430Z_weather.ndjson', matched: 'time' });
// edges: 180 s before in, 181 s out; 30 s after in, 31 s out
expect(L.pickCompanion(['20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,33,0)).matched).toBe('time');
expect(L.pickCompanion(['20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,33,1))).toEqual({ name: exact, matched: null });
expect(L.pickCompanion(['20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,29,30)).matched).toBe('time');
expect(L.pickCompanion(['20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,29,29)).matched).toBeNull();
// nearest; tie -> earlier
expect(L.pickCompanion(['20260105_1429Z_weather.ndjson','20260105_1431Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,31,50)).name).toBe('20260105_1431Z_weather.ndjson');
expect(L.pickCompanion(['20260105_1431Z_weather.ndjson','20260105_1430Z_weather.ndjson'], csv, 'weather', T(2026,1,5,14,30,30)).name).toBe('20260105_1430Z_weather.ndjson');
// other kind ignored; non-finite start; midnight
expect(L.pickCompanion(['20260105_1430Z_traffic.ndjson'], csv, 'weather', T(2026,1,5,14,30,10)).matched).toBeNull();
expect(L.pickCompanion(['20260105_1430Z_weather.ndjson'], csv, 'weather', NaN)).toEqual({ name: exact, matched: null });
expect(L.pickCompanion(['20260105_2359Z_weather.ndjson'], '20260106_KAAA-KBBB.csv', 'weather', T(2026,1,6,0,0,10)).matched).toBe('time');
```

`listLogs` tests (`stallMs` small; fake fetch):
- `listLogs filters names`: body `[{name:'a_weather.ndjson'},{name:'../b_weather.ndjson'},{name:'c.csv'},{name:5},{},null,{name:'d_traffic.ndjson'}]` → `['a_weather.ndjson','d_traffic.ndjson']`.
- 404 → `null`; body `{}` → `null`; fetch throws → `null`.
- `listLogs stall → null`: fetch never resolves; with fake timers, advancing `stallMs` resolves `null`.
- `abort during listing`: signal aborted while pending → `null`.

`load` tests:
- Listing `['20260105_1430Z_weather.ndjson', '20260105_KAAA-KBBB_traffic.ndjson']`, `startMs = T(2026,1,5,14,31,32)`: fetched URLs are `BASE+'logs'`, `BASE+'20260105_1430Z_weather.ndjson'`, `BASE+'20260105_KAAA-KBBB_traffic.ndjson'`; weather status `ok` with one synthetic METAR line; a DiagLog line contains `20260105_1430Z_weather.ndjson`.
- Listing returns 404: fetched companion URLs are the exact names (today's behaviour).
- No `startMs`: no request to `BASE+'logs'`.
- Abort while the listing is pending: no companion URL is fetched; both statuses `none`.

- [ ] **Step 2: Run — expect FAIL** (`timeNamedMs is not a function` etc.)

Run: `npx vitest run tests/cockpit/flight-replay-layers-fallback.test.js`

- [ ] **Step 3: Implement** `FALLBACK_BEFORE_MS`, `FALLBACK_AFTER_MS`, `timeNamedMs`, `pickCompanion`, `listLogs`, and the `startMs` option in `load()` (resolve both names after `companionNames`, before the two streams; if `signal.aborted` after listing, skip streaming and return `out` with both statuses `none` via `done`). `listLogs` uses its own AbortController tied to `signal` and a `stallMs` timer, removes the listener and clears the timer on every path, and never throws.

- [ ] **Step 4: Run — expect PASS**, then the other debrief files

Run: `npx vitest run tests/cockpit/flight-replay-layers-fallback.test.js tests/cockpit/flight-replay-layers.test.js tests/cockpit/flight-replay-layers-load.test.js tests/cockpit/flight-replay-layers-draw.test.js`

- [ ] **Step 5: Commit**

```bash
git add web/cockpit/flight-replay-layers.js tests/cockpit/flight-replay-layers-fallback.test.js
git commit -m "feat(debrief): find weather/traffic files that kept their start-time name"
```

### Task 2: Wire the start time, manual, v13.68 build

**Files:**
- Modify: `web/cockpit/flight-replay.js` (`_startLayers`, ~line 237: the `FlightReplayLayers.load(name, { signal: ac.signal })` call)
- Modify: `docs/user-manual.md` (replay paragraph, ~line 1018), `web/app.js` line 6
- Test: `tests/cockpit/flight-replay-layers-draw.test.js` (add one test, stubbing `FlightReplayLayers.load` as the existing tests at ~197/209 do)

**Interfaces:**
- Consumes: `FlightReplayLayers.load(csvName, { signal, onStatus, startMs })` from Task 1.

- [ ] **Step 1: Failing test** `passes the flight's first time to load`: stub `FlightReplayLayers.load = (n, o) => { seen = o; return new Promise(() => {}); }`, start a replay with synthetic data, `expect(seen.startMs).toBe(data.times[0])`.
- [ ] **Step 2: Run — expect FAIL** (`seen.startMs` undefined). Run: `npx vitest run tests/cockpit/flight-replay-layers-draw.test.js`
- [ ] **Step 3: Implement**: pass `startMs: this._data.times[0]` in that call.
- [ ] **Step 4: Manual** — append to the replay paragraph, after the **NONE** sentence: *If a flight's weather or traffic file kept its start-time name (for example `20260607_1430Z_weather.ndjson`, when the rename at engine-off did not happen), the replay finds it by the flight's start time: a file started from 3 minutes before to 30 seconds after the flight's first recorded moment. Two engine runs started within 3 minutes of each other can be mixed up.*
- [ ] **Step 5: Run** the full suite `npm test` — expect all pass (last: 4874 passed, 1 skipped, plus the new tests).
- [ ] **Step 6: Version and build**: `FLYTAB_VERSION = 'v13.68'`; `bash build.sh`; `git checkout -- android/capacitor.settings.gradle`; verify `cmp docs/user-manual.md web/user-manual.md`, `ls ~/flytab/flytab-debug-v13.68.apk`, and `unzip -p ~/flytab/flytab-debug-v13.68.apk assets/public/cockpit/flight-replay-layers.js | cmp - web/cockpit/flight-replay-layers.js`.
- [ ] **Step 7: Commit**

```bash
git add web/cockpit/flight-replay.js tests/cockpit/flight-replay-layers-draw.test.js docs/user-manual.md web/user-manual.md web/app.js android/app/build.gradle
git commit -m "feat(debrief): replay passes the flight's start time for the start-time file match; manual (v13.68)"
```
