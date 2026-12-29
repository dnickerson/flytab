# FlyTab User Manual

**Version 9.75 · RV-9A N194JT**

---

## What FlyTab Is

FlyTab is an Android cockpit application for experimental aircraft. It combines a moving map with live FIS-B weather, ADS-B traffic, and engine data from the Pi engine monitor — all on one screen in the cockpit.

It works with two hardware pieces: a Stratux ADS-B/FIS-B receiver (GPS, traffic, weather) and a Raspberry Pi running the engine monitor (EGT, CHT, RPM, fuel flow). Either can be absent; FlyTab degrades gracefully.

---

## Hardware Requirements

| Device | Purpose | Connection |
|---|---|---|
| Lenovo Yoga Tab Plus | Runs FlyTab | — |
| Stratux | GPS, ADS-B traffic, FIS-B weather | Wi-Fi (192.168.10.1) |
| Raspberry Pi (engine monitor) | EGT/CHT/RPM/fuel flow | Wi-Fi (192.168.1.x) |
| Home server (preflight) | Sectional/IFR tiles, plates, NASR data | Wi-Fi (192.168.1.x) |

FlyTab connects automatically on app launch. The status bar at the top shows connection state.

---

## Screen Layout

```
┌───────────────────────────────────────────────────────┐
│  GPS  ⚠  FIS-B  OFFL  NASR  ML  REC  12:34  z9   v9  │ ← Status bar
├───────────────────────────────────────────────────────┤
│ ┌──────┐                              │   125 kt      │
│ │ L  R │                              │   GS          │ ← Instrument
│ │▐▌ ▐▌ │        Moving Map           │               │   strip
│ │  ⊷  │                              │  3,500 ft     │   (right edge)
│ │ 3.2G │                  ✈          │   ALT         │
│ │ 2:45 │              own-ship       │               │
│ └──────┘                        ⊙  →  ⋮              │
│  Fuel widget                                          │
│  (top-left)      [FIS-B ⇄] radar badge (bottom-left) │
├───────────────────────────────────────────────────────┤
│ GS —— ALT —— BARO —— CRS —— FUEL —— DEST —— ETE ——    │ ← Instrument strip
├───────────────────────────────────────────────────────┤
│  ≡  │ 🗺MAP │ ✈APT │ ⚙ENG │ ✅CHK │ 📻CLR │ ⊟CMPCT │ ⋯ │ ← Tab bar
└───────────────────────────────────────────────────────┘
       ↑ LAYERS (far left, opens layer panel)        ↑ MORE
```

**Status bar** — always visible at the top. Badges show connection state and alerts from left to right: GPS fix, weather advisory (⚠, when active), FIS-B, internet, FAA data currency, engine ML, flight recording, UTC clock, map zoom level, app version.

**Map area** — fills most of the screen. Key floating elements:
- **Fuel tanks widget** (top-left) — L/R tank bars, GPH, endurance. Tap **L**/**R** to switch active tank; tap **✎** to edit quantities.
- **Instrument strip** (right edge) — ground speed and altitude at a glance.
- **Radar source badge** (bottom-left, when radar is active) — shows active source (FIS-B or INET) with a `⇄` tap target to switch.
- **Corner buttons** (top-right of map): **📍** auto-pan toggle (✋ when not following), **D→** Direct-To, **FREQ** radio frequencies (shows the current frequency once you have entered one), **⋮** map menu.
- **Dragging or pinching the map with auto-pan on** pauses following your aircraft, so the map stays where you put it: the auto-pan button shows ✋ with an amber outline. Tap it once to follow again.

**Instrument strip** — always visible below the map. Shows the configured numeric fields (default: ground speed, altitude, nearest altimeter setting, course, fuel, distance to destination, ETE). Tap **FUEL** to open the fuel overlay; tap **DEST** or **ETE** to open the power tradeoff panel. The field list itself is set in `cockpit-config.json`, not from the strip.

**Tab bar** — seven tabs along the bottom. **≡ LAYERS** at the far left opens the layer and weather toggle panel. **⋯ MORE** at the far right opens the secondary-functions drawer.

---

## Status Bar Badges

| Badge | Green | Amber | Red / Absent |
|---|---|---|---|
| **GPS** | 3D fix (Stratux "3D GPS" / "3D GPS + SBAS") | ENG GPS (position from the engine monitor's link to Stratux) | No fix, DEAD RECKONING, or GPS STALE |
| **HOME STX** | — | **Use the home Stratux** is on (this session): FlyTab is using the Home Stratux IP. *HOME STX OFF → 10.1*: the home Stratux was silent and FlyTab switched to the in-flight Stratux IP | Absent: the in-flight Stratux IP (the default) |
| **FIS-B** | FIS-B being received: FlyTab got FIS-B weather (METAR, NEXRAD, NOTAM …) in the last 2 minutes, or the Stratux heard a FIS-B ground station in the last minute (978 traffic alone doesn't count) | — | No FIS-B received (on the ground, FIS-B is often out of range) |
| **FLT / HOME / NET / OFFL** | FLT = Stratux reachable; HOME = home server reachable | NET = internet only | OFFL = no network |
| **FAA data** (NASR / CIFP / PLATES / A/FD) | **FAA 12d** — every FAA product on the tablet current; days until the first one expires | Under 7 days left on one (**PLATES 4d**), A/FD pages not current (**A/FD OLD**) or a plate state not updated (**PLATES OLD**) | **PLATES EXP** (or NASR/CIFP/A/FD) — expired; **CIFP ??** — never synced. FAA data changes at 0901Z on the cycle date: that is when it turns red. Works offline, from what the tablet recorded at its last sync; refreshed every 10 minutes |
| **ML** | Engine anomaly score normal | **ML:OFF**: anomaly scoring isn't running (ML not available, or a model run never returned and FlyTab turned it off). **ML:ERR**: scoring has failed 5 samples in a row. Either way the rule-based engine warnings and advisories continue; restart FlyTab on the ground | Abnormal pattern for most of the last 30 s (20 of 30 at the normal 1-per-second feed); names the reading, e.g. **ML:OIL P** |
| **REC** | Flight recording active | — | Not recording |
| **Temperature (°)** | Tablet surface below 40 °C | 40–50 °C (warm; normal in direct sun) | 50 °C or more: flashing, with a *TABLET HOT* warning |
| **PI vX.X** | Hidden — Pi build matches what this app requires | Shown — connected Pi's software is older than this app needs | — |

The **advisory** badge appears between GPS and FIS-B when a weather advisory is active along the route.

**Tablet hot (50 °C or more).** FlyTab keeps the screen on, and how it reacts to heat depends on whether a flight is being recorded (engine start until 60 seconds after shutdown):
- **In flight:** the screen stays on, so the map and engine data stay in view (FlyTab keeps running either way). The warning reads *TABLET HOT 52°C — SHADE THE TABLET*. Get it out of direct sun or into airflow.
- **On the ground:** FlyTab lets the screen time out so the tablet can cool, and the warning reads *TABLET HOT 52°C — SCREEN OFF OK*. If the engine starts while it's still hot, the screen is kept on again.

FlyTab never dims the screen for heat. Tap the temperature badge for the readings.

**The PI badge is hidden unless there's a mismatch.** It only appears when the connected Pi's engine monitor software is older than this build of FlyTab expects — a real possibility if the tablet gets updated without also redeploying the Pi (`bash deploy-pi.sh`). Tap it to open the ENG page, which carries the full detail: both version numbers and the exact command to run. Engine data keeps displaying normally either way — a mismatch is a preflight problem to fix on the ground, not a reason to lose the engine page in the air. The Pi's own fuel tracker has been removed (Pi contract 3): after installing FlyTab v12.99, the badge shows *Pi contract 2 < required 3* until you run `bash deploy-pi.sh`. Nothing fuel-related depends on the Pi; FlyTab tracks fuel itself and only reads the Dynon D-180's fuel flow and tank levels through the Pi.

---

## Tab Reference

### MAP — Moving Map

The primary cockpit view. Shows position, route, weather, traffic, and airspace overlays.

**Base chart** — Switch between Vector (clean low-clutter), Sectional, IFR Low, and TAC using the **LAYERS tab** (far left of the tab bar).

**TFRs** — FlyTab draws Temporary Flight Restrictions from the FAA's own TFR site (**tfr.faa.gov**), through the NOTAM server in **MORE → Configuration** (the FitPC proxy): every area exactly as the FAA defines it — a VIP TFR's 30 and 10 nm rings are separate areas, each with its own times. **Solid red** = active now; **dashed red** = starts later; an area disappears when its time ends. **Tap inside a TFR** for the airspace popup: TFRs are listed first, in a red-edged row with the NOTAM number and type (e.g. *TFR 6/3091 · VIP*), **ACTIVE NOW** (or *STARTS 15:00 EDT (1900Z)*), the altitudes (*SFC – 17,999 ft MSL*), the area's times in your local time and Z, and when FlyTab downloaded them. Tap **NOTAM TEXT ▸** under a TFR for the FAA's full NOTAM text (it scrolls; tap again to close) — it is downloaded with the TFR, so it is there in flight too. **Where airports are close together** (inside a big VIP TFR there almost always is one under your finger) a tap opens the airport instead; the **airport panel** then shows, at the top, every TFR the airport is in (**⛔ IN TFR 6/3879 · VIP**) or within 5 nm of (**⛔ TFR 3 nm …**), in a compact red row (ACTIVE, until or starts, altitudes); **tap the row** for the NOTAM text, tap again to close it. The same TFR issued for two Centers (e.g. 6/3879 / 6/3884) is one row. TFRs are downloaded on the ground whenever there is internet — at start, every 15 minutes, and as soon as you are back online — for 150 nm around your position (or the map centre) and the loaded route — and at once when you load a route outside that area — and kept for the flight: in the air there is no internet, so **check the map on the ground before departure** (the popup's *downloaded* time tells you how fresh they are). If a TFR's details can't be downloaded (or there are more than 40 TFRs in the area), its shape is still drawn and the popup says *no altitudes or times from the FAA: read the NOTAM*. An area is taken off the map an hour after its end time, not at it (the FAA gives local times; around a daylight-saving change one could otherwise go an hour early): for that hour it is drawn dashed and reads **ENDED 16:30 EDT (2030Z) — CHECK THE NOTAM**. A TFR with several time windows (e.g. every day) reads ACTIVE only inside one of them; between them it reads **STARTS** with the next window. While the FAA's TFR data is less than 24 hours old **and covers your position and the whole loaded route**, the TFRs from the NOTAM download (WX Briefing) are not drawn beside it; otherwise they are, and every area of such a TFR is now drawn (circles given with seconds in their coordinates are read). FlyTab's TFR display is an aid: read the TFR NOTAMs before flight.

**Airspace** — Class B (solid blue), C (magenta), D (blue dashed) drawn at correct altitude limits. Their altitude labels (e.g. 100 over SFC), the TRSA frequency labels and the Restricted/MOA labels show from **Z9** in; at Z8 and further out only the boundaries are drawn, to keep the map readable. **Tap inside an area** (from Z6, wherever airspace is drawn) for a popup listing every airspace at that spot, lowest floor first: Class B/C/D with name and altitudes (e.g. *Charlotte · CLASS B · 6,000 ft – 10,000 ft*, floor first), Restricted/MOA with altitudes (as published — a MOA floor may be above ground level, so check the sectional), its NOTAM status and its published times, and TRSA with its frequencies (by sector) and altitudes. A Class B shelf over a MOA shows both. TFRs from the FAA are listed first (see **TFRs** above); Class E and weather advisories (SIGMET/AIRMET/G-AIRMET) are not listed. Where something else is drawn over the airspace — a weather advisory, a lake (Vector base chart), or a route, airway or track line — it may take the tap, and then the airspace popup does not open at that spot. An airport or navaid near your finger (within about 60 px) opens instead of the airspace popup. A CB marker there, or a traffic target close to your finger, also stops the airspace popup (known issue: on a tap, the CB and traffic popups may close as they open); so inside a busy terminal area at Z8–Z9 most taps land on an airport — zoom in to Z10 or more, or tap away from the airports, to see the airspace. Tap ✕ to close it; tapping somewhere else inside airspace shows that spot instead, and tapping outside any airspace closes it. It does not open while you are editing the route, when map taps add waypoints. **Restricted/MOA activation by NOTAM.** FlyTab downloads the FAA's activation NOTAMs (the "!SUA" NOTAMs, e.g. *MOODY 2 NORTH MOA ACT 500FT-7999FT*) through the NOTAM server set in Configuration (the same one WX Briefing uses; with none set it tries the flywhere server, which has no NOTAM access at present, so every area reads "status unknown"), for the ARTCCs around the map and the loaded route, while the Restricted/MOA layer is on (Z6 and in) and there is internet — so on the ground, before departure. They are kept for the flight: an activation downloaded on the ground turns the area active at its start time in the air, and off at its end. An active area is drawn filled with a solid outline, with a yellow **ACT** badge on its label (labels show from Z9), and its popup line reads "⚠ ACTIVE per NOTAM until 0120Z" with the NOTAM text. Otherwise the line reads "NOTAM: active 2100Z – 2359Z" (a later activation within 24 h), "No activation NOTAM found (downloaded 1852Z)", or "NOTAM status unknown — not downloaded" (no download for that area yet: load the route and open the map with the Restricted/MOA layer on while on WiFi). Areas published as active continuously (P-56, R-2508 …) read "⚠ Active continuously (published times)". National Security Areas read "NOTAM status not tracked for this area — check the NOTAMs". FlyTab reads the FAA's usual wording; a NOTAM written another way may not be recognised, so "No activation NOTAM found" is not a substitute for reading the NOTAMs. Many areas are also active at their published times without a NOTAM — the popup lists those times; check them, and the NOTAMs in WX Briefing, before flight.

**Own-ship** — Blue chevron showing aircraft position and heading. Shown only while the GPS has at least a 3D solution — the same thing the Stratux status page (192.168.10.1) reports as *GPS solution: 3D GPS* or *3D GPS + SBAS*. With *No Fix* or *Dead Reckoning* the chevron, its track line, range rings and the magenta line to the next waypoint disappear rather than sit at a stale or wrong position, and the map stops following; they come back on the next 3D fix. The same applies to own-ship on the radar page and on geo-referenced approach plates.

If position simply stops *arriving* — a Wi-Fi or Stratux-link dropout, while the Stratux itself still has its fix — the chevron is not removed at once. It stays at the last known position, **dimmed** — and so do its range rings and magenta line, since they are drawn from the same stale position — and the GPS badge reads **STX GPS STALE**. The track line is removed and the map stops following. If no new fix arrives within **15 seconds of the last one**, the chevron is removed as above (at 150 kt that is up to about 0.6 nm of travel). The next 3D fix restores it at full brightness. This hold is on the moving map. The instrument strip on the right shows ground speed and altitude at a glance.

**Position banner.** When own-ship can't be trusted, a banner appears at the top of the map saying why, in plain words:

| Banner | Colour | Meaning |
|---|---|---|
| **POSITION HELD · 9 s** | amber | Position stopped arriving; own-ship is held dimmed and hides when the count reaches 0 |
| **POSITION LOST** | red | Own-ship is off the map (no data for 15 s, or the Stratux GPS has no fix) |
| **POSITION FROM ENGINE MONITOR** | amber | The Stratux link is down; position is coming from the engine monitor's own link to Stratux |
| **A VPN IS ON** | red | A VPN is connected — it breaks the Stratux link. Shown on the ground too |
| **POSITION RESTORED · dropout 14 s** | green | Shown for 5 seconds when the problem clears |

The second line names the cause, link by link: *Stratux GPS has no fix (4 satellites)*; *No data from Stratux or the engine monitor for 12 s — tablet Wi-Fi problem* (both lost at once means the tablet's Wi-Fi); *No data from Stratux — engine monitor still connected: problem at the Stratux*; or a VPN. The banner only appears after own-ship has had a fix this session (except for a VPN), so it doesn't nag while the Stratux is starting up.

Tap **DISMISS** to hide it for the current problem; it returns only if a new problem starts. Tap the text to open the GPS detail panel. Touching the banner never does anything to the map underneath it — it can't open an airport, pan the map or start a tap on anything below, even when DISMISS makes it disappear under your finger.

**GPS detail panel.** Tap the GPS badge (or the banner text) for a live panel under the status bar: own-ship status, the cause, and one row per link — **Stratux GPS** (solution, satellites, accuracy, how long the Stratux has been up, and *Stratux restarted at 11:40 — power interruption?* if it rebooted in the last 5 minutes), **Wi-Fi link tablet ↔ Stratux** (OK, or LOST with seconds and the last error Android reported), **Engine monitor link**, and **VPN** (Off / A VPN IS ON / Unknown, with **OPEN VPN SETTINGS** when one is on). Below that is the list of dropouts on this tablet (time, length, cause), kept across restarts. **FULL LOG** opens the diagnostic log; **CLOSE** closes the panel.

**Traffic** — ADS-B targets shown as arrows with callsign and relative altitude (+/−). Tap a target for full details: callsign, altitude, ground speed, squawk. Traffic disappears automatically if stale.

**Route line** — When a route is loaded, the magenta line connects waypoints. Your current leg is highlighted: a solid magenta line from your aircraft to the next waypoint — the same next waypoint as the route table and instrument strip. A waypoint counts as passed when you come within 1 nm of it, or once you are beyond the line through it square to the leg you flew in on (passed abeam, however far off course you are); then the route table, instrument strip and magenta line all move on to the next one. Turning away — on the takeoff roll, in a hold, or a 180° for weather — no longer passes waypoints that are still ahead. From the moment a route is loaded the line points to the first en-route waypoint, not back at the departure airport. The nav strip below shows distance and ETE to the next waypoint and destination.

**Direct-To (D→)** — Tap **D→** on the map to fly from where you are now straight to a waypoint. The panel lists your route's waypoints, the next one first, then the rest ahead, then the ones already passed, each with its distance from you. Tap one to go direct to it: it becomes the next waypoint in the route table, the instrument strip and on the map, waypoints before it count as passed, and the route continues as normal after it. Or type any airport (the K is optional), navaid or fix in the **Identifier** box and tap **GO**. When an identifier is more than one thing — *CAE* is both the Columbia VORTAC and KCAE airport, 6 nm apart — the panel lists them with their distances and you pick one. If it is on your route you go direct to that waypoint; if not, it is inserted as the next waypoint, before the one you were heading to, and after it the route continues to that waypoint. An airport inserted this way is not treated as a fuel stop (it is a normal route edit and is saved with the route; to take it out, tap **EDIT** in the route table and delete it like any waypoint). This uses the on-tablet data, so it works in flight. The magenta line then runs from the point where you pressed it to the waypoint and stays put, so drifting off it shows as being off course; the waypoint is passed when you reach it or pass it abeam on that line, and then normal legs resume. It needs a GPS fix: without one the panel says *No GPS position — direct-to needs a fix* and nothing changes. With no route loaded, Direct-To makes a route from your present position (**PPOS**) to the point you chose. The airport popup's **Direct-To** button is unchanged: it replaces the route with departure → that airport.

**Radar loop** — When radar is enabled, a slider appears (bottom of map area) to scrub through up to 55 minutes of NEXRAD history.

**Radio frequencies (FREQ)** — Tap **FREQ** (top right of the map) for the radio panel. Type the frequency a controller gives you **without the leading 1** — every COM frequency starts with it: **3 5 7 5** is **135.750**, **2 1 7 2 5** is **121.725** — and tap **ENTER**. It becomes the **current** frequency, shown on the FREQ button so you can glance at it, and goes to the top of the **history** with the time and your altitude. Tap an older frequency in the history to make it current again; **✕** removes one. Only COM frequencies are accepted (118.000–136.975 MHz on 25 kHz channels); anything else is refused with the reason. **CLR** clears what you typed, **⌫** removes the last digit. The history (last 20) is kept on this tablet. FlyTab does not tune your radio.

**Radio calls (FREQ → CALL)** — Tap **FREQ**, then **CALL**, for a tower, ground or approach call written out to read aloud. FlyTab opens on the call it **suggests**: at a towered field *taxi out*, *ready for departure* after the run-up, or *clear of runway* after a landing; in the air *inbound* to a towered destination (tower within 15 nm; approach within 25 nm where the airport has its own approach control), otherwise *flight following*. With no route it suggests a tower only when you are flying toward it. Pick another call from the list at any time. The call on screen is never swapped while you read: a newer suggestion appears as a **SUGGESTED** button above it.

- **Filled in for you**: who you are calling, your call sign, distance and direction (magnetic), altitude to the nearest 100 ft, and the destination from the active route. Position needs a current 3D GPS fix (no older than 5 seconds); without one no call is shown.
- **Yellow blanks** such as **[ATIS]** or **[runway]** are things FlyTab does not know. Choose them from the lists below the call. A runway, ATIS letter or taxiway is cleared when the airport changes.
- **Altitude is from GPS.** Say what your altimeter reads.
- **Check the facility name.** The FAA data FlyTab carries has no spoken facility names, so the name is worked out from the city or the airport and can be wrong. Check it in the Chart Supplement, correct it once and tap **SAVE**: it is kept on this tablet. Clear it and SAVE to go back.
- **Frequency**: tap it to make it the current one. Where approach sectors are published by direction and altitude, FlyTab shows the one for your position; when it cannot tell, it shows all of them.
- **SHOW NUMBERS / SHOW WORDS** switches between "two thousand five hundred" and "2,500".
- **Call sign**: MORE → Configuration → **Radio Calls** sets the aircraft type as you say it, and whether "Experimental" (first call only) and "November" are said. "November" is off: the AIM (4-2-4) drops it when the aircraft type is said, so the first call is "Experimental RV niner one niner four Juliett Tango".

CTAF self-announce and emergency calls are not included. FlyTab does not transmit or tune your radio, and what the controller says always comes first.

**Engine box** — Top right of the map, below the corner buttons: live engine values from the engine monitor (EDM), CARB TEMP by default. Choose what it shows in the layer panel under **Map Engine Box** — up to 6 of CARB TEMP, RPM, MP, FF (fuel flow), % PWR, OIL TEMP, OIL PRESS, CHT MAX (hottest cylinder), EGT MAX, VOLTS, AMPS, FUEL PRESS, FUEL L and FUEL R (tank levels), EGT 1–4 and CHT 1–4 (each cylinder), EGT SPREAD and CHT SPREAD (hottest minus coolest cylinder), and OAT. **OAT is not measured:** the Dynon D-180 does not send its OAT on either serial port, so FlyTab shows the engine monitor's value, labelled **OAT ISA** (standard atmosphere at your pressure altitude) or **OAT ATIS** (the temperature you entered on the ENG page — shown only on the ground, below 40 kt; airborne it is ISA again, since the ATIS value is the field's); it reads **--** until the engine monitor has a pressure altitude. The box updates as soon as you flip a toggle and remembers the choice on this tablet. Values are colored with exactly the same limits as the ENG page: CARB TEMP amber above 32°F up to 70°F (carb-ice range) and red at 32°F or below (0 or below means no probe and isn't colored); OIL TEMP amber from 220°F, red from 245°F; OIL PRESS red at or below 25 or at or above 100 psi, amber at or below 55 or at or above 95; CHT MAX amber from 380°F, red from 435°F; EGT MAX amber from 1500°F, red from 1650°F (limits changed in the config's `enginePage` section apply to both). MP, FF, % PWR and VOLTS show **--** when they read zero (as on the ENG page), as does a cylinder's EGT or CHT (an unfitted probe); FUEL PRESS and FUEL L/R show **0** (a failed pump, vapor lock or an empty tank must not look like a missing sensor); single cylinders use the CHT MAX / EGT MAX colors. Every value shows **--** whenever the engine monitor isn't sending current data — including when the Pi is up but the EDM itself has gone quiet for 5 seconds — rather than an old reading.

**Vne / Va pill** — Just under the engine box, styled like one of its rows (in its place when the engine box is off): **VNE 161  VA 94**, and under it **@ 8,000 · 40°F · 3H AGO** — the highest indicated speed allowed at that altitude, your maneuvering speed at your current weight, then the altitude and OAT those numbers were worked out for and how long ago you entered them. Tap it to open the Vne / Va card over the map; tap the pill again or **✕** to close it. The entries are manual and are **kept between flights**, so the pill does **not** follow you as you climb or descend, and after a restart it still shows your last entries: the second line tells you which altitude and OAT it was worked out for and how old the entries are (*JUST NOW*, *12M AGO*, *3H AGO*, *2D AGO*). The age is that of the **oldest** of the altimeter, altitude and OAT, so it only reads *JUST NOW* when all three are fresh; changing KIAS does not change it, since KIAS has no effect on Vne. *AGE ?* means FlyTab does not know when one of them was entered (entries made before v13.18, or the tablet clock was changed). If the age is not from this flight, re-enter the altimeter, altitude and OAT before you rely on the number — on a warmer, lower-pressure day the true limit can be 10 kt lower. **—** means a value can't be worked out yet (see below). The pill never turns red; the over-Vne warning is in the card.

*Why Vne changes with altitude:* Van's sets the RV-9A's Vne at 210 mph (182.5 kt, used as 182) for **both** indicated and true airspeed, whichever is reached first — flutter depends on true airspeed. The D-180 red line does not move with altitude, so at altitude you can reach 182 KTAS before the tape turns red. FlyTab works out the indicated speed at which you reach it.

*Why Va changes with weight:* Va is 102 KIAS at 1,800 lb (max gross). A lighter airplane stalls at a lower speed, so Va drops with the square root of weight: about 94 KIAS at 1,534 lb, 84 at 1,224 lb. Va does not change with altitude. It is never shown above 102; over gross the card says **⚠ Over gross**.

**Card layout, top to bottom:** **KIAS** and **Altitude** (the entries you change most), then **Vne here / Va** and the WITHIN / AT / OVER VNE badge right under them, then **Altimeter** and **OAT °F**, then the explanation (which limit governs, the weights used, pressure and density altitude, Vno / Vfe, notes).

**Enter in the card** (manual entry; every value is kept for next time):
- **Altimeter** — the setting in the Kollsman window, inHg. Range 27.50 to 31.50. **−.01 / +.01** buttons (an empty field starts at 29.92) or type it with its decimal point — **3012** is refused, type **30.12**.
- **Altitude** — what the altimeter reads, ft. **−500 / +500** buttons or type it. FlyTab turns altimeter + altitude into pressure altitude; if that is outside −1,000 to 18,000 ft it is refused (shown in red with the pressure altitude and the range), never rounded to the nearest limit.
- **OAT °F** — **−1 / +1** buttons start from the standard temperature at the entered altitude. Use OAT, not TAT.
- **±** changes the sign of the altitude or OAT (the tablet keyboard may have no minus key).
- **KIAS** — optional; **✕** clears.

**Read in the card:**
- **Vne here: NNN KIAS**, always rounded **down**, with the limit that governs: *182 KTAS governs* (true-airspeed limit comes first) or *182 KIAS governs* (the normal red line comes first — low and cold).
- **Va: NN KIAS**, rounded **down**, and the weight it was worked out from: *Weight 1,534 lb · Pilot 190 · Passenger 170 · Baggage 20 · Fuel 20.0 gal*. The pilot, passenger and baggage weights are the ones on the **W&B** page (MORE → Weight & Balance) — they are kept until you change them there, so **check the passenger and baggage weights after a flight with a different load**. Fuel is your tracked fuel, as everywhere else. When fuel is not tracked, or tracking is not current (it may read high), fuel is **left out** — *fuel not counted* — which makes Va lower, the safe side. With no pilot weight on the W&B page the card says *Enter weights in W&B for Va* and the pill shows **Va —**. Va follows fuel burn and W&B changes by itself.
- With KIAS entered: the TAS (rounded **up**) and a badge — **✓ WITHIN VNE · margin N kt**, **⚠ AT VNE** (KIAS equal to Vne here) or **⚠ OVER VNE by N kt** (red badge and a red frame around the result).
- Pressure altitude, density altitude and ISA deviation.
- **Vno 156 · Vfe 78 KIAS** — indicated limits, shown for reference only; they do not change with altitude.
- *IAS ≈ CAS. Position error not applied.* No airspeed calibration is applied yet.

Reference only. The POH and placards govern. At 180 kt, ram rise makes the OAT probe read 3–4 °C high, which makes the result conservative.

**Sticky valve check** — A sticking exhaust valve on a cold start ("morning sickness", NTSB SA-109, Lycoming SB 388C) can cost you power on takeoff. From engine start until you apply takeoff power, FlyTab watches the engine monitor for the signs: one cylinder's EGT running far below the others, an EGT or CHT that heats up much more slowly than the other three after a cold start, and a rough, unsteady idle. It runs on the tablet, whichever page you are on. **It is advisory, not a certified instrument:** it can miss a real problem, and it is not a substitute for the checks in your engine manual. Inspect per Lycoming SB 388C; see also SI 1425A and SL L197A.

**When the verdict appears.** Nothing shows until the check has made its first judgment, at the first of: you start taxiing (ground speed 3 kt or more), the engine reaches run-up RPM, or 10 minutes after start. **No banner before that means "not yet judged", not "OK".** After it first appears the verdict can still change as more of the start is measured, for example from CHECKING to NO-GO. It never goes back to a less serious warning; CHECKING, NOT RUN and PARTIAL can resolve to VALVES OK as more checks complete. **VALVE CHECK… checking** (neutral) shows only after that first judgment, on a cold start, while the slow-heat-up comparison is still waiting for its few minutes of data; it resolves by itself.

**What each verdict means** (the banner sits at the top centre of the map, and on the ENG page; with an approach plate overlaid, it sits just below the plate's bar):
- **NO-GO** (red) — the check found a cylinder with a sticking-valve pattern, e.g. `CYL 3 EGT 300°F vs 1190°F others`. **Do not take off.** Shut down and inspect per SB 388C. A NO-GO cannot be dismissed while the engine is running; it can be dismissed once FlyTab has seen the engine stop. It stays up until you dismiss it, even across an engine restart (see *When a warning clears* below).
- **CAUTION** (yellow) — something unusual that is not a clear valve sign, such as a rough idle or a slow CHT rise. Check before flight. You can dismiss it.
- **VALVES OK** (green) — everything the check looks at was measured and nothing was out of range. It does not prove the valves are fine.
- **VALVE CHECK PARTIAL** or **NOT RUN** (neutral) — some or all of the checks could not run, usually because the engine was already warm or the engine monitor did not send enough data. NOT RUN also shows if FlyTab could not load its threshold file (the banner says so); in that case no check is being done at all. The banner names what was not run. Nothing was found, but not everything was looked at.

The banner can also carry yellow notes that do not change the verdict: a long time since the last flight (from your logbook), a long ground idle, or a high carb temperature on the ground (a heat-soak sign).

**In flight.** Once FlyTab knows you are flying — it has seen takeoff power on this engine run, or the Stratux reports a current GPS ground speed above 30 kt — whatever valve-check banner is up over the map shrinks to a small tag at the top in the same colour, so it doesn't cover the map: **NO-GO · CYL 3** (red), **CAUTION · CYL 4** (yellow; just **NO-GO** or **CAUTION** if no single cylinder is named), **VALVES OK** (green), **VALVE CHECK PARTIAL**, **VALVE CHECK NOT RUN** or **VALVE CHECK…** (grey). A tag has no DISMISS; tapping DISMISS on the ENG page's full banner removes the tag too, and a banner you dismissed before takeoff does not come back as a tag. The ENG page keeps the full banner. If the check's settings could not be loaded, its *NOT RUN* banner stays full size. If the engine monitor drops out in flight and FlyTab can't confirm you are still flying (no current GPS speed), the full banner comes back until FlyTab sees takeoff power again. Once FlyTab has seen the engine stop after landing, the normal banner is back, and can then be dismissed. The amber **IN-FLIGHT** warning below is not shrunk. After a sudden power reduction, if one cylinder's EGT drops sharply while another rises, an amber **IN-FLIGHT** warning appears. It never becomes a NO-GO. If the engine monitor drops out for more than 30 seconds after takeoff and comes back, and FlyTab has a current GPS ground speed above the landing-speed limit, it treats the return as an in-flight restart: no new verdict is shown, and anything it finds appears as an amber in-flight line. Without a current GPS speed it cannot tell, and shows a normal verdict instead.

A few details:
- **A reading of 0°F counts.** A cylinder that isn't firing at all may read 0. So does a failed probe; either one is worth checking on the ground. There is no setting to ignore a probe you know is bad: a dead probe that reads 0 (or far below the others) gives a NO-GO on every start until it is fixed. A cylinder with no reading at all is left out of the cold-cylinder comparison (the other three are still compared), but the heat-up and roughness checks can't run, so the result is PARTIAL at best.
- **Rough idle is only caught when it is gross.** For now the RPM-roughness limit is set well above a normal idle, so only a very rough, unsteady idle gives a CAUTION.
- **Gaps restart the count.** The timers only count while the engine monitor is sending current data. Even a few seconds with nothing from it restarts them.
- **Run-up dropouts don't count as a shutdown.** The few seconds of 0 RPM the EDM often shows during run-up don't end the engine run, and the temperatures read in those seconds still count.
- **When a warning clears.** A NO-GO cannot be dismissed until FlyTab has seen the engine stop (RPM below 300 for 30 seconds). Once it has been shown, a NO-GO stays up, across the stop and any later restarts, until you tap DISMISS. If the engine monitor was off or out of reach for more than 30 seconds (for example, master off right after shutdown), FlyTab can't tell whether the engine stopped: it keeps the NO-GO up, treats the next RPM above 500 as a new start, and offers no DISMISS until it has seen an engine stop. A CAUTION works differently. After a stop FlyTab did see, the next engine start begins without it, whether or not you dismissed it, with two exceptions. A CAUTION found before the verdict first appeared is shown when that engine run ends and stays, even across restarts, until you dismiss it. A CAUTION carried across a data gap stays up in the new run; once FlyTab then sees the engine stop, the start after that begins without it, whether or not you dismissed it. A warning you have dismissed does not come back, unless the check finds it again. FlyTab keeps these warnings only while it is running: closing FlyTab, or its automatic restart after a crash, clears every valve-check banner, including a NO-GO, and the check starts over with the engine data that comes in next. If that happens in flight, the new check usually shows *VALVE CHECK PARTIAL* or *NOT RUN*; it is a small tag while the Stratux GPS speed is current, and a full banner (dismiss it) if FlyTab has no GPS speed.
- **Where it's recorded.** Each warning is written to the diagnostic log (long-press the version badge).

Treat it as a reason to check the engine on the ground before flight, not as a diagnosis.

**Airport popup** — Tap any airport symbol for runway data, elevation, frequencies, fuel availability, and direct-to shortcut. The top of the panel shows the airport's identifier and its name in capitals, with **✕** on the right (the city, CTAF and elevation line that used to be under the name is gone: elevation, pattern altitude and frequencies are in the **INFO** tab; the flight category is in the **WX** tab). Under it, the **nav row** shows two lines from your position, e.g. **053° · 6.2 nm** and **↓ 640 fpm to pattern alt 1,486 ft**, with the **ENGINE OUT** button on its right. It updates every second while the panel is open:
- **053°** — the **magnetic** bearing from you to the airport (the great-circle course to its reference point, corrected for the magnetic variation where you are), three digits, 360 for north. It reads e.g. **053°T** (true) in the rare case FlyTab has no magnetic variation. Within 0.1 nm of the airport's reference point there is no bearing (it would swing wildly): line 1 shows only the distance, e.g. **0.0 nm**.
- **6.2 nm** — the straight-line (great-circle) distance to the airport's reference point; one decimal below 100 nm, whole miles above.
- **↓ 640 fpm to …** — the descent rate that gets you from your GPS altitude down to pattern altitude by the time you reach the airport at your current ground speed (height to lose ÷ minutes to go, to the nearest 10 fpm). It shows when you are more than 100 ft above pattern altitude, more than 0.5 nm out and doing at least 30 kt. Within 100 ft of pattern altitude (above or below) the second line reads **at pattern alt 1,486 ft**; more than 100 ft below it (climbing out, or on the ramp) **below pattern alt 1,486 ft**; otherwise it is just **pattern alt 1,486 ft**. The altitude is GPS altitude (MSL) from the Stratux's live WiFi position feed, not the altimeter; when only the Stratux's GDL 90 feed is arriving the descent is left out (that altitude is not true MSL).
- **pattern alt 1,486 ft** — the airport's published traffic-pattern altitude (MSL) when the FAA publishes one, otherwise field elevation + 1,000 ft. Shown for every airport with an elevation.

The bearing and distance need a current 3D GPS position (no older than 5 seconds) — from the Stratux, or from the engine monitor's GPS feed when FlyTab is using that; without one only the pattern altitude shows. The descent figure (and *at* / *below pattern alt*) also needs the GPS altitude from the Stratux's live WiFi feed. Everything in the panel, in every tab, uses the same two text sizes as the LAYERS panel and one font: everything you read or act on — names, values, readings, warnings (turn cue, *too steep*, wind and TFR lines, weather chips, METAR and TAF text), tabs and buttons — at 16 px, and only labels (section titles, field labels such as ELEV or CTAF, column headers, badges, times) at 14 px; nothing lighter than bold, dark text only (no pale grey, bright green or bright blue lettering). Numbers use evenly spaced digits so columns line up. The **D→ DIRECT · + ROUTE · PLATES** buttons are white rounded pills with a blue outline, every tab and button is at least 56 px tall, and the selected tab is dark blue and underlined. Each frequency row in INFO is a full-height tap target (tap it to show the frequency large). In the **WX** tab the flight category is the coloured bar and dot at the left of the METAR card, with its name (VFR, MVFR, IFR, LIFR) in black. The weather chips under the METAR rows keep their intensity: **−RA** (light rain), **+RA** (heavy, in amber), **VCSH** (showers in the vicinity), thunderstorms (**TS**, **+TSRA**, **VCTS**) in red — read from the METAR itself, not its remarks. Its **DIAG** tab shows the airport diagram; tap the diagram to open it full screen in the approach-plate viewer (pinch to zoom, own-ship shown on geo-referenced plates). Plates that have no converted image are drawn from the PDF, in the DIAG and IAP tabs alike.

**FAA REMARKS** — The FAA's own remarks for the airport (the remarks in its NASR airport record), in the **INFO** tab between **IFR CLEARANCE** and **MY NOTES**. They are grouped under small labels in this order: **General**, **Operations** (attendance, pattern altitude, fees, customs, arresting gear), **Runway 06** and so on (markings, surface, lights, VGSI for that runway), **Obstructions** (with the runway end when the FAA ties it to one, e.g. *Obstructions · Runway 18* — an approach slope or a tree line off that end), **Lighting** (lighting schedule, pilot-controlled lighting, beacon), **Fuel** and **Services**. The text is exactly as the FAA writes it, abbreviations and all (*ACTVT REIL RWY 06 & 24; MIRL RWY 06/24 - CTAF*, *DEER ON & INVOF ARPT*, *FOR CD CTC CHARLOTTE APCH AT 704-359-0241*). Owner/manager names, addresses and phone numbers are behind a **Contacts (n)** row, and FAA administrative remarks (such as the airspace determination *PRVDD VFR/PR USE*) behind an **FAA admin (n)** row: tap the row to show them, tap again to hide. A long group shows its first 6 remarks, then a **More (n)** row: tap it for the rest (a large field like KADW has 50+ general remarks). An airport with no FAA remarks shows no section. The remarks are part of the NASR data on the tablet, so they work in flight with no internet; they arrive with the next NASR update at home, once the home server's NASR bundle includes them (**Sync** in Data Status, or restart FlyTab on home WiFi), and until then the section is simply not there. If that cycle was loaded without its remarks (by an older FlyTab, or the remarks could not be saved), FlyTab loads the NASR data again at the next start or **Sync** — at most twice for the same NASR data; if they still do not appear, the diagnostic log (long-press the version badge) says why, and **Force reimport** in Data Status tries again. They are the FAA's remarks for the current NASR cycle — check NOTAMs for anything temporary.

**MY NOTES** — Your own notes for the airport, at the bottom of every airport panel's **INFO** tab, under **IFR CLEARANCE** (scroll the INFO tab down to reach them): a private strip's prescribed arrival and departure, which runway to land and take off on (*SC76: land 3 uphill, take off 21*), who to call, where to park. Tap the box and type with the tablet keyboard; while you type, the whole panel scrolls as one (the header and glide block scroll away) and the notes are brought to the top so the keyboard does not cover them; the panel goes back to normal when the keyboard closes. There is no save button: the note is saved about a second after you stop typing, and again when you tap a tab (leaving INFO), close the panel, open another airport or leave FlyTab. The line above the box says **Saving…** / **Saved**; if a save fails it says **Not saved** in red, your text stays in the box and is saved on the next change or when you close (if it fails after the panel closed, a message tells you, and the text is back in the box the next time you open that airport — unless FlyTab is restarted first: until it is saved, that text is kept only in memory). With a large Android font size the panel's row of tabs scrolls sideways (swipe it to reach **A/FD**); a tapped tab is always brought fully into view. Delete all the text and the note is removed. Each note is a plain text file on the tablet, **Documents/FlyTab/notes/<ID>.txt** (e.g. `SC76.txt`, `KLKR.txt`), so it survives *Clear Data* and reinstalling FlyTab, and you can read or copy it with any file manager. **Flight Upload** copies new and changed notes to the home machine (see Logbook → Flight Upload). If the box stays grey with *Notes can't be read — storage permission needed*, FlyTab has lost Android's "All files access" (this happens after a reinstall): restart FlyTab and tap **OK** on its *Storage Access Required* message, turn on "Allow management of all files", then reopen the airport. The box stays locked until the note can be read, so an empty box can never be saved over a note you can't see. An airport whose identifier can't be a file name shows *Notes not available for this airport*.

**Engine-out glide** — The airport panel shows, right under the nav row, whether you could glide to that airport if the engine quit now, and how. It updates every second while the panel is open. Turn it on and off with the **ENGINE OUT** button at the right of the nav row: solid dark blue with white text = on, white with a blue outline = off. The choice is the same for every airport and is kept when FlyTab restarts (it starts out on); turning it off also takes the glide line off the map. While it is on, the block shows whenever there is a 3D fix from the Stratux GPS over WiFi — **on the ground too, at any ground speed** (on the runway it reads OVER RWY; parked on the ramp or taxiing it will typically read CANNOT REACH for that airport; turn ENGINE OUT off if you don't want it there). When there are no glide numbers to show there is no block and no glide line on the map. If you opened the panel with ENGINE OUT already on, that place simply stays empty: the block appears by itself within a second of a fix arriving, and disappears again — rather than leaving frozen numbers — within a second of the fix being lost. Only after you **tap ENGINE OUT on** in the panel does one short grey message in that place say why there are no numbers — never a number and never a coloured verdict: **ENGINE OUT · no GPS — needs the Stratux GPS over WiFi** (no position from the Stratux, or none for more than 5 seconds — check the tablet is on the Stratux WiFi); **ENGINE OUT · no GPS altitude from the Stratux** (the Stratux's position is arriving — your own-ship is on the map — but not the GPS altitude the glide check needs, which comes only over the Stratux's live position feed on its WiFi connection; FlyTab reconnects that feed by itself, so wait for it to come back); **ENGINE OUT · waiting for a 3D GPS fix** (the Stratux is talking but its GPS has no 3D fix yet); **ENGINE OUT · not available for this airport** (heliports, seaplane bases and airports without an elevation or position never get a glide check; the button still switches the setting there); **ENGINE OUT · glide check unavailable** (the check could not be worked out from the data it has). The block replaces that message within a second of a fix arriving, and while that panel stays open the message replaces the block — rather than leaving frozen numbers — within a second of the fix being lost. Opening another airport, or closing the panel and opening it again, is quiet again (no message) until you tap ENGINE OUT on there. FlyTab plans what you would do if the engine quit: turn toward the airport and land on the runway. It checks the glide (a turn at the safety bank angle toward it, then a straight glide with the wind) to the **nearest part of the nearest runway**, arriving at least **200 ft above the field** (the safety margin). There is no final point off the end of the runway any more, and no allowance for lining up. Two cases are handled on their own:
- **On a short final** — lined up with a runway (within 0.1 nm of its extended centreline, track within 30° of the runway heading) and no more than 1 nm from its end — FlyTab checks a straight glide to the runway end itself, down to that end's own elevation, with no 200 ft margin, using the airport's METAR wind along the runway for the ground speed. TO then reads *on final*.
- **Over the runway** — "over the runway" means over the pavement or within 150 ft of its edge (for a runway narrower than 100 ft, within 200 ft of the centreline). The block just reads **✓ OVER RWY 06/24** when you are there no more than 200 ft above the field **and** either you are rolling at taxi speed (below 25 kt), or you are moving along the runway (within 30° of either direction), within 100 ft of its elevation, slower than the stall speed in your aircraft settings (Vs1, 48 kt) — a long landing's rollout or a late takeoff roll, however much runway is left — or you are lined up with enough runway left ahead to glide down from your height and still have 1,000 ft to stop. Higher than 200 ft, lined up with that much runway ahead, it reads GLIDE OK with the height above the 200 ft margin, *0.0 nm* and *on course* (no turn). Anything else over the runway is planned as a turn back, with the turn and the glide counted: lined up but with too little runway left ahead (for example climbing out, or too high halfway down), to the end of the runway behind you; crossing the runway, to its middle — except on a short final to another runway: crossing a runway's pavement on short final keeps the short-final plan (lined up over a runway with too little left, it is always the turn back behind you). Where runways cross, the one you are lined up with counts. This can read lower than you would really need where a slip or a 360° turn would get you down, but never higher.

The top line is one of:

| Line | Colour | Meaning |
|---|---|---|
| **✓ GLIDE OK · 240 ft high** | green | You can reach the nearest part of the runway and arrive that much above the 200 ft safety height over the field — or, on a short final, reach the runway end with that much height left over |
| **✗ CANNOT REACH KLKR · 1,250 ft low** | red | The glide to the runway is out of reach by that much; the heading still points at the runway |
| **✓ OVER RWY 06/24** | green | You are over the runway, no more than 200 ft above the field, lined up with room to land ahead (or at taxi speed): you have made it. No rows and no line on the map |
| **RUNWAY POSITION NOT KNOWN · steer to the airport · 300 ft high** | grey frame | FlyTab has no position for the runways, so it checks the glide to the airport's reference point instead (amber with the height to spare; out of reach it reads **✗ CANNOT REACH KLKR · N ft low** in red with *RUNWAY POSITION NOT KNOWN · steer to the airport* under it) |
| **NO SUITABLE RUNWAY · steer to the airport · 300 ft high** | grey frame | No runway is known to be long enough for the aircraft — too short, or no length in the airport database — or none is a land runway; same check to the airport (and the same red CANNOT REACH line when out of reach) |

"Spare" heights are rounded down and shortfalls rounded up, so the number never flatters you.

Below it, six rows:
- **TO** — where to glide: **RWY 06/24** with *nearest part* under it (the nearest part of that runway), **RWY 06** with *on final* under it (on a short final to that runway end), or the airport identifier (**KLKR**) when the runway position is not known or no runway is suitable.
- **HEADING** — the **magnetic heading to steer** in large figures (allowing for the wind on the way), with a turn cue from your current track under it: **↱ turn right 40°**, **↰ turn left 25°**, or **↑ on course** (within 5°).
- **DISTANCE** — how far that is, e.g. **4.7 nm**.
- **AIRSPEED** — the best-glide speed to fly, from **Best-Glide Speed (KIAS)** in MORE → Configuration (e.g. **65 KIAS**).
- **DESCENT** — the descent rate that arrives exactly at the needed height (e.g. **820 fpm**); under it, your own descent rate and how it compares with that number: *now 760 fpm · 60 shallower* (820 − 760), in red *now 750 fpm · 300 too steep* (against 450), or *now 820 fpm · on target* when the two numbers are the same. Your rate is worked out from the GPS altitude over the last 10 seconds; it reads *now —* for the first few seconds after the panel opens or the GPS comes back, and 0 when you are level or climbing.
- **GLIDE PATH** — the same height as the top line, signed: **+240 ft** above what you need, or **−816 ft** (in red) below it.

(The old *Fly 194° · 4.7 nm to …* and *Be at 1,443 ft or higher there* lines and the TARGET / PROJECTED / MEASURED rates are gone: TO, HEADING, DISTANCE, DESCENT and GLIDE PATH replace them.) The last line shows the winds used, for example **Runway: METAR KLKR 240/12G18 (18 min) · Glide: 250/14 at 6,000 ft · FIS-B**. The **Runway** part is the airport's METAR (or one within 10 nm, at most 75 minutes old); it sets the ground speed on a short final and the tailwind warning. The **Glide** part is the wind used for the turn and the glide. The wind near the ground is usually lighter than higher up, so FlyTab uses the airport's METAR wind only in the **lowest 1,000 ft above the field** (the **Surface Wind Used Up To** setting) and the winds aloft above that (FIS-B, else the winds downloaded for route planning) — or, when there are no winds aloft, a 10 kt headwind on every heading. When you are higher than 1,000 ft above the field, both count, in proportion to how much of the glide — from your height down to the 200 ft margin — is above and below 1,000 ft (from 3,000 ft above the field: 2,000 ft of it above and 800 ft below, so about 70 % the upper wind and 30 % the METAR). The line names what is used:
- **Glide: 250/14 at 3,000 ft · FIS-B above 1,000 ft · METAR KLKR VRB/04 (8 min) below** — winds aloft and the METAR;
- **Glide: assumed 10 kt headwind above 1,000 ft · METAR KLKR VRB/04 (8 min) below** — no winds aloft; the assumed part is in amber;
- **Wind: METAR KLKR VRB/04 (8 min) · runway and glide** — at or below 1,000 ft above the field, the METAR alone (named once);
- **Glide: 250/14 at 3,000 ft · FIS-B**, or in amber **Glide: NO CURRENT WINDS ALOFT · 10 kt headwind assumed** — no METAR wind, so that wind at every height.

On the turn and the glide the METAR wind never makes things look better: a variable wind counts as a headwind of its speed (or its gust, if higher) on every heading, a calm one as no wind, a tailwind from the METAR is not counted, and with a gust FlyTab works the glide out with both the steady and the gust speed and uses whichever gives the slower ground speed (the same for gusting winds aloft). On a short final the METAR wind along the runway sets the ground speed, a tailwind included. On a short final with a tailwind from the METAR, an amber **RWY 06: 8 kt TAILWIND** is added. The altitude is GPS altitude, not the altimeter. Terrain and obstacles are not considered.

On the map, while the panel is open, a line runs from your aircraft to the point to fly to (the nearest part of the runway, or the runway end on a short final), with a ring at the point, in the colour of the top line (green, red, or amber for the grey-frame states). Over the runway there is no line. The lines go away when you close the panel and do not block map taps.

The numbers come from settings in **MORE → Configuration**: on the **Aircraft** card, **Best-Glide Speed (KIAS)** (default 65), **Glide Sink Rate** (default 700 fpm at sea level, prop windmilling, at gross weight) and **Glide TAS/Sink Increase (% per 1,000 ft)** (default 2); on the **Engine-Out Glide** card, the turn bank angle, safety margin, the headwind assumed with no wind data, **Surface Wind Used Up To (ft above field)** (default 1,000; 0 = never use the METAR wind in the air), the on-course band, how old and how far away a wind or METAR may be. (The final-point, line-up and plan-B switch settings are gone with the final point.) (The old **Show Glide Block Above Ground Speed** setting is gone: the ENGINE OUT button replaces it. The emergency glide list below is unchanged: below 25 kt ground speed — or the value you saved in that setting before it was removed — it does not count you as flying and lists every airport as MARGINAL.) A glide speed and sink rate that together give a still-air glide flatter than 20:1 are taken as a mistake, and both go back to their defaults. Tap **SAVE CONFIGURATION** after changing them.

The emergency glide list that appears when the engine monitor detects an engine problem uses the same glide model and settings to decide which airports you can reach (the nearest part of each airport's runway, as above), and also checks the terrain along the way. It has no METAR for each airport, so it uses the winds aloft or, without them, the assumed 10 kt headwind. It needs a current GPS fix: with no fix, or no position in the last 5 seconds, it shows **No GPS** instead of listing airports from an old position.

**WX tab** — The airport's latest METAR (flight category, wind, sky, visibility, temperature, altimeter, the raw report, where it came from — **FIS-B**, **INTERNET** or **PLAN** — and its age, flagged **⚠ STALE** past 75 minutes) with the airport's **TAF** under it. The TAF comes from FIS-B, and on the ground from the internet as well (FlyTab asks for it each time you open the panel, except while the tablet is on the Stratux WiFi or has no network at all — in the air only the FIS-B TAF can arrive). Whichever has the TAF issued later — by its issue time, e.g. *041535Z* — is shown, so an amended TAF over FIS-B replaces an older internet one and the other way round; the source label at the top is the METAR's. The TAF shows whatever source the METAR came from, and also when there is no METAR (the tab then reads *No METAR* above it). A newer TAF arriving over FIS-B while the panel is open replaces the one shown; if you opened the panel with no network and the tablet then gets one, FlyTab asks for the internet TAF once. A TAF downloaded on the ground is kept on the tablet, so the panel still shows it in flight (no internet there) until it expires. A TAF whose validity period has ended (e.g. *0416/0518* ends on the 5th at 1800Z) is never shown. An airport that issues no TAF shows none.

**WIND tab** — A compass rose showing wind against the field's runways, so you can see the crosswind/headwind picture at a glance. The arrow points *from* the direction the wind is coming from, same as any wind rose; the rose shows each runway end's number at its **approach end**, where it's painted on the runway — landing 05, the `05` is at the southwest end of the runway line (the 23 end), where you touch down — with parallel runways combined (e.g. `26L/R`) and the best end highlighted green. Below the rose, a table lists every runway end, best first: headwind (**HW**) or tailwind (**TW**, in red) and crosswind with its side — e.g. `9G17 L` is 9 kt steady, 17 kt in gusts, from the left. The rose is drawn in **magnetic** (marked **MAG**), like the runway numbers and ATIS: runway 06/24 runs along 060/240, and the wind arrow points where the magnetic wind says. METAR wind is reported in true, so FlyTab converts it; the wind line shows magnetic first with true in brackets, e.g. `METAR 258°M (250°T) · 12G22 KT`, and the local magnetic variation (from the World Magnetic Model, works offline) is shown under the table. Runway headings come from the runway's surveyed threshold positions in the airport database, so the head- and crosswind numbers are exact rather than estimated from the runway number. If an airport's runways have no threshold positions, headings are estimated from the runway numbers plus the variation, and a note says so. A line above the rose shows the METAR's source and time, flagged **⚠ STALE** past 75 minutes like the WX tab, and the rose updates on its own when a newer METAR arrives while the popup is open. Calm wind shows **CALM**; variable wind shows **VRB** with its speed and gust and a note that any runway may see that much crosswind. Defaults to live METAR wind; tap **MANUAL** to enter your own direction and speed — enter the direction **magnetic, exactly as ATIS/AWOS or the tower gives it** (`DIR °M`); FlyTab converts it to true for you. Tap the direction or speed value to open a number pad, type the digits, and tap **DONE**. A direction above 360 or a speed above 150 kt is refused and the pad stays open. Manual entry starts from the METAR wind (converted to magnetic) and always resets back to METAR the next time you open the popup; it never carries into a different flight.

---

### APT — Route Airports

Shows all airports on the active route. Tap any entry for the full airport detail view, including runways and approach plates. Use this as your pre-approach briefing page for destination and alternates.

---

### ENG — Engine Monitor

Live engine data from the Pi. Updates approximately every second.

The badge at the top tells you whether the numbers are current: **LIVE** — fresh data; **Ns ago** — the Pi hasn't sent anything for more than 5 seconds; **EDM NO DATA** — the Pi is up but the EDM itself has stopped sending (unplugged, rebooting, serial fault); **ENGINE MON. OFFLINE** — the Pi can't be reached. In every state but LIVE the last values stay on screen **greyed out** so you can see what they were, but they are not current readings.

| Gauge | What it shows |
|---|---|
| **RPM** | Engine speed with color-coded bar |
| **% Power** | Calculated power percentage |
| **Fuel** | Total usable fuel remaining (gal, your tracked figure from the tablet) and endurance |
| **GPH** | Fuel flow; shows ROP/LOP indicator for leaning |
| **EGT 1–4** | Exhaust gas temp, all cylinders, bar graph |
| **CHT 1–4** | Cylinder head temp, all cylinders, bar graph |
| **Oil Temp** | Oil temperature |
| **Oil Press** | Oil pressure |

**The FUEL STATUS panel reads the same tracked fuel figure as everything else.** REMAINING, ENDURANCE and RANGE come from your tracked tank state — or from a manual override if you have set one — the same canonical figure behind the fuel tanks widget, the route table's REM column and the DEST badge. They no longer read the EDM's own totalizer, which could disagree with the rest of the fuel displays.

**If no tank quantities have been entered, the whole panel says so.** REMAINING shows `--.-`, ENDURANCE and RANGE show dashes, and the total-fuel bar is empty with the label `--% (--.-/36 gal)` and no colour. That is deliberate: with nothing tracked the page has no live measurement, and showing full tanks there would tell you there is more fuel on board than is actually known. Enter your fuel — the **✎** button on the fuel tanks widget, or the Fuel Entry screen — to get live numbers back.

**Empty tanks look different from untracked tanks.** If you are tracking fuel and the tanks really are down to zero, REMAINING reads `0.0` and the bar is red. A red bar always means low fuel; a blank, colourless bar always means "no fuel data entered." The two never look the same.

**UNCONFIRMED banner.** If more than 45 minutes pass without the tracker integrating a fuel-flow sample (engine data dropped out, or the app was closed), the panel keeps showing the last tracked figure but marks it: REMAINING turns amber and an amber banner reads "UNCONFIRMED — TANK STATE NOT UPDATED IN 45+ MIN. REMAINING MAY READ HIGH; CONFIRM FUEL." The number is kept because it is still your best starting point, but it does not include anything burned during the gap, so it reads high. Confirm or re-enter your fuel to clear it.

**Engine data lost with the engine running — marked at once.** If engine data stops (the Pi stops sending) or freezes (the EMS goes quiet and the Pi repeats its last row) while the engine is running, FlyTab can no longer count the burn, so the tracked figure is marked UNCONFIRMED straight away instead of 45 minutes later. The banner then reads "UNCONFIRMED — ENGINE DATA LOST WITH THE ENGINE RUNNING; BURN NOT COUNTED. REMAINING MAY READ HIGH; CONFIRM FUEL." Every other fuel display marks it the same way as the 45-minute case: the fuel tanks widget, the instrument strip FUEL field, the route table's REM column, the DEST badge, the W&B fuel line and the TIC vs TRACKED block. "Running" means the last live engine reading showed the engine above 300 RPM, even if the fuel flow read 0 (the D-180 does at idle and taxi); with the engine stopped (0 RPM, even if a little residual fuel flow still shows) losing engine data marks nothing. The marking clears by itself when live fuel flow returns, and the fuel burned during the gap then shows up as the "Possible under-tracked burn during a comms gap" correction on the Fuel Entry screen. If engine data comes back with the engine already stopped, the marking stays until you enter fuel again (tic measurement, fuel stop, or the widget's **✎** / **CONFIRM**), because FlyTab does not know how much was burned. Re-entering fuel while engine data is still lost with the engine running (in flight) does not clear the marking: it stays until live fuel flow returns, and the burn from your entry until then is then offered as the correction. Answering the "Still on LEFT/RIGHT tank?" prompt never clears it and does not shorten the gap. The same happens if FlyTab was closed in flight and is opened again after shutdown, and when the returning data shows the engine stopped with a little residual fuel flow: that residual flow is not counted against the gap. If you start the engine again without entering fuel, the marking clears and the time from the last fuel-flow reading until engine data came back is offered as the comms-gap correction, at the fuel flow after the restart. Time after the data came back with the engine stopped is not counted. The figure is the longest the engine can have run, so it can be too high: re-enter your fuel rather than applying it. You can still switch tanks with the **L** / **R** badges while it is marked.

**USED** shows the gallons FlyTab has burned since you last told it how much fuel was on board: your last tic-mark measurement, fuel stop, or tank quantity entry (the fuel tanks widget's **SET**, or **CONFIRM** in the fuel recovery dialog). Any of those starts it again from `0.0`. It is counted on the tablet from the fuel flow, the same count that lowers REMAINING; the Pi no longer has a fuel tracker. It reads `0.0` right after any of those and counts up as you burn. If the tracked fuel was saved by an older version of FlyTab that did not keep this count, USED shows `—` (unknown, not zero) until your next tic measurement or fuel stop. With no fuel entered at all it shows `--.-`.

**LEFT (EDM SENDER) / RIGHT (EDM SENDER)** — the two small tank bars under the gauges are raw EDM float-sender readings, *not* the tracked figure. They are labelled that way because they come from a different and less reliable source and can disagree with REMAINING above. On this airframe the senders are only meaningful below 12 gallons per side; above that they read a flat value, so the bar is drawn empty and the number shows `—` rather than a figure you might mistake for a real level. This matches how the fuel tanks widget already treats its `s:` sender readouts.

The total-fuel bar shows fuel remaining against the aircraft's full capacity from the aircraft page (36 gallons, 2 × 18-gallon tanks). It previously used a hardcoded 34, so percentages now read slightly lower for the same gallons — about 3 points lower at half tanks. The bar turns amber at 8 gallons and red at 4, matching the DEST badge thresholds. Those two figures are configurable (`enginePage.fuelCautionGal` / `fuelWarningGal`); changing them previously had no effect on this bar, and now does.

The **TRACKED vs D-180** row compares the fuel FlyTab is tracking now (left + right tank) with the Dynon D-180's own fuel-remaining figure, the fuel computer in the EMS. It used to be **TIC vs D-180** and compared your departure tic-mark measurement instead, which drifted further from both live figures with every gallon burned. **Δ** is TRACKED minus D-180, graded like the TIC vs TRACKED block (EXCELLENT under 5 %, GOOD up to 10 %, CHECK above that). The D-180 figure is used only from live engine data: when the EMS goes quiet and the Pi repeats its last row, when the Pi disconnects, or when no new engine data has arrived for more than 5 seconds (the same moment the page greys out its numbers), the row is hidden. It is also hidden with no tracked fuel (a manual override is your own entry, not tracked fuel) or no D-180 figure. If the tracked figure is unconfirmed, it shows a trailing **?** and an amber **UNCONFIRMED** tag: it reads high, so a positive Δ is expected.

The **engine advisory banner** (below the status bar, on any tab) shows engine warnings for 15 seconds each. There are two kinds:
- **Rule-based warnings, in red.** These fire on:
  - oil pressure below 25 psi with the engine above 600 RPM
  - any CHT above 420°F (440°F in a climb)
  - fuel flow below 2 GPH above 2000 RPM
  - once airborne, a sudden MAP drop of more than 3" or an RPM drop of more than 200

  They run even when the ML badge reads **ML:OFF**.
- **ML anomaly warnings, in amber.** The ML badge turns red and flashes only when the pattern has been abnormal for **20 of the last 30 seconds** (more exactly: two-thirds of the scored seconds, sustained for at least 20 s — the same thing once 30 seconds have been scored; it also covers the engine monitor's slower 2-second backup feed and the first half-minute after scores start); a single odd second no longer sets it off. The engine status card on the route sheet follows the same rule. It then names the reading the model can least explain, e.g. **ML:OIL P** (oil pressure), **ML:CHT2**, **ML:FF** (fuel flow), and one amber banner says the same with its share of the score, e.g. *"Engine ML: unusual pattern, mostly Oil Pressure (40% of score)"*. A new banner appears only when an alert starts or the named reading changes. While the alert is on, further amber warnings name a value that has moved away from its last minute's average.

**Leave oil pressure out of the ML score** (MORE → Configuration → Engine ML): for an oil-pressure reading you know is wrong, e.g. a faulty sender. The ML alert then ignores oil pressure; the red oil-pressure warning (below 25 psi) still works, and the engine-failure glide alert still uses oil pressure (below 20 psi airborne) with the full ML score. Changing the setting restarts the learned ML thresholds from the trained values. The ML monitor marks it *(excluded)*, the alert banner ends *"Oil Pressure excluded."*, and the setting stays on until you switch it off, so switch it off once the reading is fixed or confirmed. While it is on, the flight recording's ML score is the score without oil pressure.

The self-adjusting ML thresholds never go below the trained values (they used to tighten over time until normal cruise set off the alert).

No engine warnings are raised while the ENG page shows **EDM NO DATA**. When the EDM goes quiet the Pi keeps resending its last reading, and judging that would just repeat an old warning.

**Sticky valve check** — The same sticky-valve verdict banner that appears over the map (see MAP → *Sticky valve check*) also appears at the top of this page, and DISMISS on either one hides both. The earlier startup caution ("Cylinder N EGT rise lagging others during startup … UNVALIDATED CHECK") has been removed; this check replaces it.

The **Engine ML** monitor (MORE → Engine ML) shows the real-time anomaly score, per-feature reconstruction errors, and the current flight phase (startup, warmup, taxi_out, runup, takeoff, climb, cruise, descent, approach, landing, taxi_in, or shutdown). The model was trained on N194JT flight data and knows what this engine normally does in each phase.

**FLIGHT DATA** now also shows **EST. TAS** — an estimate from ground speed and density altitude (roughly +2%/1000 ft DA), not a wind-corrected true airspeed. Treat it as approximate.

**CRUISE TARGETS** — recommended fuel flow, power setting, and mixture mode for the current density altitude (below 8,000 ft DA: 65% power LEAN; 8,000–12,000 ft: 60%; above 12,000 ft: 55%), aimed at best-economy LOP operation. A guideline, not a limit — cross-check against your own POH power charts.

**ATIS OVERRIDE** — enter a fresher altimeter setting and/or OAT than the Pi's own calculated values (e.g. right after copying ATIS/AWOS before an approach). SET applies one field at a time; CLEAR reverts that field to the calculated value. An active override is flagged below the inputs ("ATIS OVERRIDE ACTIVE — ...") because it also feeds DENS ALT and EST. TAS above, not just the OAT gauge — those three numbers reflect your entered value, not a live measurement, until cleared.

---

### CHK — Checklists

Three sections: **Normal**, **Abnormal**, and **Emergency**. Each section contains multiple checklist cards. Tap a card to expand it. Tap individual items to check them off. Checks are saved on the tablet and stay through app restarts and between flights, until you tap **Reset** on a card or **RESET ALL** in the sidebar.

**ExpressVPN and Tailscale (Before Start) — live check.** These two items show whether a VPN is connected on the tablet, checked every 2 seconds while the checklist is open:

- **A VPN IS ON ✗** (red) — a VPN is connected. A VPN breaks the Stratux link: own-ship, traffic and weather drop out repeatedly. Tap **OPEN** on the item to open that app (ExpressVPN or Tailscale) and disconnect it; when you come back to FlyTab the items update immediately.
- **OFF ✓** (green) — the app is installed and no VPN is connected.
- **DISABLED ✓** (green) — the app is disabled in Android settings and cannot start; there is no OPEN button.
- **NOT INSTALLED ✓** (green) — the app is not on this tablet.
- **UNKNOWN** — FlyTab could not check (not shown as OK).

Android tells FlyTab *that* a VPN is connected but not *which* app owns it, so both items turn red together whenever any VPN is on — open each app and check which one is connected. Tapping **OPEN** never checks or unchecks the item; tap the item itself to check it off.

**FlyTab Tank (Before Start) — set the tank FlyTab burns from.** Right after **Fuel Selector — FULLEST TANK** comes **FlyTab Tank — MATCHES SELECTOR**. FlyTab charges every gallon of fuel flow to the tank it thinks is selected; if that is not the tank on the fuel selector, the left and right figures drift apart from the real tanks for the whole flight. The item shows FlyTab's current tank live, **FlyTab: LEFT** or **FlyTab: RIGHT** (**FlyTab: NOT SET** before any fuel has been entered), and changes as soon as the tank changes. Tap **SET** to go to the map: the fuel tanks widget is shown, even if you had hidden it in the layer panel, and its **L** and **R** badges are outlined for 30 seconds. If the active badge already matches the selector, tap it to confirm (the widget says **LEFT already set**); otherwise tap the other tank (**Switched to RIGHT**). During those 30 seconds a badge tap only confirms or switches the tank: it never opens the PREFLIGHT FUEL quantity dialog, so it cannot overwrite your fuel quantities. If the tank state is unconfirmed (45 minutes or more without a fuel-flow sample) or no fuel has been entered, nothing changes and the widget tells you to apply a tic on the FUEL screen (**MORE → Fuel Entry**). Then come back to the checklist and tap the item to check it off. Tapping **SET** never checks or unchecks the item. The item is the last one in Before Start, so checks you had already made on that card stay on the right items.

**Run-up and magneto marks.** Four items carry buttons that put a mark into the flight recording, so the run-up and each magneto switch can be found in the data afterwards:

- **Normal → Runup → 50% Power:** **RUN-UP START**. Tap it when you set 50% power.
- **Normal → Runup → Magneto:** **BOTH**, **LEFT**, **RIGHT**. Tap the one you have just selected, each time you switch.
- **Normal → Runup → Engine Idle:** **RUN-UP END**.
- **Abnormal → Engine → In Flight Mag Check → Mags:** the same **BOTH / LEFT / RIGHT** buttons.

The mag you last marked in this recording is filled blue, so you can see where you left it. **BOTH** is shown selected until you tap another; that default is not written to the recording (only your taps are). Your last mark is still shown if FlyTab restarts and carries on with the same recording; when the recording ends, the row goes back to BOTH. A toast confirms each tap with the time in Zulu ("LEFT mag marked 20:57:14Z"). That time is the tablet's clock; the file's own `Zulu_Time` column comes from the engine monitor's clock, so the two can differ slightly. Tapping a mark button never checks the item off; tap the item's text for that.

The marks are saved in the flight's CSV file in a last column called `event` (`runup_start`, `runup_end`, `mag_L`, `mag_R`, `mag_BOTH`) on the first row of the next engine reading after your tap (the engine monitor sends a new reading every 2 seconds, and the recording writes each reading twice; the mark goes on the first copy so it is not lost when the duplicates are dropped). Several taps before that row share it, joined with `|`. A mark tapped just before the recording ends is written on one last row.

Marks only go into a recording that is running. If FlyTab is not recording you get "Not recording — mark not saved" and nothing is stored; if the recording is running but neither the engine monitor nor the GPS has sent data in the last 6 seconds you get "No engine or GPS data — mark not saved". Recording starts by itself once the engine has run above 500 RPM for 10 seconds, or you can start it by hand. A recording that was already running when FlyTab was updated from a version without marks (before v12.35) cannot take marks: the toast says "This recording started before marks existed — mark not saved"; the next recording can.

Swipe left/right or tap the section tabs to move between Normal, Abnormal, and Emergency.

---

### CLR — IFR Clearance Copy

Two modes: **DEP** (departure) and **APCH** (approach).

**DEP** — Presents CRAFT-format fields: Clearance limit, Route, Altitude, Frequency, Transponder, void time. Fields are pre-populated from the active flight plan where available. Large touch targets; a custom numpad handles digit entry.

**APCH** — Approach briefing fields: approach type, runway, transition altitude, minimums, frequency, missed approach notes. Fill this in while getting the ATIS and before starting the approach.

---

### CMPCT — Compact Mode

Hides the instrument strip and route table so the map fills the full screen. Useful in landscape orientation or any time you need maximum map visibility. The tab label changes to **MAP** while strips are hidden — tap MAP to restore them. The route table returns to exactly the height it was at before compact was activated.

---

### TMR — Timer

A floating countdown/count-up timer overlay that stays visible over any other tab. Use for holding, approach timing, or any en-route interval. Tap TMR again to dismiss it without losing the timer state.

---

### MORE — Secondary Functions

Opens a right-side drawer with infrequently used actions, organized in three sections.

**In-flight**

| Item | What it does |
|---|---|
| **Timer** | Floating countdown/count-up overlay — stays visible over any tab. Use for holding, approach timing, or any en-route interval. Tap again to dismiss without losing state. |
| **Approach Charts** | Georeferenced approach plates overlaid on the map |
| **Radar (CONUS)** | Full-screen CONUS NEXRAD view centered on ownship. Tap **Recenter on me** to return to ownship position after panning. A badge shows the data source and age (e.g. *FIS-B · CONUS · 4 min*). Use the play/scrub loop at the bottom to animate up to ~55 minutes of history and gauge storm movement. The main map shows the higher-resolution Regional product (with the CONUS mosaic drawn underneath where Regional coverage ends); this page shows the full CONUS mosaic for situational awareness at a wider scale. |
| **Power by MP/RPM** | Manifold pressure to set for 75–50 % power at 2200, 2400 and 2600 RPM, from the altimeter setting, altitude and OAT you type in. Works without fuel flow and without any live data — see *Power by MP / RPM* |
| **Engine ML** | Opens the real-time ML anomaly monitor |
| **Stratux Status** | Opens the Stratux web interface in a browser |

**Pre / Post flight**

| Item | What it does |
|---|---|
| **Fuel Entry** | Manually enter fuel quantity after a fuel stop |
| **Plan on flywhere.app** | Opens the web route planner in a browser for pre-flight planning |
| **Weather Briefing** | Full weather briefing panel (see below) |
| **Weight & Balance** | Enter station weights and fuel; shows total weight, CG, and envelope status with a CG diagram. Pilot, passenger and baggage weights are kept until you change them (the Vne / Va pill uses them for Va). Fuel pre-fills from tracked tank state — see *Fuel on the Weight & Balance page* |
| **Logbook** | View and edit flight log entries |
| **Documents** | Library of imported and bundled reference PDFs (POHs, checklists, chart legends) with full-text search |
| **Flight Upload** | Sync flight logs to the cloud |
| **Flight Data** | Chart the engine readings of a recorded flight (see *Flight Data*) |
| **User Manual** | This document |

**Admin**

| Item | What it does |
|---|---|
| **Data Status** | Shows local database age and tile cache status, with a per-item CURRENT/EXPIRING/UPDATE AVAILABLE badge and days-remaining count; a current, already-downloaded layer shows a SYNC button (RE-DOWNLOAD forces a fresh copy). **Sync All Outdated** only takes FAA data the home server has checked against the FAA (its daily currency audit) — and only while that check still describes the data: nothing is synced if the server's data list can't be read, while the server is building, after its check has expired with the cycle, or for data built after the check. A product that is refused is not synced and the step says why — your current data is kept. Its last step, **Check against home server**, compares every plate, index, NASR and CIFP file on the tablet with the server (size and checksum) and reports anything different, missing or left over (tap that item's RE-DOWNLOAD to fix it); it is skipped when a step above did not complete, and the sync then ends in red, not "Sync complete". A plate state that fails to download is not counted as current and is retried on the next SYNC. If a minimums (takeoff/alternate) page is missing on the tablet, the plate viewer says so instead of showing the regional document. Each product is judged on its own: a failed chart layer or A/FD check does not hold back current NASR, CIFP or plates, and plates still sync when only the A/FD pages failed — the plate step then says the A/FD pages are not current. Away from the home server the badges use the tablet's own expiry dates: **EXPIRED** after the 0901Z changeover, **PARTLY UPDATED** when a plate state's download failed (that state shows *previous cycle — not updated*), and the footer says which FAA data has expired instead of "All Data Current" — or that its expiry is unknown (never recorded, e.g. right after an update; tap the button on home WiFi to record it). NASR counts as synced only once FlyTab has loaded it: if loading the new data fails, the step says *NASR downloaded but not loaded into the app* — tap **Force reimport** or restart FlyTab. A NASR problem no longer stops the CIFP check, and **Force reimport** now reports a failed import instead of "App data reloaded" |
| **Configuration** | Aircraft, engine, and system settings. Aircraft includes **Instrument Approach Speed (KIAS)** (default 90): the speed the route planner times approach legs at — set 120 if you fly approaches faster — and **Instrument Approach Power, Level (%)** (default 50): the power planned when level on an approach leg (see *Loading an approach into your route*) |
| **Reset NASR Data** | Forces a full re-download of the airport/navaid database |

---

## Layer Panel

Tap the **LAYERS tab** (far left of the tab bar) to open the layer panel. Close it by tapping the backdrop or the ✕ button.

The panel has four accordion sections: **Base Chart**, **Map Overlays**, **Traffic**, and **Weather**.

### Base Chart

| Option | Use case |
|---|---|
| **Vector** | Low-clutter view; best for congested airspace and terminal areas |
| **Sectional** | Standard VFR sectional; requires downloaded tiles |
| **IFR Low** | IFR en route low altitude chart |
| **TAC** | Terminal Area Chart for Class B airports |

**Region Download** — Download tile packages for offline use. Eleven CONUS regions plus Alaska. Shows estimated storage size for each region. Tap a region, then **Download**. A progress bar shows tile fetch status. Downloads run in the background.

**Cache Route Area** — When a route is loaded, downloads tiles covering the route corridor ± buffer. More targeted than a full region download.

### Map Overlays

| Toggle | What it shows |
|---|---|
| **Airports** | Airport symbols with type coding (towered/untowered/heliport) |
| **Navaids** | VORs, NDBs, DMEs with identifier labels |
| **Fixes** | Named intersections and reporting points |
| **Airways** | Victor airways and Jet routes with labels |
| **Airspace** | Class B/C/D/E boundaries; Class B/C/D altitude labels from **Z9** in (none at Z8 and out); tap inside a Class B/C/D area for its name and altitudes |
| **Restricted/MOA** | Special use airspace (R/P/W/A/MOA) — when a NOTAM activates an area it is drawn filled in its own colour with a solid outline, and its label gets a yellow ACT badge (see Airspace above). Ceiling/floor labels show from **Z9** in (the zoom badge); at Z8 and further out only the shaded areas are drawn, to keep the map readable — tap an area for its name, altitudes and NOTAM status (the airspace popup, which also lists any Class B/C/D or TRSA at the spot) |
| **TRSA** | Terminal Radar Service Area — grey dashed outline, approximate circular boundary. Frequency label from **Z9** in (none at Z8 and out). Tap inside it for the airspace popup: name, frequencies by sector and altitude range. |
| **Airspace Alerts** | Master switch for the approach frequency alert popup (see "Airspace Frequency Alert" below). Six sub-toggles beneath it — Class B, Class C, Class D, Class E surface, Restricted/MOA, TRSA — arm or disarm alerting for each airspace type individually. |
| **IFR Area Charts** | High-altitude obstacle/terrain charts |
| **Runway Extensions** | Dashed extended centerlines for route airports |
| **TFRs** | Temporary Flight Restrictions — the FAA's own TFR areas (tfr.faa.gov): solid red while active, dashed red when they start later; tap one for the NOTAM number, altitudes and times |
| **Fuel Gauges** | On-map fuel quantity bars for each tank |
| **Flight Track** | Dashed grey polyline showing the GPS track flown this session. Toggling off hides the track on the map; recording continues in the background and the track reappears when re-enabled. |

**Airport filter** — Below the Airports toggle: minimum runway length (Any / 1500 / 2000 / 3000 / 4000 ft). Changes apply immediately.

### Traffic

| Toggle | What it shows |
|---|---|
| **Traffic Altitude Labels** | Show ±ALT delta on each traffic target |
| **All Altitudes** | Bypass the ±3000 ft altitude filter for traffic display |

### Weather

All weather data comes from FIS-B via Stratux when airborne, or from the internet via the flywhere.app proxy on the ground.

| Toggle | What it shows |
|---|---|
| **NEXRAD / FIS-B** | Radar mosaic with intensity colors (green→yellow→red→purple) |
| **CB Building** | Dashed polygons around growing convective cells (see below) |
| **CB / TCU Reports** | Map markers from METAR CB and TCU sky reports |
| **Flight Category** | Colored dot at each airport: green=VFR, blue=MVFR, red=IFR, purple=LIFR |
| **Category Areas** | Voronoi fill showing IFR/MVFR regions between METAR stations |
| **Ceiling / Sky** | Lowest sky layer at each METAR airport (e.g. BKN030) |
| **Visibility** | Visibility in SM at each METAR airport |
| **Surface Wind** | Wind direction and speed at each METAR airport |
| **Temp / Dew** | Temperature / dewpoint in °F at each airport |
| **Winds Aloft** | Upper-level wind barbs from FIS-B winds aloft product |
| **PIREPs (FIS-B)** | Pilot reports as diamond icons — orange=turbulence, blue=icing |
| **SIGMETs** | Significant weather advisories (purple outlines) |
| **AIRMET Tango** | Turbulence AIRMETs (yellow) — advisories with a base at or above FL200 are not displayed |
| **AIRMET Zulu** | Icing AIRMETs (cyan) |
| **AIRMET Sierra** | IFR/mountain obscuration AIRMETs (grey) |
| **Lightning** | Real-time lightning strike locations |

### Layer Defaults

At the bottom of the layer panel are two buttons:

- **Save as Defaults** — Saves the current state of every toggle, base chart, and airport filter as the startup default. The next time the app opens, all layers will start in exactly this configuration. A brief "Defaults saved" confirmation appears.
- **Reset to Defaults** — Immediately applies your saved default state to the map. All layers, the base chart, and airport filters snap back to the saved configuration. The button is greyed out until you have saved defaults at least once.

Defaults are stored on-device and persist across app restarts. To change the defaults, configure the layers however you want and tap **Save as Defaults** again.

> **Note:** SIGMETs, TFRs, and all AIRMET types (Tango, Zulu, Sierra) always start ON regardless of saved defaults. These overlays are safety-critical and cannot be permanently disabled through the defaults system — if you turn them off, they will be back on at the next app launch or when you tap **Reset to Defaults**.

---

## Airspace Frequency Alert

FlyTab watches your projected ground track and altitude and pops up a banner shortly before you enter Class B, C, D, or E surface airspace, a Restricted/MOA special use area, or a Terminal Radar Service Area (TRSA) — a heads-up to get the controlling frequency dialed in before you cross the boundary, without needing to look it up or remember it from the chart.

**On by default** — Airspace Alerts are already enabled out of the box; you don't need to turn anything on to use it. To check its state or turn it off, open the **LAYERS tab**, expand **Map Overlays**, and find the **Airspace Alerts** master switch. Beneath it are six sub-toggles — **Class B**, **Class C**, **Class D**, **Class E surface**, **Restricted/MOA**, **TRSA** — so you can alert on some airspace types and not others. **Class E surface and Restricted/MOA ship off by default** — the other four (Class B, Class C, Class D, TRSA) ship on. Turn Class E surface and/or Restricted/MOA on in the same panel if you want alerts for those too. Both the master switch and the per-type toggles take effect immediately, including mid-flight.

#### What triggers it

The popup fires once as you approach a boundary — based on your current ground track and speed projected a couple of minutes ahead, not just your current position — so it typically appears before you actually cross in. It does not re-fire while you remain in the same approach, and re-arms once you're clear of the area (either by landing/exiting, or climbing/descending back out of the airspace's altitude band) so a later approach into the same airspace alerts again.

#### What it shows

| Field | Meaning |
|-------|---------|
| Title | `Entering Class B/C/D — <name>` for controlled airspace, `Entering TRSA — <name>` for a TRSA, or `Approaching <name>` for Class E surface areas and Restricted/MOA |
| Frequency | The controlling facility name and frequency, when known |
| Advisory text | Shown instead of (or alongside) a frequency when one isn't available — see below |

For Restricted/MOA areas, the advisory line shows the published active times when known, or a reminder to verify NOTAMs when the schedule isn't in the data. Multiple simultaneous alerts are queued and shown one at a time — dismiss one to see the next.

#### TRSA (Terminal Radar Service Area)

Participation in a TRSA is technically voluntary, but FlyTab treats crossing into one as a call worth making — the alert phrasing ("Entering TRSA") matches Class B/C/D rather than the softer "Approaching" wording used for Class E surface and Restricted/MOA.

Some TRSAs — Wilmington (KILM) among them — publish more than one approach frequency for different arrival sectors, with no published way to tell which one applies to your direction of arrival from the data alone. When that's the case, FlyTab shows **all** of the published frequencies together with a "(sector — verify)" note, rather than guessing at one — confirm the correct one with the controlling facility.

**TRSA boundaries shown on the alert are approximate circles, not the true legal shape.** The FAA does not publish exact TRSA boundary geometry the way it does for Class B/C/D, so FlyTab draws a circle around the primary airport based on the published service radius. Treat the alert as a heads-up to get the frequency ready, not as a precise boundary-crossing indicator — verify against your sectional chart. As of the current data cycle, TRSA coverage is limited to roughly 20 airports nationwide with published NASR remarks that support it; this is not comprehensive nationwide coverage.

#### Frequency data requires an updated NASR bundle

The controlling frequency for each Class B/C/D area comes from the NASR bundle built by the ground data pipeline — the same bundle used for airport and airspace data elsewhere in FlyTab. If your bundle predates this feature, or an area's tower data isn't in the current cycle, the popup still fires but shows **"No frequency data — update NASR bundle"** instead of a frequency. Class E surface areas without a nearby tower correctly show **"No published frequency for this area"** — that's expected, not a data problem, since Class E surface areas aren't required to have one. Rebuild and re-import the NASR bundle (see **Troubleshooting → "FAA data badge is red"**) to get real frequencies for Class B/C/D.

**EXPERIMENTAL — verify frequencies against your chart or ATC before relying on them.** This is a convenience aid, not a substitute for chart review or a standard weather/airspace briefing.

---

## Weather Features in Detail

### NEXRAD Radar

Intensity levels follow NWS N0Q color coding:

| Color | dBZ | Meaning |
|---|---|---|
| Light green | 20–30 | Light precipitation |
| Dark green | 30–35 | Light-moderate |
| Yellow | 35–40 | Moderate — IFR concern |
| Orange | 40–50 | Heavy — avoid |
| Red | 50–55 | Very heavy — definitely avoid |
| Purple/white | 65+ | Extreme — thunderstorm core |

**Radar loop** — Once radar is enabled, swipe the bottom slider left to step backward through ~55 minutes of history. Watch the progression to see which direction storms are moving. With FIS-B, the first loop frame is saved once the CONUS mosaic has arrived (it is sent about every 14 minutes, so this can take up to ~15 minutes after FIS-B reception starts), and the loop animates from the second frame, about 10 minutes later. Before the first frame the loop panel shows the live radar, which keeps updating; with one frame it shows that frame. Each frame is saved about 30 seconds after an update begins (longer while a CONUS update is still arriving, up to 2 minutes), so it holds the whole update, not part of it.

**Radar source toggle** — The badge in the lower-left corner of the map shows the active radar source and a `⇄` symbol. Tap it to switch your *preferred* source between FIS-B (regional blocks from Stratux) and Internet (IEM tile mosaic). The preference is remembered across sessions.

**Automatic source failover** — FlyTab watches both sources and automatically shows whichever one actually has data. On the ground (no FIS-B towers in range) a FIS-B preference falls back to Internet; in the air (no internet on Stratux WiFi) an Internet preference falls back to FIS-B. When a fallback is active the badge shows the failed source with a ✕, e.g. `Internet ✕ → FIS-B · Regional · 2 min`. When your preferred source becomes available again, FlyTab switches back automatically. You never need to toggle the source manually for a normal ground → air → ground flight.

**CONUS underlay** — The map draws the coarse FIS-B CONUS mosaic only where there is no current Regional data, so precipitation beyond Regional coverage (~150 nm from received towers) no longer cuts off at a hard edge. Where current Regional data is held, it alone is shown, even where it reports no echo. Regional data is no longer current when the CONUS data for that area is more than 5 minutes newer (typically a tower you can no longer hear); CONUS is shown there instead. At the widest zoom levels Regional blocks are too small to draw and CONUS is shown everywhere. Distant returns look blockier — that is the CONUS product resolution, not a rendering fault. CONUS blocks are kept for 30 minutes (Regional for 15), because the CONUS mosaic is re-sent only about every 14 minutes and an update is sometimes received only in part, so a CONUS area can be up to 30 minutes old; the age badge shows the newest data received, not the age of every area.

**CONUS lowest level not drawn** — The CONUS mosaic's lowest level means "below 20 dBZ" and is almost always no echo, so FlyTab does not draw it, on the map or on the CONUS radar page. The light-green slabs it used to paint over clear air are gone. Light echo (5–19 dBZ) is still shown wherever Regional data covers it.

### CB Building Polygons

Enable **CB Building** in the layer panel. FlyTab analyzes NEXRAD data across time to identify storm cells that are actively growing.

**How it works:** The app compares two radar snapshots separated by 10 minutes (internet mode) or 2.5 minutes (FIS-B mode). Cells that grew ≥25% in area or intensity are flagged as building. The polygon expands outward from the moderate-echo core to include surrounding light-echo areas — the early green dots that grow into storms.

**CB↑ (orange dashed polygon)** — Cell is growing at ≥25% rate. Expect continuing development.

**CB↑↑ (red-orange dashed polygon)** — Rapid growth ≥50%, or new heavy-echo cores appearing. Cell may be approaching thunderstorm intensity.

**Storm motion arrow** — When FIS-B winds aloft data is available, a line projects from the polygon center toward where the cell will be in approximately 15 minutes. This accounts for storm motion at ~75% of FL180 wind speed, which approximates mid-tropospheric steering flow. The wind must come from a reporting station within **Winds Aloft Max Station Distance** of the cell and have been received within **Winds Aloft Max Age** (MORE → Configuration → Engine-Out Glide; defaults 100 nm and 360 min); otherwise no arrow is drawn. Light winds (5 kt or less) draw no arrow.

Areas *without* a CB polygon are stable or weakening cells — the absence of a polygon is a finding, not a data gap.

The feature works on the ground using internet NEXRAD tiles. It requires the radar overlay to be enabled.

### CB / TCU Reports

Enable **CB / TCU Reports** to see markers where METAR observers have reported cumulonimbus or towering cumulus in the sky groups or remarks.

**How positions are plotted:**
- `CB NE` remark → marker placed 20 nm northeast of the reporting airport
- `TCU DSNT SW` remark → marker placed 50 nm southwest (DSNT = distant)
- `CB ALQDS` remark → marker at the airport (all quadrants)
- `FEW030CB` sky group (no direction) → marker at the airport (overhead)

**CB markers** appear in red-orange. **TCU markers** appear in amber. These markers have no storm motion arrow; the CB Building polygons do (see above).

These markers are sourced from FIS-B METARs when airborne. They complement the radar overlay — METAR observers may report CB/TCU in VMC conditions before radar returns are strong enough to trigger CB Building detection.

### Convective Intelligence (Experimental)

**Convective Intelligence** is an experimental decision-support overlay that scores NEXRAD returns for convective potential and displays probabilistic hazard boundaries. Enable it from the Layer Panel.

**EXPERIMENTAL — NOT FOR NAVIGATION.** This tool does not replace ATC advisories, certified weather avoidance equipment, or pilot judgment. Always obtain a standard weather briefing.

#### What it shows

| Badge | Meaning |
|-------|---------|
| (no badge) | Stratiform precipitation — standard radar display |
| `?CONV` | Possible convective — monitor closely |
| `CONV` | Likely convective — deviation recommended |
| `⚠CONV` | Confirmed convective — deviate now |

Convective returns are surrounded by **probabilistic hazard rings** (4 concentric rings, 80%/60%/40%/20% probability contours) instead of hard polygon boundaries. The outermost ring is the recommended avoidance boundary.

#### Data age indicator

The radar loop controls show a color-coded data age badge:
- **Green** — data < 5 minutes old
- **Yellow** — 5–10 minutes (monitor closely)
- **Red** — > 10 minutes (may not reflect current conditions)

#### Beam height warning

When a radar return is far from the nearest NEXRAD site, a ⚡ annotation shows the estimated radar beam height. Hazards may extend well below this altitude.

#### Preflight HRRR data

For best convective scoring, fetch preflight HRRR instability data from the Wx Briefing tab before departure while on WiFi. The data is stored on-device and used during flight with no internet required. Data older than 3 hours shows a staleness warning; data older than 6 hours disables the instability overlay.

#### OAT alerts

When the engine monitor is connected, rapid OAT changes trigger additional alerts:
- **OAT DROP** — rapid cooling indicates storm outflow boundary; evaluate immediately
- **Wind shear signature** — high OAT variance with high preflight instability
- **Approaching heating maximum** — sustained OAT rise in unstable airmass

### Weather Briefing

**MORE → Weather Briefing** opens a full briefing panel that pulls weather along the active route.

The briefing has several sections:

**Summary bar** — Route label and worst flight category badge along the route (color-coded).

**MOS forecast** — Machine-learning model output aviation forecast for each route airport. Shows ceiling, visibility, wind, and category prediction by hour. More granular than TAFs. In an airport's MOS panel (the **MOS** pill on its card) the column header (Time · Cat · Wind · …) stays at the top while you scroll through the periods.

**METARs & TAFs** — Current observation and terminal forecast for each route airport. Formatted for quick reading with age indicator.

**G-AIRMETs** — Active G-AIRMET advisories intersecting the route corridor. Organized by type (turbulence, icing, IFR, FZLVL). Note: FZLVL items are freezing level lines, not area advisories.

**Forecast Discussions** — NWS Area Forecast Discussions for regions along the route. Useful for understanding the meteorologist's reasoning behind the forecasts.

**NOTAMs** — Active NOTAMs for route airports and TFRs along the route. Shows type (RWY, APCH, SUA, TFR, etc.) with severity-sorted display. Tap any NOTAM for the full text. Airports with a digit in their identifier (e.g. KC91, KT73) are included from v13.84; before that their NOTAMs were not downloaded, with no message. FlyTab keeps the last NOTAMs it downloaded for each airport and ARTCC (up to a week). With no internet — in flight, or after FlyTab restarts — the briefing and the map's NOTAM TFRs come back from them as soon as the route is loaded; expired NOTAMs drop off. A dark-amber line says when what you see is not from this refresh: "Refreshing — showing NOTAMs downloaded earlier: KTMB 19 1852Z" (while it downloads), "Not refreshed — …" (the NOTAM server could not get that airport this time), "Refresh failed — …" (no connection), or "KTMB: NOTAMs NOT AVAILABLE — never downloaded"; the same for en-route NOTAMs. Tap ↻ to try again. Download the briefing on the ground, on WiFi, before departure: an airport you have never downloaded has no NOTAMs in flight. Loading a different route shows its saved NOTAMs at once and downloads new ones when WX Briefing is open (or the next time you open it). (This needs the NOTAM server in Configuration to be the FitPC proxy; the default server does not say which airports it could not get.)

---

## Route Planning

FlyTab uses two planning modes: **building a route on the tablet** and **loading a route planned on flywhere.app**.

### Building a Route on the Tablet

Tap the map at any airport or navaid to open its popup, then tap **Add to Route**. The waypoint appears in the route strip at the bottom. Continue tapping to add waypoints. The route line draws in real time.

The route strip at the bottom is a draggable sheet. Drag the handle upward to expand it; drag down or tap **✕** to close it. The map resizes automatically as you drag so tap targets are never covered.

To edit the route, expand the strip and tap **EDIT**. From there you can:
- Tap any waypoint pill to view details
- Long-press a waypoint pill to delete or move it
- Tap the **+** button to add a waypoint by identifier
- Reorder waypoints by dragging

**Changing DEP or DEST** in the Route Planner: type the new identifier and tap **Apply**. One tap is enough, even if the keyboard is still up: what you typed is used. Changing DEP or DEST replaces only the end of the route; waypoints in between stay as they were. To fly the same route home, use **REV** instead.

**Fuel stops in the numbers (both planners):** a fuel stop is planned as **full tanks** and **30 minutes on the ground**. Fuel remaining on the next flight starts from full again, and times after the stop include the 30 minutes.

### Route Planner (preview)

**MORE → Route Planner (preview)** opens a redesigned planner for trying out. To make it **the** planner, open **MORE → Configuration** → **Route Planner** → **New planner** → **SAVE CONFIGURATION**: EDIT on the route strip, a new route, Direct-To from an airport, Load procedure from a chart, plan sync's Replan and the route table's REV then all use it (REV then lays airways out along their fixes and uses START FUEL). **Current planner** (the default) switches back, and everything then works as before. It works on the same route, and its settings are shared with the current planner. With T-routes set, its Plan route offers the same T-route wizard as the current planner.

- **One route field.** The route is a row of bubbles. Tap the field and type identifiers in clearance order (e.g. `MITVE T437 CAYCE`); a space or Done ends each one. Typing goes in just before the destination. To type a new destination, tap the empty space after the destination bubble first. The first identifier on an empty route is the departure, the next the destination.
- **Search** (the box above the route): type an airport's name, city or identifier ("Camden", "Aiken", "CDN"). Results show the identifier, name, city and distance, nearest to you first (to the map centre when there's no GPS position). Tap one to add it to the route where the cursor is.
- **Route from your clearance.** Copy the clearance into the **CLR** pad as usual (C = clearance limit, R = route), then tap **TO PLANNER** next to the route, or in the planner, tap **⋯ → Use clearance (CLR)**. The planner gets the route in clearance order, with the clearance limit as the destination. Words like DIRECT or RADAR VECTORS are skipped, and "AS FILED" keeps your route and changes only the destination. The route check then shows anything that doesn't fit (e.g. a fix not on the airway). Nothing changes on the map until you tap Apply.
- **Tapping a bubble centres the map on it** (an airway bubble fits its whole segment). Following your aircraft pauses so the map stays there: the auto-pan button shows ✋ with an amber outline. Tap it once, or close the planner, to follow again.
- **↶ Undo** (next to REV and Clear) takes the route field back one change at a time: an identifier typed, a bubble removed or replaced, a fuel stop added, Clear. Loading the clearance and Plan route each count as one change. Text you've typed that isn't a bubble yet is undone first. Undo changes the bubbles only: if you'd already tapped Apply, tap Apply again after undoing. The undo history starts fresh each time the planner opens. Because Clear can be undone, it no longer asks first.
- **Clear** keeps only the departure. Then type the route; the last airport you type is the destination (e.g. Clear, then `K9A9` = KLKR to Shiflet).
- **Skipping a fuel stop** (Skip in the ⛽ Fuel Stop Required panel) is remembered: the route check shows *… without a fuel stop (limit 2h) — fuel stop skipped* in amber instead of red, and Apply no longer asks about it. Any change to the route, the Fuel stop limit, Power or Altitude brings back the red warning. *Add fuel stop* is still offered on the amber line. Only the **Skip** button counts; tapping the dim background just closes the panel. When you type your own fuel stop in the panel, it must be an airport.
- **Replacing a fix:** tap its bubble → **Replace…**. The bubble is struck through, the cursor goes in front of it, and the field says *replace BRADO*. Type the new identifier; it takes the old one's place. Type more identifiers to add them after it. Finish with **Done** or **✓ Done**; finishing without typing anything leaves the route as it was. A replaced departure or destination stays the departure or destination, and a fuel stop replaced by another airport stays a fuel stop. Altitudes set on the old fix are not carried over.
- **Typing or pasting a whole route** into an empty field (e.g. `KLKR CAE GREAT T437 CAYCE KAIK`): the first point is the departure and the last the destination, in the order typed. A point that repeats the bubble beside it (pasting a route over the same departure and destination) is skipped. `DCT` is the same as `DIRECT`.
- **Inserting in the middle:** tap a bubble → **Insert before…** or **Insert after…**. The cursor moves there and the field says *insert after CAE*. Type one or more identifiers (space between them). When you're finished, press **Done** on the keyboard or tap **✓ Done** next to the cursor. Typing then goes back to its usual place before the destination, and the keyboard closes. Tapping a toolbar button such as Apply also finishes.
- **Tap a bubble** for its actions: Insert before/after, Fuel stop here (airports), Fuel stop near here…, Altitude, Start route here, End route here, Remove. The **destination** bubble also has **Approaches & arrivals…**: its instrument approaches (e.g. *RNAV (GPS) 07 (R07)*, *ILS 07 (I07)*) and arrivals from the CIFP data. Altitude takes feet or hundreds of feet as the bubbles show it (*55* = 5,500 ft), between 500 and 18,000 ft. Start/End route here are not offered on missed-approach fixes. Pick one, then a transition (or *Vectors*), and the procedure is added to the route. Picking another approach later **replaces** the first one (and its missed approach); an arrival (STAR) stays when you add an approach, and another arrival replaces the arrival. Typing a new destination after the old one (a diversion), or removing the destination, takes the old approach and missed approach out too. The keyboard closes, and anything you type next goes in front of the procedure (en route), not inside it; use Insert before/after on a procedure bubble to change the procedure itself.
- **Fuel stop near here…** on any bubble lists airports with avgas within 30 nm of that point, nearest first. The stop goes where you'd fly it, and the whole route is worked out again.
- **Every flight of a trip with fuel stops:** under the totals, one row per flight shows the flight, its time, landing time and fuel left at landing. Fuel left turns red below your reserve. The plan assumes **full tanks** at each stop and **30 minutes on the ground**, which is included in later landing times and the ETA. The totals show air time plus ground time (e.g. *3h26m +0h30m gnd*).
- **Route check.** Problems show under the field and as red or amber bubbles:
  - an identifier not found;
  - a fix that isn't on the airway it joins or leaves. For example, "MITVE is not on T437" offers *Join T437 at GREAT · 5.7 nm* and the other nearest T437 fixes, or *Go direct*;
  - more time without a fuel stop than the FUEL STOP limit (with winds), naming that flight (*KLKR → KTMB: 4h27m without a fuel stop (limit 2h)*), which offers *Add fuel stop*;
  - landing below the reserve;
  - amber: a route much longer than direct, or an airway type the ROUTING setting doesn't cover.

  Tap the problem line to see every problem and its one-tap fixes. **Apply** asks before applying a route with a red problem (*Fix it* / *Apply anyway*).
  The checks also flag: a landing **at a fuel stop** below your reserve (*Lands at KCDN with 10.7 gal (reserve 15)*); two airways typed back to back without the fix where they meet (*V37 and T437 need the fix where they meet*, with that fix offered); an airway gap anywhere along an airway, not only at its ends; and a route whose fuel and time could not be worked out (*Route engine still loading — fuel and time not checked*). If the route changed after a check, a fix from it checks the route again instead of changing it. **WIND** shows — when no winds are loaded (it said *0 tail*). When the forecast period in use ends and no newer one can be loaded (in the air), the old forecast is kept, with an amber note *Winds from a forecast that has ended*. **DEPART** shows a saved departure time as a clock time; one already past becomes Now. **Save** saves the route as the bubbles show it. An avoid list set in the current planner shows as *Plan route avoids …* with **Stop avoiding**. START FUEL takes 20.5 or 20,5.
- **Fuel stops, one at a time.** *Add fuel stop* (or Plan route) offers airports with **avgas (100LL)** near 90% of the FUEL STOP limit, which leaves time to turn off and descend. Jet-A-only and MOGAS-only fields aren't offered. After you pick one, the route is worked out again with that stop in, and the next stop is offered only if still needed.
  - The stop is put where you'd fly it: land, refuel, and rejoin the airway at the fix nearest the airport.
  - If the airport is well off the airway, the route goes direct from the airway's entry to the stop and on to its exit instead.
  - "Self-serve only" is no longer applied: the FAA data has no self-serve information, so it used to rule out every airport.
- **Settings are always on screen:** Altitude, Power, Routing, Depart, Start fuel, Reserve, Fuel stop. Tap one to change it.
- **DEPART** is Now, +30 min to +3 h, or **Day & time…**: pick **Today** or **Tomorrow**, then the hour (05:00–21:00 local); the box then shows e.g. *Tmrw 09:00*. Winds come from a model forecast for that hour, and **WIND** says which (*WIND RRFS 08/15Z · 15 head*: NOAA's RRFS model, for 15Z on the 8th; *GFS* when the departure is past RRFS's range of about 3½ days; *FIS-B* when they come from Stratux). NOAA stopped the old FD/FB winds-aloft forecasts on Nov 3, 2026, so the planner now downloads model winds (from Open-Meteo) at the old FD reporting stations, for 3,000–14,000 ft every 1,000 ft (none within 1,500 ft of the ground). They are downloaded when you plan on the ground — internet needed — for the departure time and the 12 hours after it, and kept on the tablet, so in the air (no internet) the planner moves on to the next hour's winds by itself; one download is reused for an hour. Without a download for that time the planner says *No winds available — figures use calm air*. Stratux winds are only used for a departure within 3 hours, and a fresh download is preferred over them.
- **START FUEL** is the fuel on board at departure, in gallons: tap it and type the amount (empty = full tanks). The first flight's fuel left, the reserve check (*Lands at KCRG with 5.4 gal (reserve 10)*) and the flight rows use it; a fuel stop still fills the tanks. It is for planning only: in flight, fuel remaining on the route table still comes from your tic-mark measurement and the fuel flow. More than the tanks hold is refused.
- **Airways are flown along the airway.** After Apply, `GREAT T437 CAYCE` becomes GREAT, BLOTS, BEFTY, CAYCE in the route table and on the map.
- REV, Clear, Plan route, Routes (your saved plans), Save and Apply work as in the current planner.
- **After Apply** the planner says *Route applied: KLKR → KTMB (34 waypoints)* and the map zooms out to show the whole route, so you can see the new magenta line wherever the change was. Own-ship follow is held (✋ on the auto-pan button) until you tap that button or close the planner.

### Reversing a Route (REV)

**REV** turns the route around: the destination becomes the departure, the waypoints and airways run in reverse order, and the route is applied straight away. It is on the route strip handle, next to **EDIT** (one tap, the planner doesn't open), and in the Route Planner's toolbar. A message confirms it, e.g. *Route reversed: KCDN → KLKR. Check altitudes.*, with an **UNDO** button for about 15 seconds.

- **UNDO** puts back exactly the route you had, including an approach REV removed.
- Performance, winds and fuel are worked out again for the way back.
- An approach you loaded for the old destination (its fixes and missed approach) is removed, since it doesn't apply to the new departure. An approach loaded before this version can't be told apart from ordinary waypoints, so its fixes stay — remove them in the planner.
- Fuel stops and altitudes you set on a waypoint stay on that waypoint, and cruise altitude is unchanged. Check both for the new direction (VFR and IFR altitudes depend on direction).
- If a route change is still being applied, REV asks you to tap it again in a moment. If REV can't build the reversed route, the message says why (for example, a waypoint not found).

### Loading a Route from flywhere.app

1. Open **MORE → Plan on flywhere.app** on a device with internet access.
2. Build and save the route in the web planner.
3. Return to FlyTab, open the Route Planner (tap ✎ in the route strip handle), then tap **Plans**.
4. Select the saved plan from the list.

The route imports with all waypoints, planned altitude, and cruise speed. The nav strip activates immediately.

### Direct-To

Tap any airport on the map, then tap the **→** corner button. FlyTab sets a direct course to that airport, overriding the current leg but preserving the rest of the route.

### Route Profile

Expand the route strip and tap the mountain icon (⛰) in the handle to open the profile view — a side-on chart of your route showing terrain, Class B/C/D airspace bands, waypoints, and fuel stops along the distance axis. Tap the panel's chevron to expand or collapse it, or tap **✕** to close. Touch and drag anywhere on the chart to scrub along the route and see airspace detail for that point.

#### Clouds on the profile

When a cloud forecast has been cached, the profile shades cloud along your route at the altitudes it occupies. Shading density follows how much cloud the model expects: faint for scattered, solid for overcast. Anywhere cover reaches broken or worse, a dark outlined box is drawn and labelled **BKN\*** or **OVC\***. A continuous deck is drawn as one box spanning the whole stretch, not as a row of small boxes.

The asterisk is deliberate — the header note reads "\* model-derived". These are model cloud fractions over roughly 3 km grid squares (RRFS; the GFS fallback is much coarser, about 13–25 km), not an observer's octas, and they are not a METAR.

The bands are deliberately blocky. The forecast samples about every 750 ft low down but only every 3,000–4,000 ft above roughly 6,700 ft, and the boxes show the real span the model resolves rather than a smoothed guess. A layer that sits entirely inside one of those upper gaps will not appear at all.

A solid red line marks the 0°C freezing level, which moves along the route.

**Cloud data is fetched on the ground and does not update in flight.** It refreshes automatically whenever you load or edit a route while connected at home or on the internet — the same route again too, once its forecast is over an hour old (it does not refresh on a timer). The forecast is NOAA's RRFS model (3 km), or GFS where RRFS has no data (outside the US, or if RRFS is unavailable); the WX chip in the profile header names it and shows how old the forecast is (e.g. *WX RRFS 12m ago*) — grey when recent, amber past three hours, red past six. Old data is still drawn; the chip tells you how much to trust it. If the chip reads "no data for ETA" — shown in amber — the cached forecast does not reach far enough forward in time to cover your arrival and nothing is drawn.

If the route has no computed timing yet, the chip adds "valid now" and the whole chart is drawn for the current hour rather than for your ETA at each point. It is all or nothing: you never get a chart that mixes the two.

Touch and drag on the chart to scrub, and the detail panel adds a CLOUDS section for that point: coverage %, base–top altitude for the layer nearest your flight altitude, and the freezing level. With several layers stacked, only the one closest to your altitude is shown — the panel has no room to scroll — with a "+N more layers" note for the rest.

---

## Approach Charts

**MORE → Approach Charts** opens the plate viewer. Plates are fetched from the home server (requires home Wi-Fi on first use).

Navigate to an airport using the search field, then select the approach. The plate displays as a PDF. Toggle **Geo Ref** to overlay the plate on the moving map so your own-ship tracks across the plan view.

**Chart currency.** A line under the viewer's title, and under each airport in the plate list, shows the charts' cycle and expiry (*Cycle 2610 · expires 29 OCT 2026*). It turns solid red with **EXPIRED** after the 0901Z changeover, and with **charts not updated — previous cycle's** for an airport in a state whose last plate download failed. The A/FD tab of the airport popup shows the same line for its Chart Supplement page, red when the page is not current — including for an airport whose state the last sync did not update, e.g. *A/FD page not current — FL is no longer on the home server* (its old page stays on the tablet) or *GA plates are the previous cycle's (last download failed)*. It works offline, from the tablet's last sync. The pre-flight check's **FAA Data** row covers NASR, CIFP (procedures), approach plates and A/FD.

During the approach, tap **APT** tab instead for quick access to all plates for the route airports.

### Loading an approach into your route

From a plate, tap **LOAD** and pick the IAF/transition. LOAD loads the procedure on the plate you are looking at: type, runway and Y/Z letter must all match. If no procedure in the CIFP data matches the plate, FlyTab lists all of the airport's procedures for you to choose from, rather than guessing. (Before v13.80, LOAD on an RNAV plate could load the ILS to the same runway.) **Compare the fixes with the plate after loading.**

On an RNAV (GPS) plate the list can also show **Direct to** the fix where the transitions join the final course, e.g. *Direct to GIDPE — only when cleared by ATC* on the KBEH RNAV 28. It loads the approach from that fix, without an IAF. Use it only when ATC has cleared you direct to that fix.

The route planner opens with the approach spliced around your destination: the transition, IAF, intermediate and final fixes and the runway go **before** the destination airport, and the missed-approach fixes go **after** it, so they are next in line if you go missed. For example, KLKR → KLKR with the RNAV RWY 24 via CTF becomes `KLKR → CTF → LIGLE → SAPSE → WITUR → RW24 → KLKR → CORON`. Loading another approach replaces the one already loaded and keeps the arrival (STAR); an arrival always goes before the approach, whichever you load first. This works for a round trip that departs and returns to the same airport — the approach is attached to the arrival, never the departure. The runway fix (`RW24`) sits at the runway's landing threshold — the displaced threshold where the runway has one — so the leg onto the runway and the final-approach distance match the plate. With NASR data from before bundle version 11 (until the tablet has synced this cycle's NASR data), or for a runway the FAA has no position for, the fix falls back to the airport's reference point (the diagnostic log says so); to sync, open **MORE → Data Status** and tap **Sync All Outdated** while on home Wi-Fi.

**Altitudes along the approach are planned like the plate.** Each leg starts at the altitude the leg before it ended at. Where a fix's altitude is below where you are (a step-down), the route table shows a **DES** row at the start of the leg, at the planned descent rate (700 fpm), then level (**CRZ**) at the fix's altitude for the rest of the leg — SAPSE→WITUR on the KLKR RNAV 24 is `DES 2,500→2,100`, then `CRZ 2,100`. If the descent does not fit in the leg, the whole leg is DES. The final approach — the leg to the runway fix (`RW24`) — is one DES over the whole leg, from the altitude you start it at down to the runway's: WITUR→RW24 is `DES 2,100→528`. The leg from the runway fix into the airport continues the descent to the field elevation (`528→486` at KLKR; the planner looks it up in the airport database, so with no NASR data it ends at 0). A fix above where you are — a step-up en route, or a missed-approach climb — gets a **CLB** row at the start of the leg the same way. **Approach legs are timed at the Instrument Approach Speed** (MORE → Configuration → Aircraft; default 90 KIAS, set 120 if you fly approaches faster): every leg from one approach fix to the next, and from the runway fix into the airport — their CLB, CRZ and DES rows alike — at that indicated airspeed converted to true for the altitude, with the wind. The leg to the first approach fix (the IAF) is still flown at en-route speeds, and arrival (STAR) fixes are not approach legs. An approach with no runway fix (a circling approach) has its last leg into the airport timed at en-route speeds, and on a missed approach the first leg (airport to the first missed-approach fix) is en route while the legs after it are at the approach speed. The setting is limited to 60–160 KIAS, and an approach is never planned faster than cruise. An arrival (STAR) or departure (SID) in a plan saved before mid-October 2026 (when FlyTab began recording which kind of procedure a fix belongs to) is timed at the approach speed (slower, so more time and fuel); load it again to fix that. **Level on an approach leg, FlyTab plans the Instrument Approach Power** (MORE → Configuration → Aircraft; default 50 %, range 40–75 %), not the cruise power: those **CRZ** rows show 50 % and burn 6.9 gph, the measured figure for that power (more at a faster approach speed, so an approach never plans less fuel than the same distance en route). It is never above the cruise power you selected, and the route table's **%PWR** override does not change these rows. The leg to the first approach fix is en route, at cruise power. A route applied before v13.82 keeps its old figures until you open **EDIT** and apply it again. With the aircraft's configured performance, KCLT → KLKR via the RNAV 24 plans 19.0 min and 3.04 gal at 90 KIAS, and 17.2 min and 2.86 gal at 120 KIAS. Climbs burn at the climb rate (15.0 gph). A climb or descent leg's fuel is never planned below what FlyTab planned for that leg before this change (level at the fix's altitude, 2.86 gal KCLT→KLKR via the RNAV 24), nor below the leg flown level from where it starts; and a descent into an airport is never planned below the same descent to 0 ft (how FlyTab planned it before it knew the field elevation). So a DES row — a STAR or approach step-down, a short final leg, the runway fix into the airport — can show more fuel than 6.9 gph would give, sometimes more than cruise. Leg **times** are modelled and are not held to the old figures: a step-down or a descent to a high field plans slightly shorter than before, while the **fuel** never drops. Before this, a leg between two fixes was planned level at the next fix's altitude, so the whole final approach showed as cruise at the runway's altitude. An altitude you set on an airport (the destination, a fuel stop or an airport on the route) still sets the leg into that airport, as before. A route with no altitudes on its fixes plans at least as much fuel as before; its times can differ slightly, because the descent now ends at the field elevation.

**The destination stays the airport, not the missed-approach fix.** Distance, ETE, ETA, fuel and the fuel-remaining check in the planner's stats bar, the route table's TOTAL and per-flight rows, the DEST badge, the handle distance and the instrument strip all stop at the destination airport; the descent is planned into the airport, not into the hold. The missed-approach rows still show in the route table. Once you are flying the missed approach (past the airport), the handle's distance and label switch to the end of the route.

The destination is whatever the planner's **DEST** pill names. A fix you insert after it stays a fix. If you reorder the route in the route table so another airport comes after the old destination, that later airport is treated as the destination. Changing DEST does not remove an approach already loaded for the old destination — delete those pills if you no longer want them. Trips saved before this behaviour (late 2026) may still reopen with the missed-approach fix as the destination; apply the route again to fix them.

**Plan computes the route the pills show.** Tapping **Plan** in the route planner calculates the route exactly as it appears in the pills, including a departure or destination you just typed. If any waypoint can't be found in the navigation database, Plan is not updated — a message names the waypoint and the stats bar is cleared rather than left showing the previous route.

---

## Document Library

**MORE → Documents** opens a full-screen library of reference PDFs — POHs, checklists, chart legends, or anything else worth having on hand in the cockpit.

Two FAA chart-legend references, **VFR Chart Legend.pdf** and **IFR Chart Legend.pdf**, are bundled with the app and already in the list the first time you open Documents — no import needed.

**Adding a document** — Tap **Import** to choose a PDF from the device's file picker. You can also share a PDF into FlyTab from another app (a file manager, email, etc.) — pick FlyTab as the share target and it lands in the library automatically, whether FlyTab was already running or not. A shared file over 25MB is rejected with a message pointing you at **Import** instead, which has no size limit.

**Search** — The search box at the top of the panel searches the full text of every document in the library, imported or bundled, not just file names. Each result names the document and the page the match was found on; tap a result to open that document. A scanned or photographed PDF with no selectable text will still import and display normally, but won't turn up in search — there's no text on the page for FlyTab to search.

**Viewing and deleting** — Tap any document in the list to open it in the built-in PDF viewer, which stacks every page top to bottom. Pinch to zoom in on fine print or a diagram, and drag with one finger to pan around the page(s) — this works at any zoom level, including the default view, so one finger is all you need to move through a multi-page document. Opening a document always starts back at 1x zoom. Tap **🗑** on a row to delete that document; it's removed from both the list and search.

If device storage fills up, an import fails without crashing: the panel shows "Storage full — delete a document (🗑 next to a row) to import more."

---

## Fuel Management

**Fuel Entry** (MORE → Fuel Entry) — After refueling, enter the quantity for each tank. FlyTab uses this as the starting fuel for the flight.

**Recording a fuel stop:** fill in gallons added, airport, date/time and price in the FUEL ADDED section and tap **RECORD FUEL STOP**. Tic marks are optional. To also reset tracked fuel at the pump, set the tic-mark sliders at the top of the Fuel Entry screen to your dipped/observed reading for each tank first: tracked fuel is then reset from the tic-mark reading itself, not calculated as "previous fuel + gallons added" — tracked fuel is only ever set from a physical measurement. Without a tic reading the stop is saved and tracked fuel is left as it was (it reads low by the gallons pumped); the message says *Tracked fuel not changed*, and you can set the tic marks and tap **APPLY TIC MEASUREMENT** afterwards. Entering the same stop again (same airport, date, time and gallons) does not record it twice: it shows *This fuel stop is already recorded*.

**Recording a fuel stop after the fact.** Set the date and time to when you fuelled. A stop dated more than 30 minutes before the time the screen filled in is a *past* stop: it never changes tracked fuel or your last tic measurement, and a tic reading on screen is ignored, because it is not what the tanks hold now. (Before, RECORD FUEL STOP always asked for tic marks and reset tracked fuel from them, so a stop entered two days later set tracked fuel to the reading from after that fuelling.) A past stop shows in MEASUREMENT HISTORY as its own row at its date/time. Its gallons are also added to the first tic measurement taken at or after its date/time, if that is within 2 hours — the reading you took after fuelling — so the K-factor can count the leg into it. A reading taken before the stop time is never used (it is from before fuelling). The message names the reading it was added to; with none within 2 hours, or when that reading already has a fuel stop, it says *No tic reading within 2 h after it* and the stop is saved on its own. Enter the time you fuelled, not a later one: a tic taken before the time you enter is not matched.

**A tic reading is used only if you set it on this visit to the screen.** Opening Fuel Entry pre-loads the sliders with your *previous* measurement, which after any preflight measurement is your departure reading — normally more fuel than you have on the ramp. RECORD FUEL STOP therefore uses the tic reading only if you have moved a slider, typed in a tic field, or tapped a **+**/**−** button since the screen opened; otherwise the stop is saved without it and tracked fuel is not changed. A reading left at 0 on both tanks counts as not entered. **If you re-dip the tanks and get the same number that is already showing, tap + then − on that tank** — the value ends up unchanged but the reading is now yours, and the entry is accepted. (At a full-tank reading the **+** cannot go any higher, so use **−** then **+** instead; either direction works.) Each recorded stop consumes the reading: tapping RECORD FUEL STOP again with the same entry shows *This fuel stop is already recorded*, and a new tic reading needs its own fresh measurement.

**APPLY TIC MEASUREMENT follows the same rule at a fuel stop — but not preflight.** When you reach the Fuel Entry screen through the in-flight Fuel Stop overlay's **Measure & Record Fuel** button, APPLY TIC MEASUREMENT writes tracked fuel exactly as RECORD FUEL STOP does, so it is refused on the same terms: without a slider, tic field or **+**/**−** touch since the screen opened it shows "Enter this stop's tic-mark reading above" under the button and nothing is written. Confirm an unchanged reading the same way, with a **+**/**−** round trip. Reaching Fuel Entry the ordinary way (**MORE → Fuel Entry**, or tapping the FUEL field in the instrument strip) is unchanged: there, APPLY still re-applies the reading the sliders come up showing, which is how you re-confirm a measurement without re-dipping.

If a tic-mark reading would imply more fuel than a tank actually holds, FlyTab highlights the affected tank's gallons figure and refuses APPLY TIC MEASUREMENT or RECORD FUEL STOP until the reading is corrected — this catches a mis-set slider or fat-fingered tic value before it overwrites tracked fuel with an impossible number.

**TIC vs TRACKED.** When FlyTab is tracking fuel, a TIC vs TRACKED block appears under the tic total as you set the sliders: **TIC** is the reading you have entered, **TRACKED** is the fuel FlyTab is tracking right now (left + right tank, before this reading is applied), **VARIANCE** is TIC minus TRACKED, and **ACCURACY** grades the difference (EXCELLENT under 5 %, GOOD up to 10 %, CHECK above that). A manual override is not shown as TRACKED, since it is your own entry, not a measurement. If the tracked figure is unconfirmed (45+ minutes without a fuel-flow sample, or engine data lost with the engine running), it reads `(UNCONFIRMED)` after the number: it reads high, so a negative variance (TIC below TRACKED) is expected. With nothing tracked, the block is hidden. **At a fuel stop**, as soon as you type the gallons pumped into FUEL ADDED, the block grades your tic against what the tanks should now hold: the TRACKED label changes to **TRACKED + x ADDED** and its figure becomes tracked plus those gallons. Clear the box and it goes back to plain TRACKED. RECORD FUEL STOP grades the saved record the same way (before, a fuel stop was graded against the tracked figure from before fuelling and always read CHECK). The record still saves the tracked figure from before fuelling as TRACKED. When the D-180's own fuel figure is current, a smaller **D-180: x gal** line under the block shows it for reference, with the number in bold. This block used to compare against the Pi's fuel figure (labelled EDM); the Pi's fuel tracker has been removed. Applying the tic, or recording a fuel stop, saves both the tracked and the D-180 figures with the measurement, and the MEASUREMENT HISTORY table's former EDM column is now **TRACKED** (older entries show the figure saved at the time). Every recorded fuel stop has its own row in MEASUREMENT HISTORY, at the date and time you fuelled: **FUEL STOP +x gal** and the airport under the date, with TIC and TRACKED shown as `--`. This includes a stop entered after the fact and a stop recorded without tic marks (before 2026-12-21 those showed nowhere). The tic reading you took after fuelling is a separate row. A fuel stop recorded before December 2026 may instead show as **FUEL STOP +x gal** under the tic reading's date. **Deleting a row asks first:** the first tap on **✕** turns it into a red **DELETE?** for 4 seconds; tap it again to delete (a quick double tap does not count). Otherwise it goes back to ✕ by itself. Deleting a fuel-stop row deletes only the stop and takes its gallons off the tic reading it was added to. Deleting a tic row leaves the stop's own row in place. **Editing a fuel stop:** tap **✎** on its row to change the airport, date, time, gallons added or price; tap **✔** to save or **✕** to cancel. Saving never changes tracked fuel. A changed date, time or gallons moves the stop's gallons to the tic reading taken at or after the new time (within 2 hours), the same rule as a stop recorded after the fact, so the K-factor follows the edit. Gallons must be 0.1 to 100, the date and time cannot be in the future, the price is optional, and an edit that would make it the same as another recorded stop is refused. Tic reading rows keep their own ✎, which changes TIC and TRACKED only.

Fuel on board is kept on the tablet only. APPLY TIC MEASUREMENT, RECORD FUEL STOP and APPLY CORRECTION change FlyTab's own fuel record and nothing is sent to the Pi, so they work the same with or without the Pi's WiFi, and there is no sync step to retry.

If FlyTab detects a gap of more than a few seconds in engine data since the last fuel-flow sample while the engine was running (e.g. a Wi-Fi dropout in flight), a caution line reading "Possible under-tracked burn during a comms gap" appears above the tic total when you open the Fuel Entry screen, with the estimated gallons that may not have been tracked during the gap shown in an editable field — review the figure, edit it if you have reason to think the estimate is off, then tap **APPLY CORRECTION** to subtract it from the active tank on the tablet. This caution also clears on its own, with no action needed, once you record a new tic measurement or fuel stop — a fresh physical measurement always supersedes an estimate. Time with the engine off is not counted: the time between a tic measurement (or fuel stop) and engine start, and the time between a shutdown FlyTab saw (engine below 300 RPM, even with a little residual fuel flow showing) and the next start, never produce this caution. Engine above 300 RPM counts as running even when the fuel flow reads 0, which the D-180 does at idle and taxi; while engine data keeps arriving, such a stretch is a reading of no measurable flow, not a gap, so it adds nothing here. A stretch longer than 90 seconds (the longest seen in recorded flights is about 60 seconds, on taxi or at idle) is taken as a stuck fuel-flow sender: the tracked figure is marked UNCONFIRMED at once (the engine page banner then reads "UNCONFIRMED — FUEL FLOW READS 0 WITH THE ENGINE RUNNING (SENDER?). BURN NOT COUNTED; REMAINING MAY READ HIGH. CONFIRM FUEL."), and when fuel flow comes back the whole stretch shows up here as a correction at the returned fuel flow. If you re-enter fuel in flight (the widget's **✎** / **CONFIRM**) while engine data is lost, the burn from that moment until the data returns still shows up here, however long the outage has lasted (up to 8 hours, longer than the tanks last). The 90-second count starts when the fuel flow first reads 0, not at the last fuel-flow reading; after FlyTab restarts it starts at the first reading of 0 FlyTab sees. A stuck-sender stretch followed by a shutdown is booked up to the shutdown only. APPLY TIC MEASUREMENT and RECORD FUEL STOP are ground measurements: they never carry a running engine over from an engine-data outage (for example the engine monitor switched off before the engine), so a tic after such a flight does not produce this caution. Known limit: if FlyTab never saw the last shutdown because it was not running at the time (app closed or tablet asleep) and you APPLY TIC within 45 minutes of the last fuel-flow reading, FlyTab still treats the engine as running, and the time from the tic to the next engine start can show up here as a false correction; do not apply it. The widget's **✎** / **CONFIRM** is treated as an in-flight re-entry: used on the ground within 8 hours after engine data was lost with the engine running, it can do the same, so on the ground enter fuel with APPLY TIC or RECORD FUEL STOP.

**Choosing a fuel stop when you plan a route:** If a planned route is longer than your leg limit, tapping **Plan Route** in the Route Planner opens a **⛽ Fuel Stop Required** panel for each stop the route needs. The panel names the fix the stop falls near and the flight time to that point, then lists the nearest airports with fuel — identifier, name, distance, and a **Self-serve** tag on fields that have it. Tap one and it is inserted into the route as a fuel stop. Tap **Skip** to plan the route without that stop. The panel is drawn in the same high-contrast light scheme as the rest of FlyTab, so it stays readable in direct sun; it used to be dark, which did not.

**Entering your own fuel stop:** The list only offers the nearest fields with fuel, so it will not always contain the one you want — a better price, a field that is self-serve after hours, or somewhere you simply know. Type the identifier into the **Identifier** box at the bottom of the panel and tap **USE**, or press Enter on the keyboard. FlyTab looks the identifier up in the navigation database and inserts that airport as the fuel stop, exactly as if you had tapped it in the list. If the identifier is not found the panel stays open with a message so you can correct it, and nothing is inserted; if the navigation database is still loading you are told to try again in a moment. An airport is never added as a fuel stop until FlyTab has its position.

**In-flight fuel-stop confirmation:** When you get within 10nm of a fuel-stop airport on an active route, FlyTab opens a full-screen Fuel Stop overlay showing the completed and upcoming flight legs. Tap **Measure & Record Fuel** to open the Fuel Entry screen and set the tic-mark sliders to your dipped/observed reading — the same tic-based reset described above, including the requirement that the reading be one you set on this visit to the screen. The overlay's fuel status line stays red ("Not yet measured") until a tic measurement is recorded; neither a gallons-added number on its own, nor tapping RECORD FUEL STOP **or APPLY TIC MEASUREMENT** over the departure reading the sliders come up showing, is accepted here. Both buttons write the same tracked-fuel figure and both are refused until the reading is yours — previously APPLY was not, and tapping it over an untouched departure reading turned the status line green with your departure gallons over tanks that had since burned down. The **Continue** button remains tappable at all times, but tapping it before a measurement is recorded shows "Measure fuel before continuing" instead of starting the next leg. Once a fresh measurement is applied, the status line turns green ("Measured: X gal") and **Continue** starts the next flight leg. Tap **✕** to dismiss the overlay without starting the next leg — dismissal is permanent for that stop; it will not reappear while you remain in the 10nm ring. Tapping any tab (MAP, APT, etc.) also dismisses it. The overlay only opens for waypoints actually marked as fuel stops, not any airport your route happens to pass near.

The **fuel tanks widget** (floating, top-left corner of the map) shows left/right tank quantities in gallons, live fuel flow (GPH), and combined endurance. The center column displays a total-fuel bar gauge, current GPH, and hours:minutes remaining. Tap the **L** or **R** badge to switch the active tank. Tap the **✎** button in the center column to edit fuel quantities at any time — the dialog pre-fills with your most recent tic measurement if one exists. All values update in real time from the engine monitor. When the EDM itself has stopped sending (the engine monitor is up but repeating its last row), the GPH and endurance read `--` instead of the last flow, no fuel is burned from those repeated rows, and the `s:` sender readouts show `s:—`. When engine data stops arriving altogether (the Pi is off or the tablet has lost its WiFi link to it), the GPH and endurance also drop to `--` and the `s:` readouts to `s:—` within about 5 seconds instead of holding the last values; they come back with the next engine data. In either case, if the engine was running, the tank figures are marked unconfirmed at once (trailing **?**, amber) — see "Engine data lost with the engine running" under the engine page. The small `s:` sender readouts are the Dynon D-180's own left/right tank readings.

**A fuel entry made elsewhere closes the widget's fuel box.** When FlyTab starts with an unconfirmed tank state it opens the **CONFIRM FUEL STATE** box on the widget; **✎** opens **PREFLIGHT FUEL**. If you then enter your fuel on the Fuel Entry screen instead (**APPLY TIC MEASUREMENT** or **RECORD FUEL STOP** with tic marks), the box closes by itself: your tic reading is the fuel entry it was asking for. Before, the box stayed open showing the new figures, and tapping CONFIRM or SET entered them a second time, which made the K-factor leave out the next leg as a tracker reset. If you had already typed a figure into the box, it stays open with your figure, and switching tanks does not close it.

**A stale tracked figure stays on the widget, marked — it no longer blanks.** If the tank state goes 45 minutes or more without an integrated fuel-flow sample (engine data dropped out, or the app was closed) — or at once when engine data stops or freezes with the engine running — the widget used to drop both tanks, the total, the GPH and the endurance to `--` while every other fuel display in FlyTab kept showing the figure. It now behaves the same as the rest: both tank quantities, the total and the endurance keep their numbers, each gains a trailing **?** (`15.0?`, `29.0g?`, `3:38?`) and turns amber, and the tank bars drop out of the plain in-limits colour even when the quantity looks comfortable. The number is your last known-good quantity, which is why it is kept, but it reads HIGH — nothing burned during the gap was subtracted. Live GPH is not marked; it comes from the engine, not from tank tracking. A tank already in the red low-fuel band stays red. Confirm or re-enter your fuel to clear the marking.

**If no tank quantities have ever been entered, the widget still shows `--`.** That case is unchanged, and is different from a stale figure: with nothing tracked there is no last known-good quantity to preserve.

The **FUEL** field in the instrument strip along the bottom of the map is the in-flight fuel figure. It shows total fuel remaining in gallons and reads the same tracked figure as everything else — a manual override if you have set one, otherwise your tracked tank state (most recent tic measurement plus integrated burn). It no longer shows the EDM's own totalizer: that field could disagree with tracked fuel by 20 gallons in the optimistic direction. Tap the field to open the fuel overlay.

**If no tank quantities have been entered, FUEL shows a dash (—), not a number.** As on the engine page, this is deliberate: with nothing tracked there is no measurement to show, and displaying full tanks would tell you there is more fuel aboard than is known to exist. Enter your fuel — the **✎** button on the fuel tanks widget, or the Fuel Entry screen — and the field starts reading. A tracked **0.0** is a real reading (tanks dry) and is deliberately different from the dash.

**A stale tracked figure is flagged, not hidden.** If the tank state has gone 45 minutes or more without an integrated fuel-flow sample — the same condition that raises the UNCONFIRMED banner on the engine page — the FUEL value turns amber and a **?** is appended, e.g. `18.0?`. The number is still your last known-good quantity, which is why it is kept, but it reads HIGH: the fuel burned during the gap was never subtracted. Confirm your fuel before flying by it.

> **Correction to earlier notes in this manual.** Earlier versions said the nav strip's RANGE and FUEL fields "now work", that RANGE, FUEL and endurance "all come alive" once fuel is entered, and that the nav strip FUEL field was "the authoritative fuel-state display". All of that was wrong. The nav strip was never mounted in the app, so none of those fields ever rendered — there was no display to come alive and none of it was ever authoritative. The nav strip and its range calculator have been removed. The figure to fly by is the instrument strip **FUEL** field described above, cross-checked against the engine page's FUEL STATUS section.
>
> There is no range display and no map range ring. The **RNG** map button described in earlier notes was never wired up, and both went away with the nav strip. Use the engine page's FUEL STATUS **RANGE** and **ENDURANCE** gauges, which are live and read from the same tracked fuel figure.

### K-Factor Calculator

The Fuel Entry screen's K-FACTOR CALCULATOR section checks whether the D-180's fuel-flow K-factor is still accurate. It looks at each leg between two tic measurements in MEASUREMENT HISTORY (APPLY TIC MEASUREMENT or RECORD FUEL STOP):

- **ACTUAL USED (tic + fuel stops)** — the tic reading at the start of the leg minus the tic reading at the end, adding back the gallons pumped when the leg ends at a recorded fuel stop.
- **TRACKED USED (fuel flow)** — the fuel flow FlyTab integrated between the two readings, from the D-180's fuel-flow reading (a comms-gap correction you applied is not fuel flow and is not included). It is counted from the flow itself, so it is right even when a tank's tracked figure bottomed out at 0 during the leg (before, that burn was lost and the ratio read low). For readings saved before this was recorded, or a reading whose TRACKED figure you edited in MEASUREMENT HISTORY, it is the tic reading at the start minus the fuel FlyTab was tracking just before the end reading, less any correction you applied.
- **K-FACTOR RATIO** — tracked used ÷ actual used, totalled over the counted legs. It is shown as soon as one leg counts, but the **New K-Factor** line appears only once the counted legs add up to at least **30 gal** of actual burn. Below that the line reads *needs more data (x of 30 gal)*: a short leg's tic reading error is too large a share of the burn to set a K-factor from.

Dynon's rule (FlightDEK-D180 Installation Guide, p. 6-14) is: *if GALS USED reads higher than you expect, increase the K-factor.* So **New K-factor = Current K-factor × Ratio**, set on the EMS per its own calibration procedure. A ratio above 1 means tracked burn is higher than actual: increase the K-factor. Below 1, tracked burn is lower than actual: decrease it. (Earlier versions of this screen had the direction backwards — divided filled by used and said to increase the K-factor when fuel flow read low. Do not use a K-factor change you made from those figures without re-checking it.)

**Which legs count.** A leg counts only when FlyTab tracked the fuel the whole way from one reading to the next. Each excluded leg is counted on a line under the ratio, for example *2 legs excluded: 1 tracker reset, 1 more than 25% off*:

- **tracker reset** — the fuel quantity was re-entered between the two readings (fuel tanks widget **SET**, or **CONFIRM** in the fuel recovery dialog), so the tracked figure no longer counts from the start reading. A re-entry within 5 minutes after the start reading that put back the same fuel (within 0.15 gal) is not a reset: that is the widget's CONFIRM FUEL STATE box confirmed right after a tic reading, which before v13.78 left out nearly every leg. Legs already recorded that way are counted now too, back to v12.99.
- **unconfirmed** — the tracked figure at the end reading was marked UNCONFIRMED for a reason that can leave burn uncounted: engine data lost or fuel flow stuck at 0 with the engine running, or 45 minutes or more without a fuel-flow sample when FlyTab had not seen the engine stop. A figure marked only because 45 minutes passed after FlyTab saw the engine stop (the normal case for a tic reading before the next flight) is counted: no fuel was burned that FlyTab missed. Readings saved before v13.78 do not record why they were marked; they are counted only if they record the comms-gap burn (v13.2 and later), and the **comms gap** rule then decides.
- **comms gap** — engine data dropped out with the engine running during the leg, and the burn FlyTab estimated for the gap (the "Possible under-tracked burn during a comms gap" figure, whether you applied it or not) is more than 0.2 gal or more than 2% of the leg's actual burn, whichever is larger. That burn is in the tic difference but not in the fuel-flow burn, so the leg would make fuel flow look low. Readings saved before v13.2 do not record the gap, so their legs are not checked for one.
- **more than 25% off** — tracked burn differs from actual burn by more than 25%. With three or more candidate legs whose middle (median) ratio is within 25% of 1.0, a leg is instead measured against that median. A K-factor that is off by more than 25% (every leg around 1.30, say) is shown only once at least **four** legs agree: with four or more legs, and at least three in four of them within 25% of the median, they are measured against the median and counted, so the ratio of 1.30 and the guidance to change it appear. With fewer consistent legs they are excluded, so two bad legs can never outvote a good one. Either way this catches, for example, fuel added with **APPLY TIC MEASUREMENT** instead of **RECORD FUEL STOP**: the added gallons make the actual burn look too small. A small top-off recorded that way can still slip through, so always use RECORD FUEL STOP when you add fuel.
- **unusable reading** — a figure is missing (nothing was tracked) or a burn is not positive (for example the tic rose with no fuel stop recorded).
- **recorded before this check** — readings saved by FlyTab versions before v12.99 lack the tracking details, so they are never counted; neither is a leg with a fuel stop recorded before fuel stops went into MEASUREMENT HISTORY, nor a leg containing a fuel stop recorded after the fact with no tic reading within 2 hours after it (both are counted under this label). Counting starts with the legs you fly after installing v12.99.

TRACKED USED is fuel-flow burn only. A comms-gap correction you applied (the dropped-burn row) lowers your tracked fuel but is an estimate, so it is added back out of the K-factor's tracked burn. A gap small enough to keep the leg (see **comms gap** above) does not exclude it, applied or not. Deleting a fuel-stop row from MEASUREMENT HISTORY also leaves its leg out.

The PI K-FACTOR (LIVE) panel and its APPLY TO PI button have been removed: the Pi's own fuel tracker has been removed, and FlyTab no longer asks the Pi for its K-factor.

### Route table DIST and TIME columns

**DIST and TIME are per leg**, as on a nav log: each row shows the distance and time from the waypoint before it to that one. On the row you are flying to (the active waypoint) they count down live — distance from your aircraft to the waypoint, and time at your current ground speed. Distances under 10 nm show one decimal (`4.9`), longer ones whole miles (`82`); the running total underneath follows the same rule.

**The running total is the smaller line underneath** in the same cell: distance and time from your aircraft to that waypoint. A 4.9 nm leg after an 82 nm leg reads `4.9` with `87` under it. On a waypoint split into climb/cruise/descent rows, the leg and the total are on its first row; the TIME on the other rows is the time in that phase. The departure row and rows already behind you show `—`. The running TIME is flying time only — it does not include the time on the ground at a fuel stop, which the ETA column does include. The nav strip and instrument strip show the same running distance as the row (rounded). The TOTAL and per-flight footer rows are the route total, summed from the legs. (Until v12.29 DIST and TIME showed only the running total, so a short leg after a long one looked long.)

### Route table winds from FIS-B

A waypoint with no planned wind shows the Stratux FIS-B winds aloft at its altitude in the **WIND** column (and its **HDG** allows for them), but only from a reporting station within **Winds Aloft Max Station Distance** of the waypoint (default 100 nm) and a report received within **Winds Aloft Max Age** (default 360 min) — the same two settings on the **Engine-Out Glide** card of MORE → Configuration that the glide panel uses. When no such wind is left, or the one in use gets older than the age limit (checked with every position update, so it also happens out of FIS-B coverage when no new winds arrive), the FIS-B wind is taken off the waypoint (WIND shows —). A wind from the route planner is never replaced or removed.

### Route table FUEL and REM columns

The route table's **FUEL** column shows the fuel burned on each leg; **REM** shows the fuel expected to remain on arrival at that waypoint.

**On the flight you are actually flying, REM is derived from live tracked fuel** — the same figure the fuel tanks widget and the instrument strip FUEL field show, which traces back to your most recent tic measurement plus integrated burn. This is true on every leg of a multi-leg trip, not just the first. After a fuel stop where you added a partial fill, the next flight's REM reflects what you actually put in; it does not assume full tanks.

**Approaching a fuel stop, REM decreases all the way into the stop.** The REM shown at a fuel-stop waypoint is your fuel on *arrival* — before refueling. The added fuel appears on the legs after the stop. If you have seen REM jump upward on the leg before a fuel stop, that was a display error and is fixed.

For fuel stops further ahead on the route that you have not yet reached, REM is a **planning projection**, not a measurement. It assumes you fill to full unless you have entered an explicit gallons-added figure for that stop. Treat those downstream numbers as estimates for planning, and the current flight's REM as the figure to fly by.

**A stale tracked figure marks the whole REM column.** Every REM cell is your tracked fuel less the planned burn to that waypoint, so if the tank state has gone 45 minutes or more without an integrated fuel-flow sample, every cell in the column reads high by whatever was burned during the gap — including the rows after a fuel stop, which are built on the same figure. When that happens each REM cell turns amber and gains a trailing **?** (`25.0?`), the same signal used on the instrument strip's FUEL field and the DEST badge. Cells already in the red band stay red. Confirm or re-enter your fuel to clear it.

**Legs already behind you show `—` in FUEL and REM, not numbers.** A dash there is correct, not a fault: FlyTab only projects fuel forward from your live tracked figure, so a leg it can no longer recompute is blanked rather than left showing what it last predicted. Legs split into separate climb/cruise/descent rows used to keep those old numbers, and after a heavier-than-planned burn they read *higher* than the fuel actually on board — sitting directly above live rows showing much less. Their TAS and PWR cells now blank for the same reason. The TOTAL and per-flight footer figures count only legs still to fly, so they match the rows still showing numbers.

**The leg you are actually flying now burns at your measured fuel flow, not the planned or %PWR-selected figure.** Once you are airborne on a leg, FUEL for that row comes straight from the engine monitor's live fuel flow — the same figure used elsewhere in the app — not from the plan or from whatever %PWR selection is in effect. That figure is shown in **bold blue** to mark it as measured. The %PWR column header now reads "Applies to legs ahead" on tap-and-hold: the selection was always meant as a planning question ("if I fly at 65%, where do I need to stop for fuel?"), and now it only drives legs you have not reached yet — it no longer has any effect on the leg you are on. The **%PWR figure shown on the active leg is also live** — what the engine is actually making, not a plan.

**If the engine monitor is not reporting fuel flow, the active leg falls back to the planned figure and marks it.** That row's FUEL turns amber with a trailing **?** — the same two-signal convention used everywhere else in the app for a figure that is a fallback, not a fact — rather than silently looking like a genuine live measurement. This can happen before you have gotten far enough along the route for GPS to consider you en route to the next waypoint, or if the Pi connection drops.

### Where the planned burn numbers come from

Planned fuel figures — the route table's FUEL and REM columns, the TOTAL footer, and the DEST badge — are built from three burn rates: **climb 15.0 gph, cruise 8.4 gph at the aircraft's normal 65% power, descent 6.9 gph.** Climb and descent are those figures in every case. **Cruise is not** — depending on how the rows were produced and whether you have set a cruise-power override, the number behind the cruise rows can be 8.4, 9.0, or a measured figure for the power you selected. Which one applies is spelled out under *Which cruise number is actually in use* below. All three now come from recorded flight data rather than from a formula.

These are **measured, not book numbers.** All three are the **85th-percentile** fuel flow recorded by the engine monitor for that phase, across 53 logged flights in N194JT — deliberately the high side of normal rather than the average, because an under-estimate quietly over-states the fuel you will have left, and that is the error that runs tanks dry. Climb p85 is 15.1 gph, carried as 15.0; descent p85 is 6.9. Cruise comes from the same logs, narrowed first to the power setting you actually fly: of the cruise-phase samples recorded at 65–69% power — 7,879 of them — the 85th percentile is **8.4 gph.** The *median* of that same set is 8.10, and 8.10 is what the aircraft configuration's measured power table carries for the 61–65% band, because that table is built from medians. The planning figure is deliberately not the median: a median plans for the average day.

**Descent now plans at 6.9 gph instead of the old 4.0.** The 4.0 figure was an estimate and it was wrong in the unsafe direction — real descents in this airplane burn nearly 3 gph more than that. Expect route FUEL and REM figures, and the DEST badge, to read **slightly more fuel burned and slightly less remaining than they used to**, on any leg that ends at an airport. On a 150 nm leg the whole-leg planned burn rises by about 0.3 gal from 4,500 ft, 0.45 gal from 6,500 ft, and 0.75 gal from 10,500 ft. Over a three-leg day that is roughly 2 gallons. Nothing is broken — the old numbers were optimistic and the new ones are not.

**Changing these numbers.** All six fuel figures are editable on the aircraft page (MORE → Configuration): Fuel Capacity, Cruise Fuel Burn, Climb Fuel Burn, Descent Fuel Burn, Reserve Fuel, and the Fuel Sender Accuracy Threshold. Climb and descent burn were previously absent from that page even though both drive every planned figure above — so if you had ever tapped SAVE CONFIGURATION, a stale descent figure could sit in your saved settings shadowing the shipped one, with no way to see or correct it. Both fields are now shown.

**Saving now stores only the fields you actually changed (fixed 2 Aug 2026).** SAVE CONFIGURATION used to write your entire performance block, so any field merely displayed at the time — not just the one you edited — froze at whatever value it had and silently kept overriding every later update to that figure, indefinitely. A field you have genuinely edited still overrides future updates until you change it back, same as before; a field you have never touched now tracks whatever value ships in a later update, automatically. If planned burn still looks wrong after an update on a tablet that was already carrying a saved override from before this fix, clearing and re-saving the affected field on this page — or reinstalling — clears the old shadow.

**Which cruise number is actually in use — there are three.** Cruise burn is not a single fixed figure, and which one sits behind the cruise rows depends on how those rows were produced:

- **A route FlyTab planned for you — 8.4 gph at 65%.** This is the normal case, and it is the planning figure above. The route table looks up the measured power table in the aircraft configuration and uses the recorded band closest to the power percentage in effect; 65% is the default. **At 65% — the aircraft's configured cruise power — the planner uses the 8.4 p85 rather than that band's 8.1,** because the band table is built from medians and a median plans for the average day. Everything else in the row still comes from the measured band: RPM 2390, 22.1" MP, 153 KTAS. At any *other* power setting the band's own figure is used as-is, since 8.4 is a 65% number and nothing else has been re-derived — measured burn at the other recorded settings ranges from 5.0 gph at 42% power up to 8.9 gph at 75%. **This is why the route table's 65% cruise burn reads 0.3 gph higher than the 61–65 band in the power table** — the two are the same flight data read at different percentiles, and that is deliberate.
- **Rows FlyTab had to build itself — 9.0 gph.** When a leg arrives with no climb/cruise/descent breakdown — a waypoint you added by hand, or a plan imported without segment detail — the route table generates its own segments using the `cruise_gph` figure from the aircraft configuration, which is 9.0. That is deliberately higher than 8.4: it over-plans the burn, which is the safe side. (A plan imported *with* segment detail keeps whatever burn rates that plan was built with — those are not FlyTab's numbers and FlyTab does not second-guess them.)
- **A cruise-power override you have set — the measured figure for that power.** Tapping the route table's **%PWR** column header cycles an override through 55%, 65%, 75%, then off again. It applies to cruise only, not to level rows on an approach leg. While one is active, FUEL, REM, TOTAL and DEST recompute the cruise rows using the **measured power table** — the nearest recorded band to the power you picked: **6.5 gph at 55%** and **8.9 gph at 75%.** Selecting **65%** — the aircraft's configured cruise power — gives the figures of a route planned at 65% (8.4 gph): on a route planned at 65% it changes nothing at all, and on a route planned at another power it changes the cruise rows to 65%. **While a power shows in the %PWR header, every cruise row uses it, whatever power the planner used;** with no power in the header the rows show the planner's. The selection stays until you change it, also when you apply a new route. (Before v13.83 the header could say 65% over cruise rows planned at 75%.)

**Selecting a power no longer makes the fuel look better (fixed 1 Aug 2026).** The override used to compute cruise burn from a formula — % power × 180 hp × 0.067 — instead of from the recorded data. In the 60–70% range that formula sat *below* what the engine actually burns: it produced 7.8 gph at 65% against a measured 8.1 and a planned 8.4, so an override left sitting on 65% showed **more** fuel remaining than doing nothing, about 1.7 gal over a three-hour cruise. The formula is gone; every override figure is now measured. If you had learned to distrust the %PWR override, that reason no longer applies.

Two things to know when you use it. **Selecting a lower power really does show more fuel remaining** — 55% burns 6.5 gph against 8.4, and that is a genuine saving, not the old error. It also costs speed, so the leg takes longer; the REM figure accounts for both. And **the override's cruise figures are the band medians, not the 85th percentile** the default 65% planning number uses — so at any setting other than 65% you are looking at an average-day burn rather than the deliberately conservative one.

**The TAS the override shows is still estimated, not measured.** Burn now comes from the recorded band, but the KTAS in an overridden cruise row is still scaled from the cruise TAS by the square root of the power ratio — at 75% it reads about 164 kt where the recorded band for that power is 161, and at 55% about 141 against a recorded 128. Because that estimate is optimistic, a 70% or 75% override can still show marginally *more* fuel remaining than the default view (about 0.1 gal over a three-hour cruise at 75%) even though its burn rate is correctly higher. Treat overridden TAS and ETE as approximate. Use the override to compare settings, then clear it (keep tapping past 75%) before you fly the numbers.

One caveat when comparing to the engine page: the **% power label** on those bands is calculated from RPM and manifold pressure, the way the Lycoming charts do it, while the engine monitor computes power from fuel flow when you are running lean of peak. The **gallons-per-hour figure is the measured ground truth** in both places; the percentage beside it is a label for the band, not a number to compare across the two screens.

### The DEST figure in the route strip handle

The collapsed route strip handle shows departure → destination, distance and time to run, planned burn, and a **DEST:X.X** badge — gallons expected to remain on arrival. The badge turns amber at 8 gallons and red at 4.

**The badge is computed from your tracked fuel** — the same canonical figure the fuel tanks widget and the route table's REM column use — projected forward at your live fuel flow, or at planned cruise GPH if the engine monitor is not reporting flow. It no longer reads a separate engine-panel field that could disagree with the rest of the fuel displays.

**On a trip with a fuel stop, the badge is fuel remaining at the end of the flight you are currently on — normally the fuel stop, not the trip's final airport.** Once you are established on a leg after the stop it re-scopes to the final airport. The airport named in the handle label is always the trip's *final* destination, so on a fuel-stop trip the label and the DEST figure can refer to different airports. To make that unambiguous, **when the badge refers to an airport other than the one in the handle label it is named** — you will see `KFGX:15.0` rather than `DEST:15.0`. A plain `DEST:` badge always means the airport shown in the handle label.

**The badge assumes you actually make the planned fuel stop.** It is fuel on arrival at the named airport only — it does not include the leg beyond it. If you overfly a planned fuel stop, for weather, a closed FBO, or a decision to press on, the route does not change and the badge keeps showing fuel at the stop. You will arrive at the final airport with substantially less than the badge shows — the whole downstream leg's burn less. Re-plan the route, or work the arrival figure from the route table, before pressing past a planned stop.

**The badge no longer disagrees with itself on the last leg into a fuel stop.** Previously, once the fuel stop itself became your active waypoint, the badge jumped to projecting across the whole remaining trip and read 15.0 where you were really going to land with 25.0 — while the instrument strip, reading the same route, showed about 25.0 at the same moment. Both now scope to the flight you are actually on, so the two agree.

**If you have no fuel tracked, there is no badge.** With nothing entered in the fuel tanks widget and no manual override, FlyTab has no measurement to project from. It used to fall back to full tanks and show a comfortable green figure on a route it knew nothing about. The badge is now simply absent until you enter your fuel — the rest of the handle (route, distance, time, planned burn) is unaffected.

**A stale tracked figure is marked here too.** If the tank state has gone 45 minutes or more without an integrated fuel-flow sample, the badge turns amber and gains a trailing **?** — `DEST:25.4?` — even when the reserve is comfortable. It is the same signal the instrument strip's FUEL field and the engine page's UNCONFIRMED banner use, and it means the same thing: the number does not include anything burned during the gap, so it reads high. A marked figure never shows green, whatever the arithmetic says.

### The power tradeoff panel

Tapping **DEST** or **ETE** on the instrument strip opens the power tradeoff panel: one row per power setting, showing the ground speed, fuel flow, ETE and **FUEL@DEST** you would see at that power.

**FUEL@DEST is your tracked fuel less the projected burn.** It reads from the same canonical figure as everything else — your tank state, or a manual override if you have set one. It previously read the EDM's own totalizer instead, which on a typical flight sat about 20 gallons above the tracked figure: the panel showed 25.5 gal remaining at destination, uncoloured, where the truth was 5.5.

**Two rows in this table are estimates, and are now labelled as such.** The 40-45% and 46-50% power bands have no logged flight data behind them — their true airspeed and fuel flow were interpolated from the bands above, not measured in your aeroplane. They now show as **~42% EST** and **~48% EST**: a tilde before the percentage and an amber EST tag. Every figure on those rows — ground speed, GPH, ETE, FUEL@DEST and △TIME — follows from the estimated numbers and should be treated as a rough guide, not a measurement. This matters most at the bottom of the table: 42% is the lowest power setting shown, so it carries the longest endurance and the best FUEL@DEST on screen, and it is the row you are most likely to be reading when you are trying to stretch fuel.

The panel footer says which rows the data claim covers: "Measured rows: 47+ actual flight data points · ~ rows are ESTIMATES — no flight data, TAS and GPH interpolated". It previously read "Based on 47+ actual flight data points" with no qualification, which claimed measured data for the whole table including the two rows that had none. The estimated rows are kept rather than removed — they are real power settings you can fly, and having a rough number is better than having none, as long as you know which it is.

With nothing tracked, FUEL@DEST shows **—** rather than a projection from full tanks. A stale tank state is shown but marked with a trailing **?** and never left uncoloured. The colour bands are amber at 12 gallons, deeper amber at 8, and red at 4 — the 8 and 4 figures are the same thresholds every other fuel display uses, set in `cockpit-config.json`. Those colours previously did not render at all, so a 2-gallon arrival looked exactly like a 25-gallon one.

### Power by MP / RPM

**MORE → Power by MP/RPM** gives the manifold pressure to set for a chosen % power, so you can set power without the fuel-flow reading (for example while the fuel-flow sender is unreliable). It uses nothing live — no fuel flow, no engine monitor, no GPS, no network — so it works the same on the ground and in the air.

**What you enter.** What the cockpit shows: the **altimeter** setting (inHg), the **altitude** as indicated (ft) and the **OAT** (°F). FlyTab works out the pressure altitude from the first two, the same way the Vne / Va card does. The **−.01 / +.01**, **−500 / +500** and **−5 / +5** buttons step the values; an empty altimeter steps from 29.92, an empty altitude from 0 ft and an empty OAT from the standard temperature for the pressure altitude. Your last entries are kept (separately from the Vne / Va card's). The line under the entries shows the **pressure altitude** used, the standard temperature there and how far your OAT is from it (ISA ±).

**What it shows.** A table with a row for each of 75, 70, 65, 60, 55 and 50 % power and a column for each of 2200, 2400 and 2600 RPM. Each cell is the manifold pressure to set, in inches of mercury, to 0.1 in. Set the RPM first, then the MP from the table.

- **FULL THR · max N%** — that power can't be reached at that RPM and altitude even at full throttle; *N* is the most you will get there (rounded down).
- **~ before the number, in brown** — the sea-level part of the chart stops at 17 in. MP; that cell extends the chart's straight sea-level line below 17 in. to get there. Treat it as a little less certain. It shows up at higher altitudes and low power.
- **BELOW CHART / OFF CHART** — a safeguard: the power or altitude would be outside what the chart covers, so no number is given. Within the entry limits below it should not appear.
- With an entry missing or out of range (altimeter 27.5–31.5 inHg, altitude −1,000 to 20,000 ft, OAT −60 to 130 °F) the table is hidden and a message says what to fix. The pressure altitude must also be 0–20,000 ft: on the ground at a low field with a high altimeter setting it can be below sea level, and the page then says so instead of giving numbers.

**Where the numbers come from.** Lycoming curve 13358, *Sea Level and Altitude Performance*, for the O-360-A1A (180 HP, 8.5:1) — Figure 3-42 of the Lycoming O-360 Operator's Manual, P/N 60297-12 — worked by the procedure printed on the chart: sea-level horsepower for the RPM and MP, full-throttle horsepower at altitude, a straight line between them for your altitude, then the chart's temperature correction (about 1 % per 10 °F from standard). The chart is a graph, so its lines were read off a scan of it; that reading is good to about ±1 % power. % power is of the rated 180 HP.

**Things to know.**

- **The chart is for best-power mixture.** Leaned to best economy or lean of peak, the same MP and RPM give *less* power than the table says.
- **OAT stands in for the inlet air temperature** the chart's correction asks for; the page has no carburetor inlet temperature to use. **With carb heat on** the inlet air is warmer than OAT, so the engine makes less power than the table says.
- **2300 and 2500 RPM are not shown** because the chart has no lines for them; nothing is interpolated between RPM lines.
- This page has not been compared with an RV-9A POH power table. Cross-check it against yours.
- It is separate from the **% POWER** reading on the ENG page, which comes from the engine monitor. The engine monitor decides whether the mixture is lean of peak from fuel flow, and when it is, works the reading out from fuel flow too, so a bad fuel-flow sender affects it; this page is not affected.

### Fuel on the Weight & Balance page

The **Fuel** station on the W&B page (MORE → Weight & Balance) pre-fills from the same tracked figure as everything else — your tank state, or a manual override if you have set one. It previously read the pre-flight planning chain, which never consulted tank state at all: with 18 gallons tracked it pre-filled **36**, and with the tanks tracked dry it still pre-filled **36**. At 6 lb per gallon that is up to 216 lb of fuel that may not be in the aeroplane, and on this airframe the fuel arm sits ahead of the forward CG limit, so a fuel figure that is too high also drags the plotted CG forward of where it really is.

**With nothing tracked, the Fuel field is left blank rather than filled with full tanks.** The page then refuses to give you an envelope verdict: the badge reads **NO VERDICT — ENTER FUEL QUANTITY** in amber, an amber line above it reads "FUEL NOT ENTERED — this weight excludes fuel. Enter gallons aboard.", and Total Weight and CG are shown in amber with a trailing **?**. This matters more here than anywhere else in the app: a missing fuel figure makes the aeroplane look *lighter* than it is, which is the one direction a weight and balance answer must never err in. Type the gallons aboard and the page computes normally.

**A stale tracked figure is flagged, not hidden.** If the tank state has gone 45 minutes or more without an integrated fuel-flow sample — the same condition behind the engine page's UNCONFIRMED banner and the instrument strip's `18.0?` — the figure is still pre-filled, but an amber line reads "FUEL QUANTITY UNCONFIRMED — tank tracking is not current (engine data lost, or 45+ min without an update) and reads high. Verify before using this weight.", Total Weight and CG carry the same amber **?**, and the envelope badge reads **IN ENVELOPE — UNCONFIRMED FUEL** in amber instead of green. The CG dot on the diagram turns amber for the same reason. An **OUT OF ENVELOPE** result stays red whatever the fuel confidence — a limit exceedance is never softened.

**Your own entry always wins.** As soon as you type in the Fuel field, the number is yours: the amber marking clears and the page will not overwrite it when you re-open W&B. Until you do type in it, an untouched pre-fill is re-read from the tracker each time the page opens, so it follows the burn instead of freezing at the ramp figure. A tracked **0.0** is a real reading and computes normally — dry tanks and untracked tanks never look the same.

**Typing in the field is one-way for the rest of the session.** Once you type a fuel figure, W&B stops re-reading the tracker for the remainder of this app session — there is currently no in-app button to go back to tracked fuel. If you want the page to resume following your tracked tank state, restart FlyTab.

**The station breakdown table below the summary carries the same marking.** If fuel has not been entered, the Fuel row reads **(not entered)** instead of a gallon figure, and both that row and the TOTAL row are shown in amber with a trailing **?** — the same convention as the summary above, so the two cannot disagree about whether the total is confirmed.

---

## Logbook

**MORE → Logbook** opens the flight log. Each entry records:
- Date, departure/destination airports
- Hobbs time, flight time
- Conditions (VFR/IFR)
- Pilot notes

Entries are created automatically at the end of each flight when recording is active. The **REC** badge in the status bar shows recording state. You can edit any entry after the fact. The list shows the 50 most recent entries, newest first: by date, then by out time within a day (entries with no out time go last in their day).

Recording stops automatically 60 seconds after engine shutdown (RPM ≤ 100). If the tablet screen turns off or the app is backgrounded once the engine has been off for 30 seconds, the recording finalizes immediately so no data is lost. (Not sooner: the engine data can read 0 RPM for a few seconds with the engine running, e.g. at the mag check, and that must not split the flight.) The engine readings count only while they are moving: if the engine monitor (Pi) is up but its EMS serial line has stopped delivering, its last reading is repeated, so FlyTab goes by GPS instead — recording starts at more than 30 kt for 10 seconds and stops after 60 seconds below 10 kt, as without an engine monitor.

**Multi-leg flights with a fuel stop:** If you power off the Stratux between legs, FlyTab will automatically stop the current recording after 2 minutes with no GPS or engine data. Each flight leg produces its own CSV file. The second leg's recording starts automatically on the next engine start after Stratux is powered back up.

**If FlyTab restarts or closes during a flight:** the engine and GPS recording isn't lost or split. When FlyTab starts again within 10 minutes of its last save, it carries on in the same recording file, so the flight still gets one logbook entry. If it starts again later than that, or the engine had already been shut down, the unfinished recording is closed out (renamed, with a logbook entry) and a new one starts with the engine. A toast says what happened, e.g. *"FlyTab restarted itself after its display engine crashed at 12:11. Recording resumed."* Missing from the file: the seconds FlyTab was down, plus usually the last 5 seconds before it (up to about 15 if saves were failing). Not carried across a restart: the FIS-B weather log starts a new file. The Engine ML summary covers the whole flight, also for a recording closed out at the next launch. The per-second Engine ML log is rebuilt from the flight's recording file when you open the logbook's ML tab; so are the ML summaries of flights since 10/14/2026 that lost theirs this way. This needs the flight's file to still be in the flights folder. A rebuilt summary has no advisory count, and its duration runs from the first to the last row of the file, gaps included.

**Stratux at home (diagnosing a problem):** to use a Stratux on the home WiFi (for example the backup unit), open **MORE → Configuration → Stratux**, check **Use the home Stratux (until FlyTab restarts)** and tap **SAVE CONFIGURATION**. Both Stratux addresses must be an IP address or host name (optionally with :port); anything else is refused with a message and nothing is saved. FlyTab connects to the **Home Stratux IP** (prefilled `192.168.1.212`) instead of the **Stratux IP**, and an amber **HOME STX** badge shows in the status bar. It is off again every time FlyTab starts, so the in-flight Stratux IP (`192.168.10.1`) is always the default. If it is left on and the home Stratux itself sends nothing for 15 seconds while the Stratux IP answers (in the aircraft — even with GPS and traffic arriving), FlyTab switches to the Stratux IP and the badge reads **HOME STX OFF → 10.1**. A Stratux at home can report 80–300 kt standing still, which used to start "flights" in the logbook: with **Don't record on the home Stratux** (on), no flight recording, weather log or logbook entry is made while **Use the home Stratux** is on and FlyTab is connected to the Home Stratux IP, and the diagnostic log says *"Not recording: connected to the home Stratux"*. An engine running (fresh RPM 500 or more) is always recorded.

**Currency tab** (Logbook → **Currency**): landing currency over the last 90 days, IFR currency and flight review. IFR currency follows 14 CFR 61.57 by calendar months, from the entries in the logbook: six approaches and one hold logged since the 1st of the month six months back (the *Approaches* and *Holds* rows show the counts and that date). **IFR Current Through** is the last day of the sixth month after the month of your 6th-most-recent approach or your most recent hold, whichever is earlier; an entry with its IPC field set gives six calendar months from the IPC's month (the tablet's entry form has no IPC field, so an IPC comes from an entry synced from flywhere.app). When that date passes you are **NOT CURRENT** and may not fly IFR as pilot in command; for six more months the status also reads **GRACE PERIOD**, meaning you can still regain currency with a safety pilot or a simulator instead of an IPC (*Lapsed After* and *Regain Without IPC By* give the dates). After that it reads **IPC REQUIRED**: approaches and holds logged after that date do not count until an IPC is logged, and their rows read **NEEDS IPC**. **NOT ESTABLISHED** means the logbook has no approaches with a hold, and no IPC, to start from. An imported approach written with a count of 0 (`0;ILS…`) counts as none. Currency goes by your local date. A flight recorded on the tablet is dated with the local date of its departure (its out time stays in Zulu, so 7:30 pm Central on January 31 reads January 31, 01:30Z), and a new entry's date defaults to the local date. Flights recorded before v13.57 were stored with the UTC date (that flight as February 1); on this tablet they still count on the local date of their departure as long as their date and out time are the ones recorded. Flights recorded on this tablet are listed in the order they took off, whichever way their date is stored. If you change an entry's date to a different day, that date is the one used. An older entry not recorded on this tablet (recorded on another tablet, or pulled back after the app's data was cleared) counts on its stored UTC date: an evening flight on the last day of a month then counts in the next month, so check the date of such a flight and correct it to the local date. **BFR Expires** (14 CFR 61.56(c)) is the last day of the 24th calendar month after the month of your last flight review: a review on January 15, 2025 is good through January 31, 2027, and that last day is still CURRENT. The review is the newest logbook entry with its Flight Review field set. The tablet's entry form has no such field, so it comes from an entry edited on flywhere.app or imported from ForeFlight, where a value of FALSE, 0, no, N/A, none or - is not a review (the same goes for the IPC field). Other things that can stand in for a flight review, such as a checkride (61.56(d), (e) and (g)), are not counted.

**Oil tab** (Logbook → **Oil**): oil changes and oil added. Tap **+ OIL** to log one. The tablet keeps the whole oil log, so the tab shows it offline and in flight. With internet, opening the tab sends what you logged on the tablet to flywhere.app and brings down what was entered there; an entry you delete on the tablet is deleted on flywhere.app at the next update. Nothing on the tablet is removed by an update: an entry deleted on flywhere.app stays on the tablet until you delete it there too (**DEL**). When the log could not be updated, an amber line above it says why (*Offline*, or the error) and when it was last updated, and how many entries have not been sent yet. An entry made on the tablet before v13.25 that is identical in every field to one on flywhere.app (typed on both) is shown once and not sent again; one that differs in any detail is sent, so you may see both and can delete the one you don't want. (Until flywhere.app was fixed in November 2026 the tablet could not reach its oil log at all: the tab showed only entries made on the tablet, and they never reached flywhere.app.)

### Flight Data

**MORE → Flight Data** opens the flight list, laid out for landscape: a trend panel at the top and a table of the recorded flights under it. Nothing is read until you open the page, and leaving it stops everything it was doing. This page is a ground tool: it uses smaller, lighter type and smaller buttons than the cockpit pages.

**Trend panel.** *CHT in cruise, compared with normal* shows one dot per cylinder per flight at the flight's date (Cyl 1 blue, Cyl 2 orange, Cyl 3 teal, Cyl 4 pink; the four dots of one flight sit side by side so they don't cover each other). A dot's height is how much hotter (above the black 0 line) or cooler (below it) that cylinder ran in cruise than this engine usually runs at the same manifold pressure, RPM, fuel flow, altitude, carb temperature and speed, and the Pi's LEAN / PEAK / RICH mixture state. FlyTab learns that "normal" from your own recorded flights. The vertical scale is ±30 °F, widened when a flight falls outside it. Flights with less than a minute of cruise are left out. **CHT | EGT** switches between the two. Each maintenance log entry is a thin vertical line with its text at the top, so a step in the dots can be matched to the work done (labels that would overlap are stepped down a row). Tap a dot to open that flight. FlyTab needs at least 10 flights that left the ground before it can learn normal; until then the panel says *Not enough flights yet to learn normal (N of 10)*. If it can't learn normal, because the flights don't vary enough (or the Pi never reported one of LEAN, PEAK or RICH) or the tablet's storage for it isn't available, it says *Couldn't learn normal from these flights*, and the table still works.

**Learning normal.** The first time, FlyTab reads every recording once and keeps a small summary of each on the tablet; the table header says *Learning normal: 42 of 153* meanwhile, and the list fills in as it goes. Later visits read only new or changed recordings. Leaving the page or opening a flight stops the reading; it carries on the next time you open the list.

**Table.** **Date** (*7 Dec Mon*; the year only when it isn't this year), **Route** (*KLKR → KLKR*, from the file name; *No route in file name* for a recording named by its start time), **Duration** (h:mm; *—* until the recording has been read) and **Marks**: how many stretches of the flight FlyTab marked for attention (a cylinder far from its normal, one cylinder far from the other three, or an engine limit exceeded, each held for at least 2 minutes), or *Ground run* for a recording that never reached 60 kt. A greyed count was made with an older normal and is being recounted. Tap **Date**, **Route** or **Duration** to sort by it (Date, newest first, is the default; flights on the same day are sorted by their start time, in the same direction), and tap it again to reverse; the sort is remembered. Tap a row to chart that flight. Engine ML score logs, old traffic logs, Savvy exports (files ending in *_savvy.csv*) and the flight still being recorded are not listed (open it after it ends), and a recording saved twice is listed once. A recording with no engine data (one that holds only GPS rows, or only the header line) is not listed either: a line under the table says how many, e.g. *3 recordings have no engine data (not shown)*. Any other file that can't be read is listed with *Couldn't read file*, once for a file and its copy (same size and date).

**Maintenance log** (title bar): add, edit or delete dated notes of up to 80 characters, e.g. *Oil change*; tap **Done** to go back. They appear as lines on the trend. The log starts with the engine work already recorded for N194JT.

You can also open the flight of a logbook entry: edit the entry and tap **PLOT ENGINE DATA** (shown only when the entry has a recording file).

**One flight: title bar.** **‹ Flights** goes back to the list. Next to it are the route (*KLKR → KORL*; a recording named by its start time shows its date as the title instead), the date (*22 Oct 2026*), the Zulu start and end times (*14:02–16:31Z*) and the duration (*2:29*). On the right: **− | + | Whole flight** (zoom out, zoom in, show the whole flight), **Edit charts** and ✕.

**Overview strip.** Under the title bar a grey strip shows the whole flight: the flight phases as grey bands named in plain words (*Taxi out*, *Run-up*, *Climb*, *Cruise*, …; a phase shorter than 3 minutes is folded into its longer neighbour), the altitude profile, the start and end times, and a small tick at each recorded event (such as a run-up mark). Each stretch marked for attention is an amber ⚠ with a short text (for example *CHT 3 22° above the others*, *CHT 1 caution*); the marks appear a moment after the strip, and until FlyTab has learned normal only engine-limit marks are shown. Engine-limit marks cover the whole flight at power (above 70 kt and 1800 RPM), whatever the other readings do: a missing carb temperature, a fuel-flow dropout or a dead probe on another cylinder does not hide them. Marks that are close together on the strip show as one ⚠ with the text of the most serious one (an engine limit in the red first, then a caution, then a cylinder far from its normal, then one far from the other three) and *+N* for the others, e.g. *CHT 2 danger +2*. A text that would run into the next ⚠ is shortened or left out. The part of the flight shown in the charts is a black frame, and the rest of the strip is veiled. Tap a ⚠ to show the whole of its marks plus 5 minutes either side, drag the frame to move along the flight, or tap anywhere else on the strip to centre the frame there; the charts follow.

**Charts.** Up to 4 charts are stacked under the strip, laid out for landscape, and all share one time scale (Zulu; the time labels are under the bottom chart only). The first chart starts with CHT 1-4 and the second with EGT 1-4. Each chart has a one-line header: its name (*CHT °F* or *EGT °F* for a chart with CHTs or EGTs, also when it holds other readings too; *Power* for a chart with MP or RPM, *Flight* for one with altitude or ground speed; any other chart is named after its readings), then a key for each reading (its line colour and its name; *Cyl 1*-*Cyl 4* on a *CHT °F* or *EGT °F* chart), and on a chart with CHTs or EGTs the **Actual | vs normal** switch. Readings are named in plain words: *Altitude* (ft), *Ground speed* (kt), *% power*, *Fuel flow* (gph), *Oil temp*, *Oil pressure* (psi), *Carb temp*, *RPM*, *MP* (inHg); any other reading shows its column name from the file. The same names are used in the keys, in Edit charts and in the list of readings to add. Run-up and magneto marks recorded in the flight (the buttons on the engine page) are drawn on every chart as a dashed vertical line, labelled at the top of the first chart: **RUN-UP**, **RUN-UP END**, **L**, **R** and **BOTH** (another recorded event shows its own text, cut to 12 characters); a label that would run into the previous one is left out, its line stays. Every line is solid. A reading the file doesn't have (an older recording) is skipped.

**Reading values.** Tap a chart: a vertical line marks that moment on every chart, and every key reads the name, the value there and its unit (*MP 22.0 inHg*, *Cyl 3 380 °F*); a reading on the right axis ends with *, right* (*RPM 2,380 rpm, right*). Before the first tap the keys show the names only (*RPM, right* on the right axis), and **Whole flight** clears the line. The keys always show the value as recorded, even where the line is averaged; a reading that was blank at that second shows **—**.

**Actual | vs normal.** *vs normal* draws each CHT and EGT on that chart as its difference from this engine's normal (the reading minus what FlyTab expects at the same manifold pressure, RPM, fuel flow, altitude, carb temperature and speed, and the Pi's LEAN / PEAK / RICH mixture state, both averaged over the last 60 seconds), with a black 0 line; the key reads, for example, *Cyl 3 +14°*. Where there is no normal (taxi, run-up, below 70 kt or 1800 RPM, about the first 30 seconds after that, or a recording without carb temperature or the mixture state) the line has a gap and the key says *no normal here*. Each such stretch of 30 seconds or more is a light grey band across that chart, with its reason at the top left when it fits (a reason that doesn't fit is shortened with *…* or left out): *On the ground or low power* (70 kt or slower, or 1800 RPM or less); otherwise the first of *No normal: GPS speed missing* (above 1800 RPM with no GPS speed, for example a Stratux dropout), *No normal: fuel flow reads 0*, *No normal: MP missing*, *No normal: carb temp missing*, *No normal: GPS glitch* (an altitude jump the GPS took back within 15 seconds) or *No normal: mixture state missing* that holds at the middle of the stretch; otherwise *No normal: averages filling* (the 60-second and 5-minute averages behind the normal are filling again, for example after a dropout). A stretch that is partly on the ground and partly in the air gets a band for each part. On a *CHT °F* or *EGT °F* chart that also holds other readings, *vs normal* hides those readings and the header says so, e.g. *% power hidden in vs normal*; *Actual* shows them again. On a chart with both CHTs and EGTs, the other readings stay as recorded. Once FlyTab has learned normal, CHT and EGT charts open in *vs normal*; before that the switch is greyed and the charts show the actual temperatures (on a flight opened from the logbook the switch comes on a moment after the charts appear). Your choice for each chart is remembered.

**Lines.** The *Actual* lines are a 30-second average by default, which takes the jitter out of the recorded values (about the first 15 seconds of the recording, and of the recording after a gap, are left blank). **Raw** in Edit charts draws every recorded value instead.

**Marked stretches.** Each stretch marked for attention (the ⚠ marks on the strip) is shaded light amber across every chart, so you can see what the engine and the aircraft were doing at the time.

**Edit charts** turns every chart header into its editing controls: each reading is a coloured chip (tap it to remove that reading), **+** after **Left:** or **Right:** adds a reading on that axis (any reading, no limit), and ✕ at the end removes the chart. The title bar then shows **Raw | 30 s average** for the lines and **+ Add chart** (up to 4 charts). Tap **Done** to go back to the keys. Your charts, readings and choices are remembered for the next time you open the page.

**Zoom.** Zoom with **+** and **−** or by pinching a chart with two fingers (the smallest span is 30 seconds), drag a chart to pan, and **Whole flight** shows the whole flight. All charts share the same zoom. Zooming and panning change only the time scale: each chart's vertical scales stay fixed to the whole flight's range of its readings (a *vs normal* scale always includes 0), so a stretch can be compared by eye with the rest of the flight.

**Map | Engine (replay the flight on the map).** In the title bar of an open flight, **Map** and **Engine** switch between the engine charts and the same flight replayed on the FlyTab map. Tap **Map** and the page steps aside: the map shows the flight's track with a **REPLAY** marker, and a playback bar appears. The replay starts at the cursor if you have tapped a chart, otherwise at the first moment with a GPS position. Use **Play** and the speed buttons **1×**, **4×**, **16×** and **60×** (FlyTab remembers your choice), or drag the slider to any moment; the bar shows, on one line under the controls, the Zulu time, altitude, ground speed, RPM, MP, fuel flow, % power and the mixture at that moment, then all four CHTs and all four EGTs (each cylinder's number carries its chart colour; the hottest CHT and the hottest EGT are in bold; a reading the recording lacks shows **—**; in portrait the line wraps). The mixture is **LOP**, **ROP** or **PEAK** as the engine monitor recorded it each second: the Pi's estimate from fuel flow against the flow expected at best power and best economy for that MP and RPM, not a measured EGT peak. It is blank where the recording has none (older recordings). Where the recording has no GPS position, the marker turns grey and the bar says **No GPS position**. If you drag the map, the replay stops following the marker and **Follow replay** appears next to the slider; tap it to centre on the marker again. Tap **Engine** on the bar to go back to the charts: the cursor sits at the replay's moment, and the charts re-centre on it if it was outside the view. Tap **Map** again and the replay picks up at the cursor, paused (after **Whole flight**, when there is no cursor, it picks up where the replay was). The replay is only a drawing on the map. It does not use or change any live data.

**Recorded traffic and weather on the replay.** During a replay the map shows the traffic, ADS-B radar and METAR dots recorded on that flight, at the replay's moment. Today's traffic, radar (with the radar loop controls), lightning, storm build-ups (**CB Building**), **CB / TCU Reports**, METAR dots and labels (**Flight Category**, **Ceiling / Sky**, **Visibility**, **Surface Wind**, **Temp / Dew**), **Category Areas** and **Convective Intelligence** rings, badges and status line are hidden until the replay ends; your layer settings do not change. Two switches on the playback bar turn them on and off: **TRAFFIC** (the recorded traffic) and **WEATHER** (the recorded radar and METAR dots). Both are on unless you turned them off; FlyTab remembers your choice for the next replay. While the flight's recorded files are still loading, a switch shows **…** (for example *TRAFFIC …*). **NONE** means nothing was recorded for it on that flight (or the file could not be read), and the switch cannot be turned on. If a flight's weather or traffic file kept its start-time name (for example `20260607_1430Z_weather.ndjson`, when the rename at engine-off did not happen), the replay finds it by the flight's start time: a file started from 3 minutes before to 30 seconds after the flight's first recorded moment. Two engine runs started within 3 minutes of each other can be mixed up. **PART** means only the first part of the file could be read (it was too large, or reading it stalled): the replay shows what was read. Tap an airport to see the METAR in effect at that moment (RECORDED); TAFs are not recorded. The WX tab then says *RECORDED · METAR in effect at 19:42Z* above the METAR, with its age at that moment, and moves on to the next report as the replay passes it; *No METAR from KLKR received by 19:42Z on this flight.* when none had been received by then, and *Recorded weather is loading…* until the recorded files have loaded. *No recorded weather for this flight.* when no weather file was recorded for the flight or it could not be read (**WEATHER NONE**). While the playback bar shows, an open airport panel is drawn over the bar's right-hand part; close the panel to reach the controls under it. An airport panel showing recorded weather closes when the replay ends. Today's advisories are hidden too, because they say nothing about the flight's day: SIGMETs, AIRMETs, CWAs, PIREPs, FIS-B NOTAM markers, winds-aloft barbs and TFRs on the map, and off it the **WEATHER ADVISORY** banner, the weather alert banners (CWA, urgent PIREP, NOTAM), the advisory list and the **WX** badge in the status bar. Tapping where one would be opens nothing, and neither the airspace popup nor the airport panel lists TFRs. The airport panel and popups have no **D→ Direct** during a replay, so the replay cannot change your live route. Restricted areas, MOAs and other special use airspace stay on the map, but none is shown active from today's NOTAMs (no **ACT** badge, no solid fill); its popup says *Replay: today's NOTAM status is not shown*. An area active continuously by its published times still says so. Recorded advisories are not replayed. Any open map popup closes when a replay starts and when it ends. Everything comes back when the replay ends.

**Map is not available** when the recording has no GPS position (*No GPS position in this recording*), when the aircraft is flying (*Not available during a flight*), when the engine is running (*Not available with the engine running*: a current engine reading of 500 RPM or more), or for the few seconds after engine shutdown while FlyTab saves the flight it just recorded (*Saving the last flight — try again in a moment*); tap **Map** and the reason is written under the title bar. FlyTab checks the reason again each time you tap it. The replay closes by itself, and Flight Data closes with it, when the engine starts (a current reading of 500 RPM or more, even with no Stratux), when the aircraft's ground speed reaches 10 knots, when a flight recording starts, or when you tap any tab or leave Flight Data. Ground speed from the home Stratux is ignored, unless its Home Stratux IP is the same as the Stratux IP (then it is the aircraft's own Stratux and its speed counts). When the replay closes by itself you are back on the map with **MAP** selected: the logbook (or the flight upload page) behind Flight Data and an open airport panel close too, but a page you opened during the replay without the tab bar (an approach plate, the fuel page) stays open.

Zeros are drawn as recorded (an RPM of 0 is a point on the line). A blank or non-numeric cell leaves a gap, and so does any stretch of more than 5 seconds with no rows (for example an engine monitor dropout): the line stops and starts again, it is never drawn across time when nothing was recorded. Rows whose time is earlier than the row before them (an engine monitor clock that stepped back) are not shown, and a line under the title bar says how many were left out.

### Weather Recording

When a flight is recorded, FlyTab simultaneously logs all FIS-B weather events to a companion file named `YYYYMMDD_HHMMZ_weather.ndjson` (e.g. `20260607_1430Z_weather.ndjson`). The file captures NEXRAD blocks, METARs, PIREPs, SIGMETs, AIRMETs, winds aloft, and NOTAMs received during the flight. At engine-off, the file is renamed to match the engine CSV (e.g. `20260607_KLKR-KFDK_weather.ndjson`). The flight recording itself is renamed the same way (`20260607_KLKR-KFDK.csv`). A second flight on the same route that day gets `_2` (then `_3`, …), so it never overwrites the earlier one (e.g. `20260607_KLKR-KLKR_2.csv`). If the rename can't be confirmed, the recording keeps its start-time name (`20260607_1430Z.csv`); nothing is deleted until the renamed copy has been read back and checked.

This file is available for post-flight review in fly-debrief as a weather replay layer — scrub through the flight to see what weather looked like at each point in time.

**CWA polygons** — Center Weather Advisories issued during the flight appear as orange polygons on the map when the SIGMETs/AIRMETs overlay is enabled.

**MORE → Flight Upload** syncs entries to the cloud. FlyTab's text fields don't use the tablet's password manager (LastPass) — its pop-up took the keyboard away while typing — so type the SFTP password once and tick **Save password on device (encrypted)**. The weather log (FIS-B weather, including NEXRAD radar) is uploaded with each flight, next to the flight CSV and traffic log, and **Upload All Pending** also sends the weather and traffic logs of earlier flights once, if they are still on the tablet. That includes a log with no matching flight file, one that kept its start-time name (e.g. `20260607_1430Z_weather.ndjson`) because FlyTab restarted mid-flight or the rename failed. The recording in progress (its flight file and logs) waits until the flight ends. If a log can't be sent, a message says so; the reason is in the diagnostic log.

**Airport notes** (MY NOTES, at the bottom of an airport's INFO tab) go with **Upload All Pending**, and after a single flight upload: every note that is new or changed since it was last sent is copied to a **notes** folder inside the upload folder on the home machine (`<remote path>/notes/SC76.txt`). A changed note replaces the home copy, so edit notes on the tablet, not at home. Deleting a note on the tablet does **not** delete the home copy. If a note can't be sent the message says how many failed (the reason is in the diagnostic log) and it is tried again next time; if the tablet's notes folder can't be read (storage permission), the message says *notes could not be checked*.

**Server key check (Flight Upload and the SFTP app update):** the first time FlyTab connects to the SFTP server it stops before sending the password or any file and shows *"First connection to <host>. Server key fingerprint: SHA256:… (ED25519)."* On the server, run the `ssh-keygen -lf /etc/ssh/ssh_host_…_key.pub` command it shows: if the SHA256 text is identical, tap **Trust** and the upload carries on; if not, tap **Cancel** and nothing is sent. After that the key is checked on every connection. If the server ever presents a different key, FlyTab refuses: *"Server key for <host> has CHANGED — possible interception. Upload stopped."* There is no Trust button then. That is what it looks like when another device on the network pretends to be your server. If you know the server key changed on purpose (the server was reinstalled or replaced), open **MORE → Configuration → Flight Upload (SFTP)**, tap **Forget server key** (it forgets the key for the saved host and port), confirm, and check the new fingerprint on the next upload. If the saved server keys can't be read, uploads and updates stop with *"Server key store damaged — forget the server key in Configuration → Flight Upload to reset"*; **Forget server key** resets it. The saved server keys are not included in Android backups or device transfers.

**App update over SFTP:** before the Android installer opens, FlyTab checks the downloaded APK is FlyTab, signed with the same key as the installed app, and newer than it. If not, it shows *"Update refused: …"* with the reason, and the downloaded file is deleted. Installing an **older** FlyTab over a newer one by hand (sideloading) can leave the NASR data (airports, airspace, remarks) unavailable in that older version: the newer one upgraded the tablet's database and older versions can't open it, so **Force reimport** does not help there. Install the newer version again. (**MORE → Reset NASR Data** in the older version also gets NASR back, but it deletes that whole database, including documents you imported into the document library.) FlyTab v12.58 and later open a newer database as it is instead of failing.

---

## GPS and Connectivity

FlyTab receives GPS from Stratux, not from the tablet's internal GPS. The Stratux provides WAAS-quality position (3D DGPS) when the antenna is properly sited.

**GPS badge states:**
- **GPS** (green) — 3D fix from Stratux (*3D GPS* or *3D GPS + SBAS* on the Stratux status page)
- **DEAD RECKONING** — Stratux is estimating position, not fixing it; own-ship is hidden
- Tap the badge for the GPS detail panel (see *Position banner* / *GPS detail panel* above)
- **GPS STALE** — Position has stopped arriving from Stratux (link dropout). Own-ship is held dimmed at its last fix for up to 15 seconds after that fix, then hidden
- **SIM** — Using simulated GPS (developer mode)
- **GPS** (red/absent) — No fix; Stratux may not be connected

If Stratux is not found within about 30 seconds of launch, a banner appears: "SIM MODE — not connected to Stratux." The map will not track position in this state. Verify the tablet is on the Stratux Wi-Fi network (192.168.10.1).

**Network badge** shows which network FlyTab can reach: **FLT** when Stratux answers (shown on the Stratux Wi-Fi even though it has no internet), **HOME** for the home server, **NET** for internet only, **OFFL** for none. It drops out of FLT only after Stratux has failed to answer for 30–45 seconds. The badge is informational — the Stratux and engine connections stay up and reconnect on their own regardless of what it shows. Many features work offline (charts, NASR data, saved plans). Weather briefing and internet NEXRAD require internet.

---

## Pre-Flight Workflow

**At home (day before or morning of flight):**

1. Connect to home Wi-Fi with home server running.
2. Launch FlyTab — it will auto-download any updated NASR data.
3. **MORE → Plan on flywhere.app** — build the route.
4. **MORE → Load Plan** — import the route.
5. **LAYERS → Cache Route Area** — download tiles for the route corridor.
6. **MORE → Weather Briefing** — review METARs, TAFs, G-AIRMETs, NOTAMs.
7. **MORE → Fuel Entry** — set fuel quantities if you know them.

The pre-flight check's **Weather** row shows how old the cached METAR is at your departure and destination, from the **Weather Cache** section of the Data & Maps page (MORE → Data Status). That cache fills on its own from FIS-B, and on WiFi for the area the moving map is showing while airports are drawn on it — if it says *no METAR cached* for an airport, pan the map over that airport once. Example: *KLKR 12m · KCLT 1h05m — check before departure*. Under 1 hour is **FRESH**, 1 to 3 hours is a caution, and older is **STALE** (red). An airport with no METAR cached is a caution. An airport with no weather station of its own (no AWOS, ASOS, ATIS or tower in the FAA airport data, e.g. *K9A9 no weather station*) is also a caution: get its weather from a nearby station. Cached weather older than 30 hours (the longest a TAF is valid) is removed when FlyTab starts and every hour after.

**At the airport:**

1. Power on Stratux, wait for GPS lock (status bar GPS turns green).
2. Pi engine monitor powers on with the avionics. The ENG tab shows data once running.
3. Verify FIS-B is receiving: FIS-B badge turns green once you're in range of a ground station. This typically happens on the ground at most airports.
4. **CHK** tab → Normal → Preflight.
5. Confirm route is loaded and DEST shows the destination.

---

## In-Flight Workflow

**Departure:**
- Switch to auto-pan (⊙ button) if not already active.
- **LAYERS → Weather → NEXRAD** on if convective weather is a concern.
- Nav strip shows GS, ALT, and ETE to first waypoint automatically.

**En route:**
- For convective weather: enable **CB Building** when radar is active. Polygons appear within seconds on internet tiles; within 2.5 minutes on FIS-B.
- Enable **PIREPs** for FIS-B pilot reports above/below your altitude.
- Tap the radar slider to check storm motion history.
- Tap any traffic target for full detail; close the popup with the CLOSE button.

**Approach:**
- **CLR tab → APCH** — fill in approach briefing fields from ATIS.
- **APT tab** — tap destination airport for approach plate.
- **MORE → Approach Charts** for full georeferenced plate overlay.
- The nav strip NEXT field updates automatically to each fix as you cross it.

**Post-flight:**
- Flight recording stops automatically when engine data ceases.
- **MORE → Logbook** — review and edit the auto-generated entry.
- **MORE → Flight Upload** to sync.
- **MORE → Flight Upload** to sync the track to the cloud.

---

## Troubleshooting

**Map shows no position:**
Stratux is not connected. Check that the tablet Wi-Fi is on the Stratux network (not home Wi-Fi). The SIM banner will be visible.

**No NEXRAD data (FIS-B):**
You need to be within range of a UAT ground station. Tap the FIS-B badge in the status bar for last-received ages. FIS-B status badge green = connected. Internet NEXRAD is the fallback when FIS-B is not available.

**CB Building shows no polygons:**
The feature requires the NEXRAD / FIS-B radar overlay to be enabled first. The internet mode also requires internet connectivity. If there are no growing cells in the viewport, no polygons appear — that is correct behavior, not a failure.

**Engine data not showing:**
Check that the Pi is powered and the tablet is on the same network segment. Pi usually assigned to 192.168.1.x. More → Data Status shows the last-connected time for the engine monitor.

**Tiles are missing / grey squares:**
Charts for this area are not downloaded. Either download the region (LAYERS → Base Chart → Region Download) or use the Vector base layer, which requires no tile data.

**FAA data badge is red (NASR / CIFP / PLATES / A/FD EXP or ??):**
That FAA data on the tablet has expired or was never synced. On home Wi-Fi with the home server running, open **MORE → Data Status** and tap **Sync All Outdated** (NASR also refreshes on its own when FlyTab restarts on home Wi-Fi). If the server doesn't have the new cycle yet, the sync step says so. The day before a cycle change, the pre-flight check's **FAA Data** row says *New FAA cycle at 05:01 tomorrow (0901Z) — sync on home WiFi before flying* (04:01 in winter; "today" after midnight on the cycle date). The home server builds the new cycle in the week before and switches to it at its 05:05 run after the 0901Z changeover (05:05 local; in winter about an hour after the 04:01 changeover), so the sync works from then.

**Screen off or another app in front:** FlyTab keeps running: engine alerts are checked, the flight is recorded and traffic is tracked. (Before v11.19, Android's WebView stopped FlyTab about 30–40 seconds after it left the screen.) To save work it stops re-centring the map and redrawing traffic while it's off screen, and catches up when you come back. It keeps the tablet's CPU awake to do this, so close FlyTab with the back button when you're done flying.

**"FlyTab wasn't running for N min":** if anything still stops FlyTab, it tells you when it gets going again, for example *"FlyTab wasn't running for 4 min (12:13–12:17). Engine alerts and the flight recording were off."* The message is also in the diagnostic log. FlyTab only reports gaps of 15 seconds or more.

**FlyTab restarted or closed on its own:**
FlyTab's screen runs in Android's WebView ("display engine"). If the WebView crashes, FlyTab restarts itself in a few seconds when it's on screen. A toast gives the time, and the flight recording carries on. If FlyTab was in the background or the screen was off, it closes instead (Android doesn't let it reopen itself) and posts a **"FlyTab closed — engine monitoring and recording are off — tap to restart"** notification with sound: tap it, or FlyTab, to start again. After two restarts within 5 minutes it stops restarting itself, so it can't loop, and posts the same notification. Notifications need permission: FlyTab asks once at startup (Android 13 and later); if you said no, allow them in Android Settings → Apps → FlyTab → Notifications. Each event is in the diagnostic log (long-press the version badge). WebView updates itself through the Play Store, separately from FlyTab; on 2026-10-14 version 155.0.8059.43 crashed in flight the day after it installed.

**App is very slow after a long route import:**
The NASR import writes ~100,000 records to IndexedDB. If this happens during startup, wait for the progress bar to complete. Force-stopping during import can leave the database in a locked state; force-stop and relaunch to recover.

---

## Quick Reference — Common Tasks

| Task | How |
|---|---|
| Switch base chart | LAYERS → Base Chart section |
| Enable weather radar | LAYERS → Weather → NEXRAD / FIS-B |
| See CB building polygons | LAYERS → Weather → CB Building (radar must be on) |
| See METAR dots | LAYERS → Weather → Flight Category |
| Download tiles offline | LAYERS → Region Download |
| Add airport to route | Tap airport on map → Add to Route |
| Direct-to an airport | Tap airport on map → → (corner button) |
| Start approach briefing | CLR tab → APCH |
| Open approach plate | APT tab → tap airport → Approaches |
| Check engine trends | ENG tab |
| Log fuel stop | MORE → Fuel Entry |
| Vne (true-airspeed limit) and Va at this altitude | Tap the **Vne / Va pill** under the engine box → enter altimeter, altitude and OAT °F |
| Export / sync GPS track | MORE → Flight Upload |
| Read the FAA's remarks for an airport | Tap airport → **INFO** tab → scroll to **FAA REMARKS** (tap **Contacts** / **FAA admin** to open those) |
| Write your own notes for an airport | Tap airport → **INFO** tab → scroll to **MY NOTES** (saved automatically) |
| Show / hide the engine-out glide block | Tap airport → **ENGINE OUT** button at the right of the nav row |
| Check NOTAM for airport | MORE → Weather Briefing → NOTAMs |
| Reload airport database | MORE → Reset NASR Data |

---

*FlyTab is built for N194JT. Some performance values, power settings, and engine thresholds in the Engine ML model are specific to the Lycoming O-360-A1A on this airframe.*
