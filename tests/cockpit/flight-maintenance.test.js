import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';

globalThis.wireTap = new Function(readFileSync('web/shared/tap-utils.js', 'utf8') + '\nreturn wireTap;')();
const { FlightMaintenanceLog: L, FlightMaintenanceEditor: Ed } = new Function(
    readFileSync('web/cockpit/flight-maintenance.js', 'utf8') + '\nreturn { FlightMaintenanceLog, FlightMaintenanceEditor };')();

const seed = [
    { date: '2026-11-14', text: 'Plugs' },
    { date: '2026-09-20', text: 'Oil change' },
];

beforeEach(() => { localStorage.clear(); document.body.innerHTML = ''; });

describe('validate', () => {
    it('accepts and trims a good entry', () => {
        expect(L.validate({ date: '2026-11-14', text: '  Plugs ' })).toEqual({ date: '2026-11-14', text: 'Plugs' });
    });
    it('rejects an impossible date, 81 chars, non-strings, empty', () => {
        expect(L.validate({ date: '2026-02-30', text: 'x' })).toBeNull();
        expect(L.validate({ date: '2026-02-03', text: 'x'.repeat(81) })).toBeNull();
        expect(L.validate({ date: '2026-02-03', text: 'x'.repeat(80) })).not.toBeNull();
        expect(L.validate({ date: '2026-02-03', text: 5 })).toBeNull();
        expect(L.validate({ date: '2026-02-03', text: '   ' })).toBeNull();
        expect(L.validate({ date: 20260203, text: 'x' })).toBeNull();
        expect(L.validate(null)).toBeNull();
    });
});

describe('load / seed', () => {
    it('seeds only when the key is absent, sorted by date', () => {
        const l = L.load(seed);
        expect(l.map((e) => e.date)).toEqual(['2026-09-20', '2026-11-14']);
        expect(JSON.parse(localStorage.getItem(L.KEY))).toHaveLength(2);
    });
    it('a stored [] stays empty', () => {
        localStorage.setItem(L.KEY, '[]');
        expect(L.load(seed)).toEqual([]);
    });
    it('no usable seed: returns [] and does not write the key', () => {
        expect(L.load(undefined)).toEqual([]);
        expect(L.load('x')).toEqual([]);
        expect(localStorage.getItem(L.KEY)).toBeNull();
        expect(L.load(seed)).toHaveLength(2);
    });
    it('corrupt JSON gives []', () => {
        localStorage.setItem(L.KEY, '{nope');
        expect(L.load(seed)).toEqual([]);
    });
});

describe('save / pure ops', () => {
    it('caps at 200', () => {
        const big = Array.from({ length: 201 }, (_, i) => ({ date: '2026-01-01', text: 'e' + i }));
        L.save(big);
        expect(JSON.parse(localStorage.getItem(L.KEY))).toHaveLength(200);
    });
    it('at the cap the oldest entry goes, never the one just added (PR #221 review)', () => {
        const full = Array.from({ length: 200 }, (_, i) =>
            ({ date: `20${String(10 + Math.floor(i / 12)).padStart(2, '0')}-${String(1 + (i % 12)).padStart(2, '0')}-01`, text: 'e' + i }));
        L.save(full);
        const list = L.load(null);
        L.save([...list, { date: '2027-01-05', text: 'Oil change' }]);
        const saved = JSON.parse(localStorage.getItem(L.KEY));
        expect(saved).toHaveLength(200);
        expect(saved.at(-1)).toEqual({ date: '2027-01-05', text: 'Oil change' });
        expect(saved[0].text).toBe('e1');
    });
    it('add / update / remove return new lists', () => {
        const a = [{ date: '2026-01-01', text: 'a' }];
        const b = L.add(a, { date: '2026-01-02', text: 'b' });
        expect(a).toHaveLength(1);
        expect(b).toHaveLength(2);
        expect(L.update(b, 0, { date: '2026-01-03', text: 'c' }).map((e) => e.text)).toEqual(['b', 'c']);
        expect(L.remove(b, 0).map((e) => e.text)).toEqual(['b']);
        expect(L.add(a, { date: 'bad', text: 'b' })).toHaveLength(1);
    });
    it('delete then add round-trips through localStorage', () => {
        let l = L.load(seed);
        l = L.remove(l, 0); L.save(l);
        l = L.add(L.load(seed), { date: '2026-12-01', text: 'New' }); L.save(l);
        expect(L.load(seed).map((e) => e.text)).toEqual(['Plugs', 'New']);
    });
});

describe('editor', () => {
    const tap = (el) => el.dispatchEvent(new Event('click', { bubbles: true }));
    it('renders hostile text as text', () => {
        localStorage.setItem(L.KEY, JSON.stringify([{ date: '2026-11-14', text: '<img src=x onerror=alert(1)>' }]));
        const parent = document.createElement('div'); document.body.appendChild(parent);
        const ed = new Ed(parent, { seed: [] });
        ed.open();
        const row = parent.querySelector('.fp-maint-row');
        expect(row.textContent).toContain('<img src=x onerror=alert(1)>');
        expect(row.querySelector('img')).toBeNull();
    });
    it('saves a valid entry, rejects an invalid one with a message, edits and deletes', () => {
        const parent = document.createElement('div'); document.body.appendChild(parent);
        let last = null;
        const ed = new Ed(parent, { seed: [], onChange: (l) => { last = l; } });
        ed.open();
        const date = parent.querySelector('input[type=date]');
        const text = parent.querySelector('input[type=text]');
        expect(text.maxLength).toBe(80);
        const save = parent.querySelector('.fp-maint-save');
        date.value = '2026-12-01'; text.value = '';
        tap(save);
        expect(parent.querySelector('.fp-maint-msg').textContent).toBe('Enter a date and up to 80 characters');
        expect(last).toBeNull();
        text.value = 'Mag timing';
        tap(save);
        expect(last).toEqual([{ date: '2026-12-01', text: 'Mag timing' }]);
        tap(parent.querySelector('.fp-maint-edit'));
        expect(text.value).toBe('Mag timing');
        text.value = 'Mag timing set';
        tap(save);
        expect(last).toEqual([{ date: '2026-12-01', text: 'Mag timing set' }]);
        tap(parent.querySelector('.fp-maint-del'));
        expect(last).toEqual([]);
        expect(parent.querySelectorAll('.fp-maint-row')).toHaveLength(0);
        ed.close();
        expect(parent.querySelector('.fp-maint')).toBeNull();
    });
    it('deleting another row while editing keeps editing the same entry (Save updates it, never adds)', () => {
        localStorage.setItem(L.KEY, JSON.stringify([
            { date: '2026-09-20', text: 'Oil change' }, { date: '2026-10-01', text: 'Plugs' }, { date: '2026-11-14', text: 'Mags' }]));
        const parent = document.createElement('div'); document.body.appendChild(parent);
        let last = null;
        const ed = new Ed(parent, { seed: [], onChange: (l) => { last = l; } });
        ed.open();
        const text = parent.querySelector('input[type=text]');
        tap(parent.querySelectorAll('.fp-maint-edit')[1]);          // edit Plugs
        expect(text.value).toBe('Plugs');
        tap(parent.querySelectorAll('.fp-maint-del')[0]);           // delete Oil change, above it
        expect(text.value).toBe('Plugs');                           // still editing Plugs
        text.value = 'Plugs rotated';
        tap(parent.querySelector('.fp-maint-save'));
        expect(last).toEqual([{ date: '2026-10-01', text: 'Plugs rotated' }, { date: '2026-11-14', text: 'Mags' }]);
        // and a row below the edited one
        tap(parent.querySelectorAll('.fp-maint-edit')[0]);
        tap(parent.querySelectorAll('.fp-maint-del')[1]);           // delete Mags
        text.value = 'Plugs gapped';
        tap(parent.querySelector('.fp-maint-save'));
        expect(last).toEqual([{ date: '2026-10-01', text: 'Plugs gapped' }]);
    });
    it('deleting the row being edited clears the form; the next Save adds', () => {
        localStorage.setItem(L.KEY, JSON.stringify([{ date: '2026-09-20', text: 'Oil change' }, { date: '2026-10-01', text: 'Plugs' }]));
        const parent = document.createElement('div'); document.body.appendChild(parent);
        let last = null;
        const ed = new Ed(parent, { seed: [], onChange: (l) => { last = l; } });
        ed.open();
        const date = parent.querySelector('input[type=date]');
        const text = parent.querySelector('input[type=text]');
        tap(parent.querySelectorAll('.fp-maint-edit')[1]);
        tap(parent.querySelectorAll('.fp-maint-del')[1]);
        expect(date.value).toBe('');
        expect(text.value).toBe('');
        date.value = '2026-12-01'; text.value = 'Mags';
        tap(parent.querySelector('.fp-maint-save'));
        expect(last).toEqual([{ date: '2026-09-20', text: 'Oil change' }, { date: '2026-12-01', text: 'Mags' }]);
    });
    it('the error message clears on delete and on reopen', () => {
        localStorage.setItem(L.KEY, JSON.stringify([{ date: '2026-09-20', text: 'Oil change' }, { date: '2026-10-01', text: 'Plugs' }]));
        const parent = document.createElement('div'); document.body.appendChild(parent);
        const ed = new Ed(parent, { seed: [] });
        ed.open();
        const msg = () => parent.querySelector('.fp-maint-msg').textContent;
        tap(parent.querySelector('.fp-maint-save'));                // empty form
        expect(msg()).toBe('Enter a date and up to 80 characters');
        tap(parent.querySelectorAll('.fp-maint-del')[0]);
        expect(msg()).toBe('');
        tap(parent.querySelector('.fp-maint-save'));
        expect(msg()).toBe('Enter a date and up to 80 characters');
        ed.close();
        ed.open();
        expect(msg()).toBe('');
    });
});
