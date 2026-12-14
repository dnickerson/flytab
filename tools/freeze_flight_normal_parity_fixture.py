#!/usr/bin/env python3
"""Freeze the flight-normal numpy parity fixtures.

An independent numpy reference for FlightNormal (web/cockpit/flight-normal.js) and
FlightPlotsData.parseCsv / trailingMean (web/cockpit/flight-plots-data.js), written
from the definitions in the plan (docs/superpowers/plans/2026-12-13-flight-data-attention.md,
Tasks 2-4, and Task 12 / ruling R19 for the mixture-state terms), not by translating the JS.

    python3 -I tools/freeze_flight_normal_parity_fixture.py <recordings dir>

<recordings dir> holds Dana's own FlyTab recordings (YYYYMMDD_*.csv, pulled from the
tablet's /flights/). Everything this tool writes is real flight data and stays local: the
fixtures directory is git-ignored (ruling R17) and must never be committed or sent to an
outside service. Without it, tests/flight-normal-parity/parity.test.js skips and says so.

The tool cuts four ~30 min excerpts (EXCERPTS below), writes them to
tests/flight-normal-parity/fixtures/<name>.csv (only the columns in KEEP), then re-reads
each excerpt with its own parser, fits one model with np.linalg.lstsq on the stacked
qualifying rows of all four, and writes fixtures/expected.json:

    { tool_sha256, files: { <name>: { n_rows, n, n_cruise, fitted: [[t_ms, out, value], ...] } },
      model: { B: [144], sd: [8], n } }

n_rows is the parsed row count, n the qualifying rows, n_cruise the cruise rows; fitted holds
the first 50 qualifying rows x 8 outputs (value = x . B). B is row-major B[term*8 + out].
tool_sha256 is the sha256 of this file: the JS test fails when the tool changed without a
refreeze. A JS/Python mismatch is fixed in whichever side departs from the definition,
never by editing a fixture.

Definitions implemented (plan Task 2/3, after rulings R4-R9):
- parse: a line is kept when its field count equals the header's and its date (YYYY-MM-DD)
  and Zulu_Time ('h:mm:ss AM|PM' or 'HH:mm:ss') parse; the first row per identical
  date+Zulu_Time string wins; a time more than 12 h before/after the previous kept time is
  shifted by +-24 h; a row not strictly after the previous kept row is dropped. Blank or
  non-numeric cells are NaN; a missing column is all NaN. Times are UTC epoch ms.
- radio-MP filter: p = i-1; when mp[i] - mp[p] >= 1.5, the first j > i with
  mp[j] <= mp[p] + 0.5 must have times[j] - times[p] <= 8000; if every k in [i, j) has
  |rpm[k] - rpm[p]| <= 20 and |ff[k] - ff[p]| <= 0.5, mp[k] = mp[p] for k in [i, j).
- missing readings (R9): MP == 0 and Fuel Flow == 0 are NaN before any filter or average.
- GPS glitch (R8): scan left to right keeping ref = the last finite altitude not masked; row i
  starts a glitch when |alt[i] - ref| > 2000 and some j > i with times[j] - times[i] <= 15000
  has |alt[j] - ref| <= 2000 (the first such j); rows [i, j) are masked and the scan resumes at
  j. In masked rows altitude_ft and speed_kts are NaN (for the means and the speed tests).
- half a window (R7): step = median of the steps between consecutive rows (mean of the middle
  two for an even count), clamped to [1000, 4000] ms (1000 with fewer than 2 rows);
  half(w) = ceil(w / 2 / step).
- trailing mean: mean of the finite values with t in (t_i - W, t_i]; NaN with fewer than
  minCount. "60" = (60000 ms, half(60000)), "300" = (300000 ms, half(300000)), of the input,
  centred and scaled after averaging: m = MP-24, r = (RPM-2400)/100, f = FF-8,
  a = (ALT-6000)/1000, c = (CARB-50)/10, s = (SPD-140)/10.
- mixture state (R19): the Operating_Condition cell, trimmed. lean = 1 on 'LEAN', 0 on 'PEAK' or
  'RICH'; rich = 1 on 'RICH', 0 on 'LEAN' or 'PEAK'; any other cell (blank, other text, or no
  column at all) is NaN in both, like MP 0. ln60 / rc60 are their 60 s trailing means, NOT
  centred, scaled or squared.
- 18 terms: 1, m60, r60, f60, a60, c60, s60, m300, f300, s300, then squares of terms 1-6,
  then ln60, rc60.
- qualifying: speed_kts > 70 (NaN in GPS-glitch rows), raw RPM > 1800, all 18 terms finite,
  all 8 outputs finite and non-zero. cruise: qualifying, speed > 100, 2200 <= raw RPM <= 2500, and
  max - min of the glitch-filtered altitude (finite cells) over (t - 120 s, t] < 300 ft.
- fit: least squares of Y (8 outputs, raw degF) on the 18 terms; sd = sqrt(RSS / (n - 18)).
"""
import hashlib
import json
import math
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

TOOL_PATH = Path(__file__).resolve()
OUT_DIR = TOOL_PATH.parent.parent / 'tests/flight-normal-parity/fixtures'

INPUTS = ['MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts']
OUTPUTS = ['CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4']
KEEP = ['Zulu_Time', 'date', 'MP', 'RPM', 'Fuel Flow', 'altitude_ft', 'Carb Temp', 'speed_kts',
        'CHT 1', 'CHT 2', 'CHT 3', 'CHT 4', 'EGT 1', 'EGT 2', 'EGT 3', 'EGT 4',
        'Oil Temp', 'Oil Pressure', 'event', 'ml_phase', 'Operating_Condition']
N_TERMS = 18
N_OUT = 8
N_FITTED_ROWS = 50

# name -> (source recording, first Zulu kept "HH:MM:SS", last Zulu kept "HH:MM:SS").
# Each window is 30 min of recording (~1,800 CSV lines) with climb and cruise, none crosses 00:00Z.
EXCERPTS = {
    # March 2026: takeoff 16:48:48, climb to 4,700 ft, cruise, descent; one in-flight radio spike 17:09:15.
    '20260322_KCQW-KLKR': ('20260322_KCQW-KLKR.csv', '16:45:00', '17:15:00'),
    # Altitude glitch: GPS dropout 14:10:31-14:10:37 (altitude and speed 0); climb from 4,600 ft
    # to 8,000 ft, then cruise through 14:07. Radio spikes 13:46:19, 13:57:49, 13:58:09.
    '20261022_KLKR-KORL': ('20261022_KLKR-KORL.csv', '13:42:00', '14:12:00'),
    # Radio-key MP spikes (the Task 2 rule changes MP at 14:58:17, 14:58:36, 15:07:30, 15:15:08);
    # takeoff 14:55:26, climb to 3,300 ft, cruise.
    '20261007_KLKR-KLKR': ('20261007_KLKR-KLKR.csv', '14:52:00', '15:22:00'),
    # December 2026, 1 Hz recording with the event column: takeoff 20:49:28, climb, cruise.
    '20261203_KLKR-KLKR_2': ('20261203_KLKR-KLKR_2.csv', '20:46:00', '21:16:00'),
}

DATE_RE = re.compile(r'^(\d{4})-(\d{2})-(\d{2})$')
TIME12_RE = re.compile(r'^(\d{1,2}):(\d{2}):(\d{2}) ?(AM|PM)$')
TIME24_RE = re.compile(r'^(\d{1,2}):(\d{2}):(\d{2})$')
H12 = 12 * 3600 * 1000
H24 = 24 * 3600 * 1000


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def parse_time(date_s, zulu_s):
    """UTC epoch ms of a date + Zulu_Time cell pair, or None when either does not parse."""
    d = DATE_RE.match(date_s.strip())
    if not d:
        return None
    z = zulu_s.strip()
    m = TIME12_RE.match(z)
    if m:
        h, mi, s = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if not 1 <= h <= 12:
            return None
        h = h % 12 + (12 if m.group(4) == 'PM' else 0)
    else:
        m = TIME24_RE.match(z)
        if not m:
            return None
        h, mi, s = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if h > 23 or mi > 59 or s > 59:
        return None
    try:
        dt = datetime(int(d.group(1)), int(d.group(2)), int(d.group(3)), h, mi, s, tzinfo=timezone.utc)
    except ValueError:
        return None
    return int(round(dt.timestamp() * 1000))


def to_num(cell):
    s = cell.strip()
    if s == '':
        return math.nan
    try:
        v = float(s)
    except ValueError:
        return math.nan
    return v if math.isfinite(v) else math.nan


def parse_csv(text):
    """-> (times: int64[n], cols: {name: float64[n]}, kept raw line fields: [[str]], header)."""
    lines = text.replace('\r', '').split('\n')
    header = lines[0].split(',')
    nf = len(header)
    idx = {name: k for k, name in enumerate(header)}
    if 'date' not in idx or 'Zulu_Time' not in idx:
        return np.zeros(0, dtype=np.int64), {}, [], header
    seen = set()
    times, kept = [], []
    prev = None
    for line in lines[1:]:
        f = line.split(',')
        if len(f) != nf:
            continue
        key = f[idx['date']] + '|' + f[idx['Zulu_Time']]
        if key in seen:
            continue
        seen.add(key)
        t = parse_time(f[idx['date']], f[idx['Zulu_Time']])
        if t is None:
            continue
        if prev is not None:
            if t - prev > H12:
                t -= H24
            elif prev - t > H12:
                t += H24
            if t <= prev:
                continue
        prev = t
        times.append(t)
        kept.append(f)
    n = len(times)
    cols = {}
    for name in INPUTS + OUTPUTS + ['Oil Temp', 'Oil Pressure']:
        if name in idx:
            k = idx[name]
            cols[name] = np.array([to_num(f[k]) for f in kept], dtype=np.float64)
        else:
            cols[name] = np.full(n, np.nan)
    # mixture state (R19): one indicator per state the model uses; PEAK is the 0/0 baseline
    states = [f[idx['Operating_Condition']].strip() for f in kept] if 'Operating_Condition' in idx else [''] * n
    def indicator(want):
        return np.array([1.0 if s == want else 0.0 if s in ('LEAN', 'PEAK', 'RICH') else math.nan
                         for s in states], dtype=np.float64)
    cols['state_lean'] = indicator('LEAN')
    cols['state_rich'] = indicator('RICH')
    return np.array(times, dtype=np.int64), cols, kept, header


def radio_filter(t, mp, rpm, ff):
    out = mp.copy()
    n = len(mp)
    for i in range(1, n):
        p = i - 1
        if not (mp[i] - mp[p] >= 1.5):
            continue
        j = None
        for k in range(i + 1, n):
            if mp[k] <= mp[p] + 0.5:
                j = k
                break
        if j is None or t[j] - t[p] > 8000:
            continue
        flat = all(abs(rpm[k] - rpm[p]) <= 20 and abs(ff[k] - ff[p]) <= 0.5 for k in range(i, j))
        if flat:
            out[i:j] = mp[p]
    return out


def gps_glitch_mask(t, alt):
    n = len(alt)
    mask = np.zeros(n, dtype=bool)
    ref = math.nan
    i = 0
    while i < n:
        a = alt[i]
        if math.isfinite(a):
            j = None
            if math.isfinite(ref) and abs(a - ref) > 2000:
                k = i + 1
                while k < n and t[k] - t[i] <= 15000:
                    if abs(alt[k] - ref) <= 2000:
                        j = k
                        break
                    k += 1
            if j is not None:
                mask[i:j] = True
                i = j          # resume at j: row j is read as a normal row
                continue
            ref = a
        i += 1
    return mask


def row_step_ms(t):
    if len(t) < 2:
        return 1000.0
    return float(min(4000.0, max(1000.0, np.median(np.diff(t).astype(np.float64)))))


def half_window(step_ms, window_ms):
    return math.ceil(window_ms / 2 / step_ms)


def trailing_mean(t, col, window_ms, min_count):
    n = len(col)
    out = np.full(n, np.nan)
    lo = np.searchsorted(t, t - window_ms, side='right')   # first index with t > t_i - W
    for i in range(n):
        w = col[lo[i]:i + 1]
        w = w[np.isfinite(w)]
        if len(w) >= min_count:
            out[i] = math.fsum(w) / len(w)
    return out


def rows(t, cols):
    zero_nan = lambda c: np.where(c == 0, np.nan, c)
    mp_in, ff = zero_nan(cols['MP']), zero_nan(cols['Fuel Flow'])
    mp = radio_filter(t, mp_in, cols['RPM'], ff)
    glitch = gps_glitch_mask(t, cols['altitude_ft'])
    alt = np.where(glitch, np.nan, cols['altitude_ft'])
    spd = np.where(glitch, np.nan, cols['speed_kts'])
    step = row_step_ms(t)
    half = {60000: half_window(step, 60000), 300000: half_window(step, 300000)}
    raw = {'MP': mp, 'RPM': cols['RPM'], 'Fuel Flow': ff,
           'altitude_ft': alt, 'Carb Temp': cols['Carb Temp'], 'speed_kts': spd}
    centre = {'MP': (24.0, 1.0), 'RPM': (2400.0, 100.0), 'Fuel Flow': (8.0, 1.0),
              'altitude_ft': (6000.0, 1000.0), 'Carb Temp': (50.0, 10.0), 'speed_kts': (140.0, 10.0)}
    feat = lambda name, w: (trailing_mean(t, raw[name], w, half[w]) - centre[name][0]) / centre[name][1]
    n = len(t)
    X = np.empty((n, N_TERMS))
    X[:, 0] = 1.0
    for k, name in enumerate(INPUTS):
        X[:, 1 + k] = feat(name, 60000)
    for k, name in enumerate(['MP', 'Fuel Flow', 'speed_kts']):
        X[:, 7 + k] = feat(name, 300000)
    for k in range(6):
        X[:, 10 + k] = X[:, 1 + k] ** 2
    X[:, 16] = trailing_mean(t, cols['state_lean'], 60000, half[60000])
    X[:, 17] = trailing_mean(t, cols['state_rich'], 60000, half[60000])
    Y = np.column_stack([cols[o] for o in OUTPUTS])
    rpm = cols['RPM']
    q = (spd > 70) & (rpm > 1800) & np.all(np.isfinite(X), axis=1) \
        & np.all(np.isfinite(Y), axis=1) & np.all(Y != 0, axis=1)
    cruise = np.zeros(n, dtype=bool)
    for i in np.nonzero(q & (spd > 100) & (rpm >= 2200) & (rpm <= 2500))[0]:
        w = alt[(t > t[i] - 120000) & (t <= t[i])]
        w = w[np.isfinite(w)]
        if len(w) and w.max() - w.min() < 300:
            cruise[i] = True
    radio_rows = np.sum(np.isfinite(mp_in) & (mp != mp_in))
    return {'X': X, 'Y': Y, 'q': q, 'cruise': cruise, 'mp': mp, 'alt': alt, 'step': step,
            'half': half, 'radio_rows': radio_rows, 'glitch_rows': int(glitch.sum())}


def hms_ms(date_s, hms):
    return parse_time(date_s, hms)


def cut_excerpt(src, first, last):
    """The source lines (field count == header) whose parsed time is in [first, last]."""
    text = src.read_text()
    lines = text.replace('\r', '').split('\n')
    header = lines[0].split(',')
    idx = {name: k for k, name in enumerate(header)}
    keep = [c for c in KEEP if c in idx]
    out = [','.join(keep)]
    lo = hi = None
    for line in lines[1:]:
        f = line.split(',')
        if len(f) != len(header):
            continue
        t = parse_time(f[idx['date']], f[idx['Zulu_Time']])
        if t is None:
            continue
        if lo is None:
            lo, hi = hms_ms(f[idx['date']], first), hms_ms(f[idx['date']], last)
        if lo <= t <= hi:
            out.append(','.join(f[idx[c]] for c in keep))
    return '\n'.join(out) + '\n'


def main(data_dir):
    data_dir = Path(data_dir)
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    per_file, Xs, Ys = {}, [], []
    for name, (src, first, last) in EXCERPTS.items():
        text = cut_excerpt(data_dir / src, first, last)
        (OUT_DIR / f'{name}.csv').write_text(text)
        t, cols, _, _ = parse_csv((OUT_DIR / f'{name}.csv').read_text())
        r = rows(t, cols)
        per_file[name] = (t, r)
        Xs.append(r['X'][r['q']])
        Ys.append(r['Y'][r['q']])
    X = np.vstack(Xs)
    Y = np.vstack(Ys)
    n = X.shape[0]
    B, _, rank, sv = np.linalg.lstsq(X, Y, rcond=None)
    resid = Y - X @ B
    sd = np.sqrt((resid ** 2).sum(axis=0) / (n - N_TERMS))
    Xc = X[:, 1:] - X[:, 1:].mean(axis=0)
    C = Xc.T @ Xc / n
    print(f'fit: n={n} rank={rank} cond(X)={sv[0] / sv[-1]:.3g} cond(C)={np.linalg.cond(C):.3g}')
    print('sd:', ' '.join(f'{v:.3f}' for v in sd))
    files = {}
    for name, (t, r) in per_file.items():
        qi = np.nonzero(r['q'])[0][:N_FITTED_ROWS]
        fitted = []
        for i in qi:
            yhat = r['X'][i] @ B
            for o in range(N_OUT):
                fitted.append([int(t[i]), o, float(yhat[o])])
        files[name] = {'n_rows': int(len(t)), 'n': int(r['q'].sum()),
                       'n_cruise': int(r['cruise'].sum()), 'fitted': fitted}
        print(f'{name}: rows={len(t)} step={r["step"]:g} half={r["half"][60000]}/{r["half"][300000]}'
              f' n={int(r["q"].sum())} n_cruise={int(r["cruise"].sum())}'
              f' radio_rows={int(r["radio_rows"])} glitch_rows={int(r["glitch_rows"])}')
    expected = {
        'tool_sha256': sha256(TOOL_PATH),
        'files': files,
        'model': {'B': [float(v) for v in B.reshape(-1)], 'sd': [float(v) for v in sd], 'n': int(n)},
    }
    (OUT_DIR / 'expected.json').write_text(json.dumps(expected, indent=1) + '\n')
    print('wrote', OUT_DIR / 'expected.json')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: freeze_flight_normal_parity_fixture.py <recordings dir>')
    main(sys.argv[1])
