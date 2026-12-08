# Engine ML alert: usable in flight

Date: 2026-12-08. Decisions by Dana (2026-12-08).

## Why

In flight the `ML:ALERT` badge flashes nearly all the time, the engine sounds fine, and nothing says
why, so the pilot ignores it. Measured on the 12-03 and 12-07 flights
(`~/engine_analysis/engine_analysis_20261207.md`):

- The adaptive cruise threshold on the tablet had drifted to 0.0471, 37 % below the trained 0.0745
  (`threshold_adapter.xml`, read 12-08). The tablet flagged 88 % / 98.6 % of cruise samples. Runup and
  warmup had loosened to the +50 % cap.
- The largest per-feature error is Oil Pressure, which has read up to ~10.6 psi above what oil
  temperature and RPM predict since 2026-10-02 (suspected sender; unconfirmed). Even at the trained
  threshold, 64 % of 12-07 cruise flags. With Oil Pressure out of the score, 15 %.
- The badge turns on for any single 1 s sample over the threshold, so it flickers.
- The "why" text comes from `_analyzeMLAnomaly`, which compares each value with its own 60-sample
  rolling mean and needs ≥ 5 % change. A sensor that is off by a steady amount never differs from its
  own last minute, so no text appears. The plugin already returns `featureErrors`, but only the ML
  monitor page shows them.

## Changes

1. **Threshold floor** (`ThresholdAdapter.java`). The adapted threshold is clamped to
   `[trained, 1.5 × trained]`: it can loosen as today, never tighten below the trained value.
   The clamp is a pure static method with a JUnit test.
2. **Persistence** (`engine-ml.js`). `ML:ALERT` shows only while at least 20 of the last 30 seconds
   were anomalous. One vote per wall-clock second (the newest scored sample in that second), so a
   2 Hz feed or duplicate frames can't double-count; seconds with no score (data holes) count as not
   anomalous. Clears when the count drops below 20. Below that the badge shows the phase (no flash).
3. **Name the cause.** While alerting, the badge reads `ML:<feature>` (e.g. `ML:OIL P`) using the
   largest included `featureErrors` entry; `ML:ALERT` if the plugin sent none. When an alert starts,
   or its top feature changes, one advisory banner names the feature and its share of the score, e.g.
   `Engine ML: unusual pattern, mostly Oil Pressure (62% of score)`. The existing value-change
   advisories (`_analyzeMLAnomaly`) still run, but only while an alert is active.
4. **Leave Oil Pressure out of the ML score** (setting, off by default, kept across restarts).
   MORE → Configuration → Engine ML. JS sends `exclude: ['Oil Pressure']` in `processSample`; the
   plugin scores the mean of the remaining features' errors (`MlScore.score`, JUnit-tested) and
   returns `excluded`. With nothing excluded the score is today's `totalMse`, unchanged. The ML monitor
   page and the advisory text say Oil Pressure is excluded. Rule-based oil-pressure limits are not
   affected. Turn it off once the oil-pressure indication is checked against a second gauge.

## Not changed

- Scenario 6 (physics + ML joint trigger) still uses the per-sample `anomaly`, so a physics alarm is
  not delayed 20 s.
- The recorder's `ml_score`/`ml_anomaly` columns and the logbook ML counts stay per-sample. With the
  exclusion on, `ml_score` is the score without Oil Pressure.
- No retrain. Retrain after the oil-pressure question is settled.

## Version

`v13.29` (the Stratux reconnect-noise fix on `fix/diaglog-stratux-flood` takes `v13.28`).
