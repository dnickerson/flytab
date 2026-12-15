/**
 * numpy parity: FlightPlotsData.parseCsv + FlightNormal.rows / sumsOf / addSums / fit / predict
 * (web/cockpit/) must reproduce what the independent numpy reference
 * (tools/freeze_flight_normal_parity_fixture.py) computed from the same four excerpts of
 * Dana's recordings. Fixtures are frozen by that tool (see fixtures/README.md). A mismatch is
 * fixed on whichever side departs from the written definition, never by editing a fixture.
 *
 * The fixtures are real flight data and stay local (git-ignored, ruling R17): in a checkout
 * without them every test here is skipped, under a describe that says so.
 *
 * Tolerances (plan Task 4): row counts exact; fitted values and sd within 1e-6 relative;
 * B within 1e-6 x max(|B_py|, 1e-6 x max |B_py| of its output column).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const ROOT = join(__dirname, '../..');
const FIXTURES = join(__dirname, 'fixtures');
const TOOL = join(ROOT, 'tools/freeze_flight_normal_parity_fixture.py');
const read = (p) => readFileSync(p, 'utf8');
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const load = (file, name) => new Function(read(join(ROOT, file)) + `\nreturn ${name};`)();

const F = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const N = load('web/cockpit/flight-normal.js', 'FlightNormal');

const NAMES = ['20260322_KCQW-KLKR', '20261022_KLKR-KORL', '20261007_KLKR-KLKR', '20261203_KLKR-KLKR_2'];
const NT = 18, NO = 8;   // 18 terms since ruling R19 (the Pi's mixture state)
const REL = 1e-6;
const HAVE_FIXTURES = existsSync(join(FIXTURES, 'expected.json'));

const relErr = (js, py, floor = 0) => Math.abs(js - py) / Math.max(Math.abs(py), floor);

if (!HAVE_FIXTURES) {
    const SKIP_MSG = 'parity fixtures not present (local only, see tools/freeze_flight_normal_parity_fixture.py)';
    console.warn(`flight-normal parity skipped: ${SKIP_MSG}`);
    describe.skip(SKIP_MSG, () => {
        it('numpy parity on four real excerpts', () => {});
    });
} else {
    const EXPECTED = JSON.parse(read(join(FIXTURES, 'expected.json')));
    const perFile = {};
    for (const name of NAMES) {
        const data = F.parseCsv(read(join(FIXTURES, `${name}.csv`)));
        const rows = N.rows(data);
        perFile[name] = { data, rows, sums: N.sumsOf(rows, rows.q) };
    }
    const model = N.fit(NAMES.map((name) => perFile[name].sums));

    describe('fixtures', () => {
        it('expected.json was frozen by the current tool (tool_sha256)', () => {
            expect(sha256(TOOL), 'tools/freeze_flight_normal_parity_fixture.py changed: refreeze the fixtures')
                .toBe(EXPECTED.tool_sha256);
        });
        it('covers the four excerpts and only those', () => {
            expect(Object.keys(EXPECTED.files).sort()).toEqual([...NAMES].sort());
        });
        it('the model has 18 terms, and every excerpt carries the Pi\'s mixture state (ruling R19)', () => {
            expect(N.N_TERMS).toBe(NT);
            for (const name of NAMES) {
                const cond = new Set(perFile[name].data.text.Operating_Condition);
                expect(cond.has('LEAN') && cond.has('RICH'), `${name} states ${[...cond]}`).toBe(true);
            }
        });
    });

    describe('per-file rows', () => {
        for (const name of NAMES) {
            it(`${name}: parsed rows, qualifying and cruise counts match exactly`, () => {
                const exp = EXPECTED.files[name];
                const { rows } = perFile[name];
                const q = rows.q.reduce((a, v) => a + v, 0);
                const cruise = rows.cruise.reduce((a, v) => a + v, 0);
                expect({ n_rows: rows.n, n: q, n_cruise: cruise })
                    .toEqual({ n_rows: exp.n_rows, n: exp.n, n_cruise: exp.n_cruise });
                expect(exp.n).toBeGreaterThan(NT * 2);   // not a vacuous file
            });
        }
    });

    describe('joint fit', () => {
        it('fits (not null) on the qualifying rows of all four files', () => {
            expect(model).not.toBeNull();
            expect(model.n).toBe(EXPECTED.model.n);
        });

        it('fitted values of the first 50 qualifying rows per file within 1e-6 relative', () => {
            let worst = 0, count = 0;
            const bad = [];
            for (const name of NAMES) {
                const { rows } = perFile[name];
                const exp = EXPECTED.files[name].fitted;
                expect(exp.length).toBe(50 * NO);
                const qi = [];
                for (let i = 0; i < rows.n && qi.length < 50; i++) if (rows.q[i]) qi.push(i);
                exp.forEach(([tMs, out, value], k) => {
                    const i = qi[Math.floor(k / NO)];
                    expect(rows.t[i], `${name} row ${k / NO | 0} time`).toBe(tMs);
                    const js = N.predict(model, rows.X.subarray(i * NT, (i + 1) * NT), out);
                    const e = relErr(js, value);
                    worst = Math.max(worst, e); count++;
                    if (!(e <= REL) && bad.length < 10) bad.push(`${name} t=${tMs} out=${out}: js=${js} py=${value}`);
                });
            }
            expect(bad, `fitted mismatches (worst rel ${worst}):\n  ${bad.join('\n  ')}`).toEqual([]);
            expect(count).toBe(4 * 50 * NO);
        });

        it('sd within 1e-6 relative', () => {
            const bad = [];
            for (let o = 0; o < NO; o++) {
                const py = EXPECTED.model.sd[o];
                if (!(relErr(model.sd[o], py) <= REL)) bad.push(`out ${o}: js=${model.sd[o]} py=${py}`);
            }
            expect(bad).toEqual([]);
        });

        it('B within 1e-6 relative to max(|B_py|, 1e-6 x max |B_py| of its column)', () => {
            const Bpy = EXPECTED.model.B;
            expect(Bpy.length).toBe(NT * NO);
            const bad = [];
            for (let o = 0; o < NO; o++) {
                let colMax = 0;
                for (let j = 0; j < NT; j++) colMax = Math.max(colMax, Math.abs(Bpy[j * NO + o]));
                for (let j = 0; j < NT; j++) {
                    const k = j * NO + o;
                    if (!(relErr(model.B[k], Bpy[k], 1e-6 * colMax) <= REL)) bad.push(`B[${j}][${o}]: js=${model.B[k]} py=${Bpy[k]}`);
                }
            }
            expect(bad).toEqual([]);
        });
    });
}
