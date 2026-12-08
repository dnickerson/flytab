# DiagLog Stratux-Flood Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Stratux outage costs a few DiagLog entries instead of ~1,000/hour, and no noisy category can evict flight diagnostics.

**Architecture:** (B) `DiagLog` in `web/app.js` evicts the oldest `stratux` entry first once that category holds more than 300 of the 1,000 slots. (A) a module-level `_StratuxLinkLog` in `web/shared/stratux-client.js` logs the first failure/close of an outage, each new cause once, a 10-minute "still down" summary and one "restored" summary with counts; the channel handlers call it instead of `DiagLog.log` for failures/closes.

**Tech Stack:** plain browser JS (no modules: files are evaluated as scripts), vitest + jsdom, tests load sources with `new Function(src + 'return …')`.

**Spec:** `docs/superpowers/specs/2026-12-03-diaglog-stratux-flood-design.md`

## Global Constraints

- Storage unchanged: key `flypi_diag_log`, entries `{t, cat, msg, d?}`, chronological order. `MAX` stays 1000.
- `NOISY_CAPS = { stratux: 300 }`.
- No change to reconnect timing/backoff, link-health logic, or `stratux:link-error` dispatch (fires on every failure).
- No entry outside the capped category is dropped earlier than today.
- Errors still save at once; `FLUSH_MS` / `ERROR_FLUSH_MS` unchanged.
- Summary cadence: 10 min (600 000 ms). Causes compare across channels: failures by message with every digit run ignored, closes by code + reason.
- Version bump `FLYTAB_VERSION` `v13.27` → `v13.28` (web/app.js:6), per FlyTab convention.

## Review Focus

- A deliberate close (`code 1000`, `client_close`: disconnect(), IP change, watchdog "reconnecting all channels") must not open an outage that suppresses the next real failure. → Task 2 test `client_close is logged as before and opens no outage`.
- Link recovers then fails again: the second outage must log its first failure again (state fully reset). → Task 2 test `a second outage after a restore logs its first failure again`.
- An outage that never recovers (app killed at home): its information must already be in DiagLog via the 10-min summaries. → Task 2 test `still-down summary every 10 min carries counts`.
- Existing flooded log on upgrade (991 stratux of 1000): adding one engine entry must drop a stratux entry, never the oldest non-stratux one. → Task 1 test `upgrade: a flooded log sheds stratux, not older engine entries`.
- `stratux:link-error` must still fire on every native failure, including suppressed ones. → Task 2 wiring test.

---

### Task 1: DiagLog per-category cap

**Files:**
- Modify: `web/app.js:14-67` (the `DiagLog` IIFE: add `NOISY_CAPS`, replace the `splice(0, …)` trim)
- Test: `tests/shared/diaglog-buffer.test.js` (extend; harness `makeDiagLog()` already there)

**Interfaces:**
- Produces: `DiagLog.NOISY_CAPS` (exposed like `MAX`); behaviour of `DiagLog.log` unchanged except eviction order.

- [ ] **Step 1: Write the failing tests** (in a new `describe('noisy-category cap', …)`, fake timers as in the file):
  - `flooding with stratux keeps every other entry`: log `engine` "e0", `recorder` "r0", `error` "x0", then 2000× `stratux`; flush; expect length 1000, `e0`/`r0`/`x0` all present, stratux count **997** (the cap only bites when other categories need the room).
  - `others reclaim room from stratux`: log 1000× `stratux`, then 900× `engine`; expect length 1000, engine **900**, stratux **100**, first entry `stratux`, last `engine`, `t` non-decreasing. (Hand-derived: the first 700 engine adds each drop a stratux while stratux > 300; the next 200 drop the oldest overall, which is still stratux.)
  - `upgrade: a flooded log sheds stratux, not older engine entries`: seed localStorage `flypi_diag_log` with 9 `engine` entries then 991 `stratux` (t increasing); `makeDiagLog()`; log one `engine` "new"; flush; expect length 1000, all 9 seeded engine entries present, stratux 990.
  - Existing `keeps the newest MAX entries` test stays unchanged and must still pass.
- [ ] **Step 2: Run** `npx vitest run tests/shared/diaglog-buffer.test.js` — expect the new cases FAIL (old eviction drops `e0`/seeded engine).
- [ ] **Step 3: Implement** in the `DiagLog` IIFE: `const NOISY_CAPS = { stratux: 300 };` and, in `log()`, replace the `splice` with `while (list.length > MAX) _evictOne(list);` where `_evictOne` counts entries per capped category and removes the first index of a category over its cap, else `list.shift()`. Expose `NOISY_CAPS` in the returned object.
- [ ] **Step 4: Run** the same command — all PASS.
- [ ] **Step 5: Commit** `fix(diaglog): cap the stratux category at 300 so a reconnect storm can't evict flight entries`.

### Task 2: `_StratuxLinkLog` outage summaries

**Files:**
- Modify: `web/shared/stratux-client.js` — add `_StratuxLinkLog` after `_StratuxUdpBus` (~line 68); call sites: native `onerror` (line ~109), traffic `onclose` (~401), situation `onclose` (~479), weather `onclose` (~648), jsonio `onclose` (~709), traffic `onopen` (~386), `_noteData` connected branch (~769).
- Test: `tests/shared/stratux-link-log.test.js` (new)

**Interfaces:**
- Produces (module-level, script scope):
  - `_StratuxLinkLog.failure(channel: string, message: string): void` — text logged when it is logged: `` `${channel} WS failure: ${message}` `` (today's text).
  - `_StratuxLinkLog.closed(channel: string, code: number, reason: string, text: string): void` — `text` is the caller's existing close line (logged verbatim when logged). `code === 1000 && reason === 'client_close'` → log `text` as today, no outage effect.
  - `_StratuxLinkLog.up(source: string): void` — if an outage is open, log `` `Stratux link restored after ${s} s (${source})` `` with `d = summary`, then reset. Caller still logs its own existing line after.
  - Summary object `d`: `{ since: ISO string, failures: {channel: n}, closes: {channel: n}, causes: [{ text, count }] }`.
  - Still-down entry: `` `Stratux link still down ${min} min` `` with the same `d`, emitted from `failure`/`closed` when ≥ 600 000 ms since the outage start or the last summary (no new timer).
  - Cause key: failure → `'failure:' + message.replace(/\d+/g, '#')`; close → `` `close:${code}:${reason}` `` (not the text: the traffic close line is worded differently from the other three). `d.causes[].text` is the first logged text for that key.
- Test loading: `const load = () => new Function(src + '\nreturn { StratuxClient, _StratuxLinkLog };')();` with `global.DiagLog = { log: vi.fn() }` reset per test, fake timers, and globals as in `tests/shared/stratux-client.test.js:9-24`.

- [ ] **Step 1: Write the failing tests** (`DiagLog.log` mock calls = what's logged):
  - `first failure of an outage is logged verbatim`: `failure('traffic','Failed to connect to /192.168.10.1:80')` → one call `('stratux','traffic WS failure: Failed to connect to /192.168.10.1:80')`.
  - `repeats on any channel are counted, not logged`: then 49 more cycles of `failure` + `closed(ch,1006,'ping_timeout_or_network_failure', '<Ch> WS closed code=1006 …')` for all four channels → total logged = 2 (first failure, first 1006 close cause), no more.
  - `a new cause is logged once`: during that outage `failure('weather','Network is unreachable')` twice → logged once.
  - `still-down summary every 10 min carries counts`: advance fake time 600 000 ms between cycles → one `'Stratux link still down 10 min'` with `d.failures.traffic` equal to the failures made so far (literal number from the test's loop).
  - `restore logs one summary with exact counts`: after 50 cycles, `up('Traffic WS')` → one call matching `/^Stratux link restored after \d+ s \(Traffic WS\)$/`, `d.failures` = `{traffic:50, situation:50, weather:50, jsonio:50}`, `d.closes` likewise 50 each, `d.causes` lists both texts with counts 200 each.
  - `client_close is logged as before and opens no outage`: `closed('situation',1000,'client_close','Situation WS closed code=1000 reason=client_close')` → logged; then `failure('traffic', X)` → logged (outage opens now, not before).
  - `a second outage after a restore logs its first failure again`.
  - `up() with no outage logs nothing`.
  - Wiring (native bus): set `global.Capacitor = { Plugins: { StratuxWS: fake } }` before `load()`, where `fake.addListener(type, fn)` stores listeners and `fake.open(args)` records `{channel, session}`; `client.connect()`; emit `error` then `close {code:1006}` for each opened traffic session twice (advance timers to let reconnects re-open); expect `stratux:link-error` window events = 2 for traffic and `DiagLog.log` calls containing `'traffic WS failure'` = 1.
- [ ] **Step 2: Run** `npx vitest run tests/shared/stratux-link-log.test.js` — FAIL (`_StratuxLinkLog` undefined).
- [ ] **Step 3: Implement** `_StratuxLinkLog` (closure state: `outage = null | {since, lastSummary, failures, closes, causes: Map}`; `DiagLog` guarded with `typeof DiagLog !== 'undefined'` as elsewhere) and switch the seven call sites. Keep each `onclose`'s reconnect code untouched; replace only its `DiagLog.log` line with `_StratuxLinkLog.closed(<channel>, e?.code, e?.reason || '', <the same text>)`. In native `onerror` replace only the `DiagLog.log` line with `_StratuxLinkLog.failure(channel, ev.message)`; the `stratux:link-error` dispatch stays.
- [ ] **Step 4: Run** the new test file, then `npx vitest run tests/shared/stratux*.test.js tests/shared/diaglog-buffer.test.js tests/shared/position*.test.js` — all PASS.
- [ ] **Step 5: Bump** `FLYTAB_VERSION` to `v13.28` in `web/app.js:6`; run `npm test` (full vitest) — record any failure by name.
- [ ] **Step 6: Commit** `fix(stratux): log a Stratux outage as first failure + summaries, not every retry (v13.28)`.
