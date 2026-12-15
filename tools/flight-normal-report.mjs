#!/usr/bin/env node
/**
 * All-recordings report for the Flight Data "normal" and attention marks.
 *   node tools/flight-normal-report.mjs <dir of recording CSVs> [out.md]
 * Prints the report and writes it as Markdown to reports/flight-marks-<date>.md (git-ignored:
 * it lists real flights, which stay local, ruling R17).
 * Reads local files only; nothing is sent anywhere.
 */
import { readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const load = (file, name) => new Function(readFileSync(join(root, file), 'utf8') + `\nreturn ${name};`)();
const FlightPlotsData = globalThis.FlightPlotsData = load('web/cockpit/flight-plots-data.js', 'FlightPlotsData');
const FlightNormal = globalThis.FlightNormal = load('web/cockpit/flight-normal.js', 'FlightNormal');
globalThis.EngineLimits = load('web/shared/engine-limits.js', 'EngineLimits');
const FlightAttention = globalThis.FlightAttention = load('web/cockpit/flight-attention.js', 'FlightAttention');
// dedupe and model need no IndexedDB, only the class definitions
const { FlightNormalCache } = new Function(readFileSync(join(root, 'web/cockpit/flight-normal-store.js'), 'utf8') + '\nreturn { FlightNormalCache };')();
const NAMED = FlightNormalCache.ROUTE_RE;

const dir = process.argv[2];
if (!dir) { console.error('usage: node tools/flight-normal-report.mjs <dir> [out.md]'); process.exit(2); }

const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16);
const num = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');

const infos = [], skipped = [];
// Same files the Flight Data list reads: recordings only (no traffic logs, Savvy exports or ML logs).
for (const name of readdirSync(dir).filter((n) => FlightPlotsData.RECORDING_RE.test(n) && !FlightPlotsData.NOT_RECORDING_RE.test(n)).sort()) {
    const path = join(dir, name);
    let data;
    try { data = FlightPlotsData.parseCsv(readFileSync(path, 'utf8')); } catch (e) { skipped.push(`${name}: ${e.message}`); continue; }
    const sum = FlightNormal.summarize(data);
    infos.push({ name, size: statSync(path).size, firstMs: sum.firstMs, lastMs: sum.lastMs, error: null, sum });
}
const uniq = FlightNormalCache.dedupe(infos).keep;
// the fit uses airborne flights with fit rows; marks are counted on every airborne flight, as the
// app's recount does (limit marks need no fit rows, ruling R16)
const air = uniq.filter((f) => f.sum.airborne);
const fl = air.filter((f) => f.sum.sums.n > 0);

let sumsAll = FlightNormal.emptySums();
for (const f of fl) sumsAll = FlightNormal.addSums(sumsAll, f.sum.sums);
const model = FlightNormal.fit(fl.map((f) => f.sum.sums), fl.map((f) => f.name).join('|'));
if (!model) { console.error('not enough airborne data to fit'); process.exit(1); }
model.sd60 = FlightNormal.spread60(model, fl.map((f) => f.sum.series));
const limits = EngineLimits.DEFAULTS;

const rows = air.map((f) => {
    const marks = FlightAttention.marks(model, f.sum.series, limits);
    const diff = FlightNormal.meanDiff(model, f.sum.cruise);
    const m = NAMED.exec(f.name);
    const date = new Date(f.firstMs).toISOString().slice(0, 10);
    return { f, marks, diff, date, route: m ? `${m[2]}-${m[3]}` : '' };
});

const counts = rows.map((r) => r.marks.length).sort((a, b) => a - b);
const median = counts.length ? (counts[(counts.length - 1) >> 1] + counts[counts.length >> 1]) / 2 : 0;
const L = [];
L.push(`# Flight marks report ${new Date().toISOString().slice(0, 10)}`, '');
L.push(`- Recordings read: ${infos.length}; unique after dedupe: ${uniq.length}; airborne: ${air.length}; airborne with fit rows: ${fl.length}`);
if (skipped.length) L.push(`- Unreadable (skipped): ${skipped.length} (${skipped.join('; ')})`);
L.push(`- Model rows (n): ${model.n}`, '');
L.push('## Spread per output (deg F)', '', '| output | sd | sd60 |', '|---|---|---|');
FlightNormal.OUTPUTS.forEach((o, k) => L.push(`| ${o} | ${num(model.sd[k])} | ${num(model.sd60[k])} |`));
L.push('', '## Marks per flight', '',
    `- median ${median}, max ${counts.length ? counts[counts.length - 1] : 0}, flights with 0 marks: ${counts.filter((c) => c === 0).length} of ${counts.length}`,
    `- total marks ${counts.reduce((a, b) => a + b, 0)}`, '');
L.push('## The 10 flights with the most marks', '');
[...rows].sort((a, b) => b.marks.length - a.marks.length).slice(0, 10).forEach((r) => {
    L.push(`- ${r.date} ${r.route || r.f.name}: ${r.marks.length} marks`);
});
L.push('', '## Every flight', '');
for (const r of rows) {
    L.push(`### ${r.date} ${r.route || r.f.name}`, '');
    if (!r.f.sum.sums.n) L.push('No fit rows (limit marks only).', '');
    L.push(`Cruise mean difference from normal: ${FlightNormal.OUTPUTS.map((o, k) => `${o} ${num(r.diff[k])}`).join(', ')}`,
        '', `Marks: ${r.marks.length}`, '');
    for (const m of r.marks) L.push(`- ${hhmm(m.startMs)}–${hhmm(m.endMs)}Z ${m.text}`);
    if (r.marks.length) L.push('');
}
const md = L.join('\n');
console.log(md);
const out = process.argv[3] || join(root, 'reports', `flight-marks-${new Date().toISOString().slice(0, 10)}.md`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, md + '\n');
console.error(`wrote ${out}`);
