# DiagLog: stop Stratux reconnect failures from evicting flight diagnostics

Date: 2026-12-03. Size: small change (short design).

## Why

With the Stratux unreachable (tablet at home, box off or rebooting), every reconnect cycle logs
8 DiagLog entries: one OkHttp "`<channel> WS failure: …`" (`stratux-client.js:109`) plus one
"`… WS closed code=1006 …`" for each of traffic, situation, weather and jsonio. Measured on the tablet
on 12-03: 991 of the 1,000 entries are these, at ~125 cycles an hour. So the 1,000-entry ring buffer
turns over in about an hour, and the 12-03 flight's sticky-valve verdict entries were gone by the time
they were needed. Earlier we judged the noise harmless; it isn't.

## Goals

- A Stratux outage costs a handful of DiagLog entries, not ~1,000 an hour.
- Flight-relevant entries (engine/sticky-valve, recorder, position, error, init, …) can't be evicted by
  any single noisy category.
- **No diagnostic information is lost**: the outage's start time, cause(s), per-channel failure counts
  and duration all survive (in summary entries); every *different* cause is still logged when first seen.

## Non-goals / anti-goals

- No change to reconnect timing, backoff, link-health logic, or the GPS panel's latest-error display
  (`stratux:link-error` still fires on every failure).
- No change to the stored format: same key `flypi_diag_log`, same `{t, cat, msg, d?}` entries, still in
  time order. The viewer (long-press version badge), `_uploadDiagnostics` and existing logs keep working.
- No entry outside the noisy category is ever dropped earlier than today.

## Approaches (Dana chose C)

- A. Collapse repeats at the source (`stratux-client.js`) — fixes this flood only.
- B. Per-category cap in `DiagLog` (`app.js`) — protects against any flood, but Stratux history stays repeats.
- **C. Both** — chosen: readable Stratux history *and* a guarantee for flight entries.

## Design

### A. Outage summaries in `stratux-client.js`

A small module-level tracker (`_StratuxLinkLog`), **per channel** (review fix 2026-12-08: a global
outage ended by any data let one failing channel log a failure, a close and a false "restored" every
cycle while situation data flowed, and merged causes across channels):

- **Channel up → its first failure or close**: log it as today (cause intact) and open that channel's
  outage (`since`, failure/close counts, causes seen).
- **While a channel's outage is open**: a repeat failure/close on it is counted, not logged. A cause not
  yet seen *on that channel* (compared with all digits stripped, so local ports and timeouts don't make
  a new cause) is logged once.
- **Still down**: one entry for all down channels, "Stratux link still down N min: <channels>", with `d`
  holding each channel's counts and causes. At 10, 30 and 70 min into the outage, then every 60 min,
  so a tablet left on at home doesn't fill the 300-entry stratux share.
- **Recovery**: a message on that channel (a socket merely opening doesn't count, nor does another
  channel's data or GDL 90) logs "<channel> WS restored after N s" with its counts; that outage closes.
- **Silent channels**: `/traffic` sends nothing without targets and `/weather` nothing without a FIS-B
  uplink, so a socket that has stayed open 2 min also ends its channel's outage ("restored after N s
  (open M s, no data)", logged when that socket drops), and the drop starts a new, logged outage.
- **Never throws**: every entry point catches its own errors; the calls sit before reconnect
  scheduling, link-error and message handling.
- **`connect()`** (start, Stratux IP change, home → flight IP fallback) logs any open outages once
  ("outage tracking restarted") and starts fresh, so the new address's first failure is logged.
- One-off events already logged once per incident (stuck connecting, situation silent, link down,
  getStatus failing/answering, deliberate client_close) are unchanged.

What is given up: the timestamp of each individual repeat attempt (~29 s apart, all the same message).
The counts, first/last time and causes keep everything that was diagnostic.

### B. Per-category cap in `DiagLog` (`app.js`)

- `MAX` stays 1,000. New `NOISY_CAPS = { stratux: 300 }`.
- When the log is over `MAX`: if the `stratux` entries exceed 300, drop the **oldest stratux** entry;
  otherwise drop the oldest entry overall (today's behaviour). Entries stay in time order.
- Applied on add, so an existing flooded log (991 stratux) trims its oldest stratux repeats as new
  entries arrive; nothing else in it is touched.
- Errors still save at once; flush timing unchanged.

## Tests (vitest, existing harnesses)

- `tests/shared/diaglog-buffer.test.js`: flooding with 2,000 stratux entries keeps every earlier
  `engine`/`recorder`/`error` entry; stratux never exceeds 300 once over MAX; order preserved; the
  existing "keeps the newest MAX" behaviour still holds for non-noisy categories; same storage key/format.
- `tests/shared/stratux-client.test.js`: 50 failed cycles on all four channels log the first
  failure/close, one entry per new cause, a summary per 10 min, and one restore entry whose `d` counts
  equal the attempts made; `stratux:link-error` still fires 50× per channel; reconnect timers unchanged.

## Left to the builder

Exact wording of summary/restore messages; where in each channel's handlers to call the tracker.
Version bump per FlyTab convention (v13.27 → next) and a user-manual line only if the viewer
text changes (it doesn't, so likely none).
