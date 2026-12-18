# Power by MP / RPM page — design (short)

## Why

The fuel-flow sender has a loose connection and reads intermittently. The pilot wants to set
% power from manifold pressure and RPM, with nothing that depends on fuel flow. (The live
% POWER on the engine page is no help: when the Pi labels the mixture LEAN it computes power
from fuel flow.)

## What

A MORE drawer page, **Power by MP/RPM**, in the *In-flight* section. The pilot types
**pressure altitude** (ft, altimeter set to 29.92) and **OAT** (°F). The page shows a table:
% power rows (75, 70, 65, 60, 55, 50) against RPM columns (2200, 2400, 2600), and each cell is
the manifold pressure to set. A cell that can't be reached at that altitude shows FULL
THROTTLE plus the most power available. Works fully offline: no network, no live data.

Goals: correct, from the manufacturer's chart; readable in sunlight; nothing inferred hidden.
Non-goals: live prefill from sensors; RPMs the chart doesn't draw (2300, 2500); mixture
setting; fixing the Pi's fuel-flow-based % power (separate task).
Anti-goal: a number that looks authoritative but was made up.

## Source (approved by the pilot 2026-12-17)

Lycoming curve **13358**, *Sea Level and Altitude Performance*, O-360-A1A (180 HP, 8.50:1),
Figure 3-42 of the Lycoming O-360 Operator's Manual, P/N 60297-12 (the EAA chapter 245 copy;
Lycoming's own URL returned 404 and the copy's revision level was not checked against Lycoming's
current list).

The chart is a graph, so the numbers were **read off it**, not copied from a table. The page
was rendered at 600 dpi (the scan inside the PDF is 154 ppi), the gridlines located by pixel
profile, and each straight line fitted by a line search. Read accuracy is about ±0.5 HP on the
fitted lines; with axis calibration, about ±2 HP (±1% power) overall. That is stated on the page.

What is chart data and what is method:

| Item | Status |
|---|---|
| Sea-level HP vs MP line per RPM (2000–2700) | read off the chart |
| Full-throttle HP vs altitude line per RPM | read off the chart |
| Full-throttle MP lines 28, 26 … 12 in. Hg | read off the chart |
| Altitude axis (not linear: gridlines per 1,000 ft) | read off the chart |
| Full-throttle MP at sea level per RPM | derived: where the sea-level line reaches the full-throttle sea-level HP |
| MP between two labelled full-throttle lines | interpolated (Lycoming's procedure requires it) |
| Altitude correction | Lycoming's printed procedure: straight line from C (sea level) to A (full throttle), linear in *chart* position |
| Temperature correction | Lycoming's printed formula: HP × √((460+Ts)/(460+T)) |
| Ts (standard temperature) | ISA: 59 °F − 3.566 °F per 1,000 ft |

Check against Lycoming's own worked example printed on the chart (2000 RPM, about 23.7 in.):
C, A and D land within about 0.5 HP of the printed points.

The chart is for **best-power mixture** ("maximum power mixture unless otherwise noted").
Leaned to best economy or lean of peak, the same MP and RPM give less power. The page says so.

Cross-check (not in the repo; the pilot's flight logs stay private): on about 24,000 cruise
rows at 2400 RPM labelled LEAN by the Pi, chart HP ÷ logged GPH is a flat 15.4 at 2–4k, 4–6k
and 6–8k ft (rule-of-thumb lean-of-peak value about 14.9, not verified), PEAK rows 14.1 and
RICH rows 10.5. GPS altitude stood in for pressure altitude and ISA for OAT.

## Approaches considered

1. **Digitize the Lycoming chart and apply Lycoming's method** — chosen. Manufacturer data,
   altitude and temperature aware.
2. The repo's formula `(RPM/2700)×(MP/29.92)` — rejected: no chart behind it, no altitude or
   temperature effect.
3. Derive from the pilot's flight logs — rejected as a source: nothing in them measures power;
   every % there comes from fuel flow or from approach 2. Used as a cross-check instead.

## How

- `web/shared/power-chart.js` — pure IIFE `PowerChart` (no DOM): the digitized chart as data
  plus `hpStandard`, `tempFactor`, `fullThrottle`, `mpForPower`, `table`. Takes the chart as a
  parameter so tests use a synthetic chart.
- `web/cockpit/power-chart-panel.js` — `PowerChartPanel` overlay (same shape as the W&B
  overlay): PA and OAT inputs with ± steppers, the table, the source notes. Last entries kept
  in `localStorage`.
- MORE drawer item, `index.html` script tags, `app.js` wiring, CSS in `style.css` with design
  tokens only, light theme.
- Tests: `tests/shared/power-chart.test.js` (synthetic chart + properties of the shipped chart);
  `tests/cockpit/power-chart-panel.test.js` (jsdom render).
- Manual: MORE table row + a section; `FLYTAB_VERSION` v13.59.

## Left to the builder

Stepper sizes (500 ft, 5 °F), MP rounding (0.1 in.), input limits (PA 0–20,000 ft, OAT
−60…130 °F) — builder's calls, listed in the PR.
