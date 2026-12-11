/**
 * Flight Data plots: CSV parsing (pure data module, no DOM).
 */
import { describe, it, expect } from 'vitest';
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

    it('a forward jump of more than 12 h steps back a day', () => {
        const r = FlightPlotsData.parseCsv(csv(H,
            '12:00:00 AM,2026-12-07,2300,1400',
            '11:59:59 PM,2026-12-07,2300,1400'));
        expect(r.times[0]).toBe(Date.UTC(2026, 11, 7, 0, 0, 0));
        expect(r.times[1]).toBe(Date.UTC(2026, 11, 6, 23, 59, 59));
    });

    it('limits', () => {
        expect(FlightPlotsData.MAX_BYTES).toBe(20 * 1024 * 1024);
        expect(FlightPlotsData.MAX_ROWS).toBe(100000);
        expect(FlightPlotsData.NON_PLOTTABLE).toEqual(['Zulu_Time', 'date', 'time_z', 'Operating_Condition', 'ml_phase', 'event']);
    });
});
