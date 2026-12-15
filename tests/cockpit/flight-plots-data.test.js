/**
 * Flight Data plots: CSV parsing (pure data module, no DOM).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';

const FlightPlotsData = new Function(readFileSync('web/cockpit/flight-plots-data.js', 'utf8') + '\nreturn FlightPlotsData;')();

const csv = (...lines) => lines.join('\n') + '\n';
const H = 'Zulu_Time,date,RPM,EGT 1';

describe('parseTime', () => {
    it('parses 12-hour and 24-hour times, null otherwise', () => {
        expect(FlightPlotsData.parseTime('2026-11-14', '3:23:05 PM')).toBe(Date.UTC(2026, 10, 14, 15, 23, 5));
        expect(FlightPlotsData.parseTime('2026-11-14', '12:00:00 AM')).toBe(Date.UTC(2026, 10, 14, 0, 0, 0));
        expect(FlightPlotsData.parseTime('2026-01-30', '19:58:48')).toBe(Date.UTC(2026, 0, 30, 19, 58, 48));
        expect(FlightPlotsData.parseTime('2026-01-30', 'Zulu_Time')).toBeNull();
        expect(FlightPlotsData.parseTime('date', '19:58:48')).toBeNull();
        expect(FlightPlotsData.parseTime('2026-01-30', '')).toBeNull();
    });
});

describe('parseCsv', () => {
    it('keeps the first row per Zulu_Time', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '3:23:05 PM,2026-11-14,770,1000',
            '3:23:05 PM,2026-11-14,999,1000',
            '3:23:06 PM,2026-11-14,780,1000'));
        expect(r.times).toEqual([Date.UTC(2026, 10, 14, 15, 23, 5), Date.UTC(2026, 10, 14, 15, 23, 6)]);
        expect(Array.from(r.columns.RPM)).toEqual([770, 780]);
    });

    it('accepts 24-hour times', () => {
        const r = FlightPlotsData.parseCsv(csv(H, '19:58:48,2026-01-30,2300,1400'));
        expect(r.times).toEqual([Date.UTC(2026, 0, 30, 19, 58, 48)]);
    });

    it('midnight crossing stays in order', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '11:59:59 PM,2026-12-07,2300,1400',
            '12:00:00 AM,2026-12-07,2300,1400'));
        expect(r.times[0]).toBe(Date.UTC(2026, 11, 7, 23, 59, 59));
        expect(r.times[1]).toBe(Date.UTC(2026, 11, 8, 0, 0, 0));
    });

    it('skips a repeated header line and unparsable times', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '3:23:05 PM,2026-11-14,770,1000',
            H,
            'garbage,2026-11-14,111,1000',
            '',
            '3:23:06 PM,2026-11-14,780,1000'));
        expect(Array.from(r.columns.RPM)).toEqual([770, 780]);
        expect(r.times.length).toBe(2);
    });

    it('blank and non-numeric cells are NaN, zeros stay 0', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '3:23:05 PM,2026-11-14,770,',
            '3:23:06 PM,2026-11-14,771,x',
            '3:23:07 PM,2026-11-14,772,0'));
        expect(Array.from(r.columns['EGT 1'])).toEqual([NaN, NaN, 0]);
        expect(r.columns['EGT 1']).toBeInstanceOf(Float64Array);
    });

    it('plottable: header order, no non-plottable, no all-zero/NaN or text columns', () => {
        const r = FlightPlotsData.parseCsv(csv(
            'Zulu_Time,date,time_z,RPM,Thermalcouple,Blank,Words,ml_phase,Oil Temp,event',
            '3:23:05 PM,2026-11-14,x,770,0,,abc,cruise,180,',
            '3:23:06 PM,2026-11-14,x,780,0,,def,cruise,181,mag_L'));
        expect(r.plottable).toEqual(['RPM', 'Oil Temp']);
    });

    it('older header without event/ml_*', () => {
        const cols = ['Zulu_Time', 'date', 'RPM', 'MAP', 'FF', 'Oil Temp', 'Oil Pressure', 'EGT 1', 'EGT 2', 'EGT 3',
            'EGT 4', 'CHT 1', 'CHT 2', 'CHT 3', 'Volts', 'Amps', 'Alt', 'GS', 'Lat', 'CHT 4'];
        expect(cols.length).toBe(20);
        const row = ['3:23:05 PM', '2026-11-14', ...cols.slice(2).map((_, i) => String(i + 1))];
        const r = FlightPlotsData.parseCsv(csv(cols.join(','), row.join(',')));
        expect(r.times.length).toBe(1);
        expect(r.plottable).not.toContain('ml_score');
        expect(r.plottable[r.plottable.length - 1]).toBe('CHT 4');
    });

    it('a row with a different field count is skipped', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '3:23:05 PM,2026-11-14,770,1000',
            '3:23:06 PM,2026-11-14,780',
            '3:23:07 PM,2026-11-14,790,1000,5'));
        expect(r.times.length).toBe(1);
    });

    it('throws no data when no row has a parsable time', () => {
        expect(() => FlightPlotsData.parseCsv(csv(H, 'x,y,1,2'))).toThrow('no data');
        expect(() => FlightPlotsData.parseCsv('')).toThrow('no data');
    });

    it('throws past MAX_ROWS', () => {
        const saved = FlightPlotsData.MAX_ROWS;
        FlightPlotsData.MAX_ROWS = 3;
        try {
            const rows = [5, 6, 7, 8].map((s) => `3:23:0${s} PM,2026-11-14,770,1000`);
            expect(() => FlightPlotsData.parseCsv(csv(H, ...rows))).toThrow('too many rows');
            expect(() => FlightPlotsData.parseCsv(csv(H, ...rows.slice(0, 3)))).not.toThrow();
        } finally {
            FlightPlotsData.MAX_ROWS = saved;
        }
    });

    it('a malicious column name is kept as plain text', () => {
        const name = '<img src=x onerror=alert(1)>';
        const r = FlightPlotsData.parseCsv(csv(`Zulu_Time,date,${name}`, '3:23:05 PM,2026-11-14,5'));
        expect(r.plottable).toEqual([name]);
    });

    it('a column named __proto__ is data, not the prototype', () => {
        const r = FlightPlotsData.parseCsv(csv('Zulu_Time,date,RPM,__proto__',
            '3:23:05 PM,2026-11-14,770,5',
            '3:23:06 PM,2026-11-14,780,6'));
        expect(Object.keys(r.columns)).toEqual(['RPM', '__proto__']);
        expect(Object.getPrototypeOf(r.columns)).toBeNull();
        expect(r.columns['__proto__']).toBeInstanceOf(Float64Array);
        expect(Array.from(r.columns['__proto__'])).toEqual([5, 6]);
        expect(r.plottable).toEqual(['RPM', '__proto__']);
    });

    it('duplicate header names: the first occurrence wins', () => {
        const r = FlightPlotsData.parseCsv(csv('Zulu_Time,date,RPM,EGT 1,RPM',
            '3:23:05 PM,2026-11-14,770,1000,111',
            '3:23:06 PM,2026-11-14,780,1001,222'));
        expect(Object.keys(r.columns)).toEqual(['RPM', 'EGT 1']);
        expect(Array.from(r.columns.RPM)).toEqual([770, 780]);
        expect(r.plottable).toEqual(['RPM', 'EGT 1']);
    });

    it('a forward jump of more than 12 h steps back a day, and the row is then dropped as out of order', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '12:00:00 AM,2026-12-07,2300,1400',
            '11:59:59 PM,2026-12-07,2300,1400'));
        expect(r.times).toEqual([Date.UTC(2026, 11, 7, 0, 0, 0)]);
    });

    it('limits', () => {
        expect(FlightPlotsData.MAX_BYTES).toBe(20 * 1024 * 1024);
        expect(FlightPlotsData.MAX_ROWS).toBe(100000);
        expect(FlightPlotsData.NON_PLOTTABLE).toEqual(['Zulu_Time', 'date', 'time_z', 'Operating_Condition', 'ml_phase', 'event']);
    });
});

describe('range', () => {
    const B = { min: 0, max: 3600000 };

    it('zoom keeps the centre at the same fraction of the span', () => {
        expect(FlightPlotsData.zoom({ ...B }, 0.5, 1800000, B)).toEqual({ min: 900000, max: 2700000 });
        expect(FlightPlotsData.zoom({ ...B }, 0.5, 0, B)).toEqual({ min: 0, max: 1800000 });
    });

    it('zoom in stops at MIN_SPAN_MS; zoom out never exceeds bounds', () => {
        expect(FlightPlotsData.MIN_SPAN_MS).toBe(30000);
        const b = { min: 0, max: 40000 };
        const r = FlightPlotsData.zoom({ ...b }, 0.5, 20000, b);
        expect(r).toEqual({ min: 5000, max: 35000 });
        expect(FlightPlotsData.zoom({ ...B }, 2, 1800000, B)).toEqual(B);
    });

    it('pan shifts and clamps inside bounds', () => {
        expect(FlightPlotsData.pan({ min: 0, max: 600000 }, -100000, B)).toEqual({ min: 0, max: 600000 });
        expect(FlightPlotsData.pan({ min: 0, max: 600000 }, 3500000, B)).toEqual({ min: 3000000, max: 3600000 });
        expect(FlightPlotsData.pan({ min: 0, max: 600000 }, 100000, B)).toEqual({ min: 100000, max: 700000 });
    });

    it('a flight shorter than 30 s, or one row, is always the whole flight', () => {
        const b = { min: 0, max: 10000 };
        expect(FlightPlotsData.zoom({ ...b }, 0.5, 5000, b)).toEqual(b);
        expect(FlightPlotsData.zoom({ ...b }, 2, 5000, b)).toEqual(b);
        expect(FlightPlotsData.pan({ ...b }, 4000, b)).toEqual(b);
        const one = { min: 5, max: 5 };
        expect(FlightPlotsData.zoom({ ...one }, 0.5, 5, one)).toEqual(one);
        expect(FlightPlotsData.pan({ ...one }, 100, one)).toEqual(one);
    });

    it('indexAt returns the nearest index, -1 for empty', () => {
        const t = [0, 1000, 2000];
        expect(FlightPlotsData.indexAt(t, 1400)).toBe(1);
        expect(FlightPlotsData.indexAt(t, 1600)).toBe(2);
        expect(FlightPlotsData.indexAt(t, -50)).toBe(0);
        expect(FlightPlotsData.indexAt(t, 99999)).toBe(2);
        expect(FlightPlotsData.indexAt([], 5)).toBe(-1);
    });

    it('formatValue shows a dash for gaps, zero as 0, 2 decimals max', () => {
        expect(FlightPlotsData.formatValue(NaN)).toBe('—');
        expect(FlightPlotsData.formatValue(0)).toBe('0');
        expect(FlightPlotsData.formatValue(1234.567)).toBe('1234.57');
    });

    it('formatZulu gives HH:MM:SS UTC', () => {
        expect(FlightPlotsData.formatZulu(Date.UTC(2026, 11, 7, 21, 4, 22))).toBe('21:04:22');
    });

    it('zoom keeps an off-centre cursor fraction and holds the window at the minimum span', () => {
        expect(FlightPlotsData.zoom({ ...B }, 0.5, 900000, B)).toEqual({ min: 450000, max: 2250000 });
        const w = { min: 1000000, max: 1030000 };
        expect(FlightPlotsData.zoom({ ...w }, 0.5, 1015000, B)).toEqual(w);
    });

    it('formatZulu and formatValue give a dash for non-finite input', () => {
        expect(FlightPlotsData.formatZulu(NaN)).toBe('\u2014');
        expect(FlightPlotsData.formatZulu(undefined)).toBe('\u2014');
        expect(FlightPlotsData.formatValue(undefined)).toBe('\u2014');
        expect(FlightPlotsData.formatValue(Infinity)).toBe('\u2014');
        expect(FlightPlotsData.formatValue(-Infinity)).toBe('\u2014');
    });
});

describe('layout', () => {
    const F = FlightPlotsData;
    beforeEach(() => localStorage.clear());

    it('returns a fresh copy of the default when nothing is saved', () => {
        const l = F.loadLayout();
        expect(l).toEqual(F.DEFAULT_LAYOUT);
        expect(l).not.toBe(F.DEFAULT_LAYOUT);
        l[0].left.push('x');
        expect(F.DEFAULT_LAYOUT[0].left).toHaveLength(4);
    });
    it('round-trips a saved layout', () => {
        const l = [{ left: ['RPM'], right: ['Fuel Flow'] }];
        F.saveLayout(l);
        expect(F.loadLayout()).toEqual(l);
    });
    it('does not cap readings per axis', () => {
        const names = Array.from({ length: 40 }, (_, i) => 'R' + i);
        F.saveLayout([{ left: names, right: [] }]);
        expect(F.loadLayout()).toEqual([{ left: names, right: [] }]);
    });
    it('forFile drops readings the file lacks, leaving the saved layout alone', () => {
        const out = F.forFile(F.DEFAULT_LAYOUT, ['CHT 1', 'CHT 2', 'EGT 1']);
        expect(out).toEqual([{ left: ['CHT 1', 'CHT 2'], right: [] }, { left: ['EGT 1'], right: [] }]);
        expect(F.DEFAULT_LAYOUT[0].left).toHaveLength(4);
    });
    it('falls back to the default for invalid stored values', () => {
        const bad = ['not json', '{}', '[]', 'null',
            JSON.stringify(Array(5).fill({ left: [], right: [] })),
            JSON.stringify([{ left: [1], right: [] }]),
            JSON.stringify([{ left: ['x'.repeat(65)], right: [] }]),
            JSON.stringify([{ left: ['a'] }]),
            JSON.stringify([null])];
        for (const raw of bad) {
            localStorage.setItem(F.LAYOUT_KEY, raw);
            expect(F.loadLayout()).toEqual(F.DEFAULT_LAYOUT);
        }
    });
    it('keeps __proto__ as a plain name and survives storage exceptions', () => {
        F.saveLayout([{ left: ['__proto__'], right: [] }]);
        expect(F.loadLayout()[0].left).toEqual(['__proto__']);
        expect(F.forFile(F.loadLayout(), ['RPM'])[0].left).toEqual([]);
        const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
        expect(() => F.saveLayout([{ left: ['RPM'], right: [] }])).not.toThrow();
        spy.mockRestore();
        const spy2 = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
        expect(F.loadLayout()).toEqual(F.DEFAULT_LAYOUT);
        spy2.mockRestore();
    });
    it('does not save an invalid layout', () => {
        F.saveLayout([]);
        F.saveLayout([{ left: [5], right: [] }]);
        expect(localStorage.getItem(F.LAYOUT_KEY)).toBeNull();
    });
    it('group assigns picker sections in order', () => {
        expect(F.group('CHT 3')).toBe('Engine temps');
        expect(F.group('Oil Temp')).toBe('Engine temps');
        expect(F.group('Oil Pressure')).toBe('Pressures');
        expect(F.group('RPM')).toBe('Engine');
        expect(F.group('Volts')).toBe('Electrical');
        expect(F.group('Fuel Level')).toBe('Fuel');
        expect(F.group('latitude')).toBe('GPS');
        expect(F.group('ml_score')).toBe('ML');
        expect(F.group('GP 2')).toBe('Other');
    });
    it('color is fixed per cylinder and stable otherwise', () => {
        expect(F.color('EGT 2')).toBe('#d4570f');
        expect(F.color('CHT 2')).toBe('#d4570f');
        expect(F.color('EGT 1')).toBe('#1b64be');
        expect(F.color('CHT 4')).toBe('#e05a9e');
        expect(F.color('RPM', 'yLeft', 1)).toBe(F.color('RPM', 'yLeft', 1));
        expect(F.color('__proto__')).toMatch(/^#[0-9a-f]{6}$/);
    });
});

describe('parseCsv monotonic times (review fix)', () => {
    it('drops a row that goes back in time after the midnight correction', () => {
        const text = csv(H, ...['03:29:19', '03:29:20', '03:29:18', '03:29:22'].map((t, i) => `${t},2026-10-07,${2400 + i},1400`));
        const { times, columns } = FlightPlotsData.parseCsv(text);
        expect(times.map(ms => FlightPlotsData.formatZulu(ms))).toEqual(['03:29:19', '03:29:20', '03:29:22']);
        expect(Array.from(columns.RPM)).toEqual([2400, 2401, 2403]);
    });
});

describe('timeTicks', () => {
    const F = FlightPlotsData;
    const t = (h, m, s = 0) => Date.UTC(2026, 11, 7, h, m, s);
    const hms = (v) => F.formatZulu(v).slice(0, 5);
    it('uses whole 10-minute marks for 15:23:05-16:25:38', () => {
        const ticks = F.timeTicks(t(15, 23, 5), t(16, 25, 38));
        expect(ticks.map(hms)).toEqual(['15:30', '15:40', '15:50', '16:00', '16:10', '16:20']);
    });
    it('uses 5 s ticks for a 30 s window', () => {
        const ticks = F.timeTicks(t(16, 11, 3), t(16, 11, 33));
        expect(ticks.map(F.formatZulu)).toEqual(['16:11:05', '16:11:10', '16:11:15', '16:11:20', '16:11:25', '16:11:30']);
    });
    it('stays within [min, max] and is empty for a bad range', () => {
        const a = t(15, 23, 5), b = t(16, 25, 38);
        for (const v of F.timeTicks(a, b)) { expect(v).toBeGreaterThanOrEqual(a); expect(v).toBeLessThanOrEqual(b); }
        expect(F.timeTicks(5, 5)).toEqual([]);
        expect(F.timeTicks(NaN, 10)).toEqual([]);
        expect(F.timeTicks(10, 5)).toEqual([]);
    });
    it('gives about 4-12 ticks and unique labels at every zoom', () => {
        const start = t(15, 23, 5);
        for (const span of [30e3, 60e3, 2.5 * 60e3, 7 * 60e3, 20 * 60e3, 3753e3, 3 * 3600e3, 8 * 3600e3]) {
            const ticks = F.timeTicks(start, start + span);
            expect(ticks.length).toBeGreaterThanOrEqual(3);
            expect(ticks.length).toBeLessThanOrEqual(12);
            const step = ticks[1] - ticks[0];
            const labels = ticks.map((v) => F.tickLabel(v, step));
            expect(new Set(labels).size).toBe(labels.length);
        }
    });
    it('tickLabel is HH:MM from a 60 s step and HH:MM:SS below', () => {
        expect(F.tickLabel(t(15, 30), 600000)).toBe('15:30');
        expect(F.tickLabel(t(15, 30), 60000)).toBe('15:30');
        expect(F.tickLabel(t(15, 30, 15), 15000)).toBe('15:30:15');
    });
});

describe('reading names the layout can hold', () => {
    it('isSavableName rejects names over 64 characters', () => {
        expect(FlightPlotsData.isSavableName('x'.repeat(64))).toBe(true);
        expect(FlightPlotsData.isSavableName('x'.repeat(65))).toBe(false);
    });
});

describe('parseCsv text columns', () => {
    it('text.event holds the event cells by row, blanks as empty strings', () => {
        const r = FlightPlotsData.parseCsv(csv('Zulu_Time,date,RPM,ml_phase,event',
            '3:23:05 PM,2026-11-14,770,cruise,',
            '3:23:06 PM,2026-11-14,780,cruise,RUNUP START',
            '3:23:06 PM,2026-11-14,790,cruise,DUP',
            '3:23:07 PM,2026-11-14,780,,'));
        expect(r.text.event).toEqual(['', 'RUNUP START', '']);
        expect(r.text.ml_phase).toEqual(['cruise', 'cruise', '']);
        expect(r.text.event.length).toBe(r.times.length);
    });

    it('a file without ml_phase gives all empty strings', () => {
        const r = FlightPlotsData.parseCsv(csv(H, '3:23:05 PM,2026-11-14,770,1000', '3:23:06 PM,2026-11-14,780,1000'));
        expect(r.text.ml_phase).toEqual(['', '']);
        expect(r.text.event).toEqual(['', '']);
        expect(r.text.Operating_Condition).toEqual(['', '']);
    });

    it('text.Operating_Condition holds the Pi\'s mixture state by row, trimmed, other text kept (ruling R19)', () => {
        const r = FlightPlotsData.parseCsv(csv('Zulu_Time,date,RPM,Operating_Condition,ml_phase',
            '3:23:05 PM,2026-11-14,2400,LEAN,cruise',
            '3:23:06 PM,2026-11-14,2400, RICH ,cruise',
            '3:23:06 PM,2026-11-14,2400,PEAK,cruise',
            '3:23:07 PM,2026-11-14,2400,PEAK,cruise',
            '3:23:08 PM,2026-11-14,0,,cruise',
            '3:23:09 PM,2026-11-14,2400,lean?,cruise'));
        expect(r.text.Operating_Condition).toEqual(['LEAN', 'RICH', 'PEAK', '', 'lean?']);
        expect(r.text.Operating_Condition.length).toBe(r.times.length);
        expect('Operating_Condition' in r.columns).toBe(false);
    });
});
