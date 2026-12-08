// tests/shared/stratux-link-log.test.js
//
// 12-03: with the Stratux unreachable (tablet at home), every reconnect cycle
// logged a "<channel> WS failure" plus a "WS closed code=1006" line for each of
// the four channels -- 991 of the 1,000 DiagLog entries -- and the previous
// flight's entries were evicted. _StratuxLinkLog logs the first failure/close of
// // each channel's outage, each new cause on that channel once, a "still down"
// summary (10, 20, 40, then every 60 min) and a "restored" line when that
// channel's own data arrives. stratux:link-error still fires every time.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';

global.WebSocket     = class { constructor() {} close() {} static OPEN = 1; static CLOSED = 3; };
global.CockpitConfig = { raw: {} };
global.Settings      = { stratuxIp: '192.168.10.1', ownshipModeS: '000000' };
global.TrafficDiag   = { wsEvent: vi.fn() };

const src = readFileSync('web/shared/stratux-client.js', 'utf8');
const load = () => new Function(src + '\nreturn { StratuxClient, _StratuxLinkLog };')();

const CHANNELS = ['traffic', 'situation', 'weather', 'jsonio'];
const FAIL_MSG = 'Failed to connect to /192.168.10.1:80';
const REASON = 'ping_timeout_or_network_failure';
// The callers' existing close lines (traffic's is worded differently).
const closeText = (ch, code = 1006, reason = REASON) => ch === 'traffic'
    ? `Traffic WS closed, reconnecting traffic only… code=${code} reason=${reason}`
    : `${ch[0].toUpperCase()}${ch.slice(1)} WS closed code=${code} reason=${reason}`;

const calls = () => DiagLog.log.mock.calls;
const msgs = () => calls().map((c) => c[1]);

/** One reconnect cycle in which all four channels fail and close. */
function cycle(L) {
    for (const ch of CHANNELS) {
        L.failure(ch, FAIL_MSG);
        L.closed(ch, 1006, REASON, closeText(ch));
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T20:00:00Z'));
    global.DiagLog = { log: vi.fn() };
    global.fetch = vi.fn(() => Promise.reject(new Error('no network in test')));
});

afterEach(() => {
    vi.useRealTimers();
    delete global.fetch;
    delete global.Capacitor;
});

describe('_StratuxLinkLog', () => {
    it('first failure of a channel outage is logged verbatim', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('traffic', FAIL_MSG);
        expect(calls()).toEqual([['stratux', 'traffic WS failure: Failed to connect to /192.168.10.1:80']]);
    });

    it('each channel logs its first failure and close once; repeats are counted, not logged', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 50; i++) cycle(L);
        expect(msgs()).toEqual(CHANNELS.flatMap((ch) => [`${ch} WS failure: ${FAIL_MSG}`, closeText(ch)]));
    });

    it('a failure differing only in numbers is a repeat on the same channel', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('traffic', 'failed to connect to /192.168.10.1 (port 80) from /192.168.1.23 (port 41234) after 10000ms');
        L.failure('traffic', 'failed to connect to /192.168.10.1 (port 80) from /192.168.1.23 (port 52011) after 10000ms');
        expect(calls()).toHaveLength(1);
    });

    it('the same cause on another channel is logged for that channel (review finding 3)', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('weather', 'Expected HTTP 101 response but was 404');
        L.failure('jsonio', 'Expected HTTP 101 response but was 404');
        expect(msgs()).toEqual([
            'weather WS failure: Expected HTTP 101 response but was 404',
            'jsonio WS failure: Expected HTTP 101 response but was 404',
        ]);
    });

    it('a new cause on a channel is logged once', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 5; i++) cycle(L);
        DiagLog.log.mockClear();
        L.failure('weather', 'Network is unreachable');
        L.failure('weather', 'Network is unreachable');
        expect(calls()).toEqual([['stratux', 'weather WS failure: Network is unreachable']]);
    });

    it('still-down summary at 10 min carries per-channel counts and causes', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 3; i++) cycle(L);          // t = 0: 3 failures + 3 closes per channel
        vi.advanceTimersByTime(600000);
        cycle(L);                                      // t = 10 min: the first call (traffic failure) emits it
        const sums = calls().filter((c) => /still down/.test(c[1]));
        expect(sums).toHaveLength(1);
        expect(sums[0][0]).toBe('stratux');
        expect(sums[0][1]).toBe('Stratux link still down 10 min: traffic, situation, weather, jsonio');
        const d = sums[0][2];
        // At the traffic failure that triggered it: traffic 4 failures, the rest 3.
        expect(d.traffic).toEqual({
            since: '2026-12-03T20:00:00.000Z', failures: 4, closes: 3,
            causes: [{ text: `traffic WS failure: ${FAIL_MSG}`, count: 4 }, { text: closeText('traffic'), count: 3 }],
        });
        expect(d.jsonio).toEqual({
            since: '2026-12-03T20:00:00.000Z', failures: 3, closes: 3,
            causes: [{ text: `jsonio WS failure: ${FAIL_MSG}`, count: 3 }, { text: closeText('jsonio'), count: 3 }],
        });
    });

    it('summaries back off: 10, 20 (30 total), 40 (70 total), then every 60 min (review finding 5)', () => {
        const { _StratuxLinkLog: L } = load();
        cycle(L);
        const at = [];
        for (let m = 1; m <= 200; m++) {                // one cycle a minute for 200 min
            vi.advanceTimersByTime(60000);
            const before = calls().length;
            cycle(L);
            if (calls().slice(before).some((c) => /still down/.test(c[1]))) at.push(m);
        }
        // 10, 10+20, 30+40, then +60 each.
        expect(at).toEqual([10, 30, 70, 130, 190]);
        expect(calls().filter((c) => /still down/.test(c[1])).at(-1)[1]).toMatch(/^Stratux link still down 190 min: /);
    });

    it("a channel's own data ends only that channel's outage, with its counts", () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 50; i++) { cycle(L); vi.advanceTimersByTime(1000); }   // 50 s
        DiagLog.log.mockClear();
        L.up('traffic');
        expect(calls()).toEqual([['stratux', 'traffic WS restored after 50 s', {
            since: '2026-12-03T20:00:00.000Z', failures: 50, closes: 50,
            causes: [{ text: `traffic WS failure: ${FAIL_MSG}`, count: 50 }, { text: closeText('traffic'), count: 50 }],
        }]]);
        L.up('traffic');                               // already up: nothing more
        expect(calls()).toHaveLength(1);
        // weather is still down: its repeats stay quiet
        L.failure('weather', FAIL_MSG);
        expect(calls()).toHaveLength(1);
    });

    it('a channel that keeps failing while another channel has data stays one quiet outage (review finding 1)', () => {
        const { _StratuxLinkLog: L } = load();
        for (let s = 0; s < 3600; s++) {               // 1 h: situation data every second, weather fails every 30 s
            L.up('situation');
            if (s % 30 === 0) { L.failure('weather', FAIL_MSG); L.closed('weather', 1006, REASON, closeText('weather')); }
            vi.advanceTimersByTime(1000);
        }
        // first failure + first close, then summaries at 10, 30 min only (next would be 70)
        expect(msgs()).toEqual([
            `weather WS failure: ${FAIL_MSG}`, closeText('weather'),
            'Stratux link still down 10 min: weather', 'Stratux link still down 30 min: weather',
        ]);
    });

    it('reset() (a new connect) logs what was open and starts fresh (review finding 2)', () => {
        const { _StratuxLinkLog: L } = load();
        cycle(L);
        DiagLog.log.mockClear();
        L.reset();
        expect(calls()).toHaveLength(1);
        expect(calls()[0][1]).toBe('Stratux link outage tracking restarted (reconnect): traffic, situation, weather, jsonio');
        expect(calls()[0][2].traffic.failures).toBe(1);
        DiagLog.log.mockClear();
        L.failure('traffic', 'Failed to connect to /10.0.0.5:80');   // the new IP's failure is logged
        expect(msgs()).toEqual(['traffic WS failure: Failed to connect to /10.0.0.5:80']);
    });

    it('reset() with nothing down logs nothing', () => {
        const { _StratuxLinkLog: L } = load();
        L.reset();
        expect(calls()).toHaveLength(0);
    });

    it('client_close is logged as before and opens no outage', () => {
        const { _StratuxLinkLog: L } = load();
        L.closed('situation', 1000, 'client_close', 'Situation WS closed code=1000 reason=client_close');
        expect(msgs()).toEqual(['Situation WS closed code=1000 reason=client_close']);
        L.failure('situation', FAIL_MSG);
        L.closed('situation', 1000, 'client_close', 'Situation WS closed code=1000 reason=client_close');
        expect(msgs()).toEqual([
            'Situation WS closed code=1000 reason=client_close',
            `situation WS failure: ${FAIL_MSG}`,
            'Situation WS closed code=1000 reason=client_close',
        ]);
    });

    it('a second outage after a restore logs its first failure again, counts from zero', () => {
        const { _StratuxLinkLog: L } = load();
        cycle(L); cycle(L);
        L.up('traffic');
        DiagLog.log.mockClear();
        cycle(L);
        expect(msgs()).toEqual([`traffic WS failure: ${FAIL_MSG}`, closeText('traffic')]);
        DiagLog.log.mockClear();
        L.up('traffic');
        expect(calls()[0][2].failures).toBe(1);
    });

    it('up() with no outage logs nothing', () => {
        const { _StratuxLinkLog: L } = load();
        L.up('traffic');
        expect(calls()).toHaveLength(0);
    });
});

describe('_StratuxLinkLog wiring (native StratuxWS bus)', () => {
    it('stratux:link-error fires on every failure; DiagLog gets the first only; traffic reconnect delay unchanged', () => {
        const listeners = {};
        const opened = [];
        global.Capacitor = { Plugins: { StratuxWS: {
            addListener: (type, fn) => { listeners[type] = fn; },
            open: (args) => opened.push({ channel: args.channel, session: args.session }),
            close: vi.fn(),
        } } };
        const { StratuxClient } = load();
        const linkErrors = [];
        const onLinkError = (e) => linkErrors.push(e.detail.channel);
        window.addEventListener('stratux:link-error', onLinkError);
        const client = new StratuxClient();
        client.connect();

        const trafficSessions = () => opened.filter((o) => o.channel === 'traffic');
        const fail = (o) => {
            listeners.error({ channel: o.channel, session: o.session, message: FAIL_MSG });
            listeners.close({ channel: o.channel, session: o.session, code: 1006, reason: REASON });
        };

        expect(trafficSessions()).toHaveLength(1);
        fail(trafficSessions()[0]);
        // Traffic reconnect uses _reconnectDelay (2000 ms at first), as before.
        vi.advanceTimersByTime(1999);
        expect(trafficSessions()).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(trafficSessions()).toHaveLength(2);
        fail(trafficSessions()[1]);

        expect(linkErrors.filter((c) => c === 'traffic')).toHaveLength(2);
        expect(msgs().filter((m) => m.includes('traffic WS failure'))).toHaveLength(1);
        expect(msgs().filter((m) => m.startsWith('Traffic WS closed'))).toHaveLength(1);

        window.removeEventListener('stratux:link-error', onLinkError);
        client.disconnect();
    });
});

describe('_StratuxLinkLog: what ends an outage (wiring)', () => {
    // Native bus as in the wiring test; returns the opened sessions and the listeners.
    function nativeClient() {
        const listeners = {};
        const opened = [];
        global.Capacitor = { Plugins: { StratuxWS: {
            addListener: (type, fn) => { listeners[type] = fn; },
            open: (args) => opened.push({ channel: args.channel, session: args.session }),
            close: vi.fn(),
        } } };
        const { StratuxClient } = load();
        const client = new StratuxClient();
        client.connect();
        const last = (ch) => opened.filter((o) => o.channel === ch).at(-1);
        return { client, listeners, opened, last };
    }

    it('jsonio closing while situation data flows: situation data does not end the jsonio outage', () => {
        const { client, listeners, last } = nativeClient();
        listeners.message({ channel: 'situation', session: last('situation').session, data: '{}' });
        DiagLog.log.mockClear();
        listeners.close({ channel: 'jsonio', session: last('jsonio').session, code: 1006, reason: REASON });
        vi.advanceTimersByTime(1000);
        listeners.message({ channel: 'situation', session: last('situation').session, data: '{}' });
        client._noteData('GDL 90');
        expect(msgs().some((m) => /restored/.test(m))).toBe(false);
        vi.advanceTimersByTime(60000);                 // jsonio reconnects and drops again: same cause, quiet
        listeners.close({ channel: 'jsonio', session: last('jsonio').session, code: 1006, reason: REASON });
        expect(msgs().filter((m) => m.startsWith('Jsonio WS closed'))).toHaveLength(1);
        client.disconnect();
    });

    it("a jsonio message (even one skipped as a broadcast) ends jsonio's outage", () => {
        const { client, listeners, last } = nativeClient();
        listeners.close({ channel: 'jsonio', session: last('jsonio').session, code: 1006, reason: REASON });
        vi.advanceTimersByTime(60000);
        listeners.open({ channel: 'jsonio', session: last('jsonio').session });
        expect(msgs().some((m) => /restored/.test(m))).toBe(false);   // open alone does not count
        listeners.message({ channel: 'jsonio', session: last('jsonio').session, data: '{"Icao_addr":1}' });
        expect(msgs().filter((m) => /^jsonio WS restored after \d+ s$/.test(m))).toHaveLength(1);
        client.disconnect();
    });

    it('each channel ends its own outage on its own message', () => {
        const { client, listeners, last } = nativeClient();
        for (const ch of CHANNELS) {
            listeners.error({ channel: ch, session: last(ch).session, message: FAIL_MSG });
            listeners.close({ channel: ch, session: last(ch).session, code: 1006, reason: REASON });
        }
        vi.advanceTimersByTime(70000);                 // every channel has reconnected
        for (const ch of CHANNELS) {
            listeners.open({ channel: ch, session: last(ch).session });
            listeners.message({ channel: ch, session: last(ch).session, data: '{}' });
        }
        expect(msgs().filter((m) => /WS restored after/.test(m)).map((m) => m.split(' ')[0])).toEqual(CHANNELS);
        client.disconnect();
    });

    it('connect() resets the tracking, so a new address\'s failure is logged', () => {
        const { client, listeners, last } = nativeClient();
        listeners.error({ channel: 'traffic', session: last('traffic').session, message: FAIL_MSG });
        client.disconnect();
        DiagLog.log.mockClear();
        client.connect();
        expect(msgs().some((m) => m.startsWith('Stratux link outage tracking restarted (reconnect): traffic'))).toBe(true);
        listeners.error({ channel: 'traffic', session: last('traffic').session, message: FAIL_MSG });
        expect(msgs().filter((m) => m.includes('traffic WS failure'))).toHaveLength(1);
        client.disconnect();
    });
});

describe('the Stratux connection does not depend on the logging (rock solid)', () => {
    // A DiagLog that throws on every call: connecting, reconnecting, link-error and data
    // handling must all go on as if logging worked.
    function nativeClient() {
        const listeners = {};
        const opened = [];
        global.Capacitor = { Plugins: { StratuxWS: {
            addListener: (type, fn) => { listeners[type] = fn; },
            open: (args) => opened.push({ channel: args.channel, session: args.session }),
            close: vi.fn(),
        } } };
        const { StratuxClient, _StratuxLinkLog } = load();
        return { StratuxClient, _StratuxLinkLog, listeners, opened };
    }

    it('_StratuxLinkLog never throws, even when DiagLog does', () => {
        const { _StratuxLinkLog: L } = nativeClient();
        global.DiagLog = { log: vi.fn(() => { throw new Error('quota'); }) };
        expect(() => {
            L.failure('traffic', FAIL_MSG);
            L.failure(undefined, undefined);
            L.closed('situation', 1006, REASON, 'x');
            L.closed('situation', 1000, 'client_close', 'y');
            vi.advanceTimersByTime(600000);
            L.closed('situation', 1006, REASON, 'x');   // summary path
            L.up('traffic');
            L.reset();
        }).not.toThrow();
    });

    it('with a throwing DiagLog: all channels open, reconnect after close, link-error fires, data marks connected', () => {
        const { StratuxClient, listeners, opened } = nativeClient();
        const client = new StratuxClient();
        // Throw on every line the link log writes. (The client's other DiagLog calls are
        // unchanged from main, and DiagLog.log itself catches its storage errors.)
        const LINK = /WS failure|WS closed|restored after|still down|tracking restarted/;
        const thrown = [];
        global.DiagLog = { log: vi.fn((cat, msg) => { if (LINK.test(String(msg))) { thrown.push(msg); throw new Error('quota'); } }) };
        client.connect();
        for (const ch of CHANNELS) expect(opened.filter((o) => o.channel === ch)).toHaveLength(1);

        const linkErrors = [];
        const onLE = (e) => linkErrors.push(e.detail.channel);
        window.addEventListener('stratux:link-error', onLE);
        for (const ch of CHANNELS) {
            const o = opened.filter((x) => x.channel === ch).at(-1);
            listeners.error({ channel: ch, session: o.session, message: FAIL_MSG });
            listeners.close({ channel: ch, session: o.session, code: 1006, reason: REASON });
        }
        expect(linkErrors).toEqual(CHANNELS);
        vi.advanceTimersByTime(70000);                // every channel's reconnect has run
        for (const ch of CHANNELS) expect(opened.filter((o) => o.channel === ch).length).toBeGreaterThanOrEqual(2);

        // connect() again (IP change) with an outage open: reset() runs, connect completes
        client.disconnect();
        const before = opened.length;
        client.connect();
        expect(opened.length - before).toBe(4);

        // the new situation socket drops (outage open), reconnects, and data arrives:
        // still handled, marks the link connected, and the restore line was attempted
        const s0 = opened.filter((o) => o.channel === 'situation').at(-1);
        listeners.close({ channel: 'situation', session: s0.session, code: 1006, reason: REASON });
        vi.advanceTimersByTime(70000);
        const s = opened.filter((o) => o.channel === 'situation').at(-1);
        expect(s.session).not.toBe(s0.session);
        listeners.open({ channel: 'situation', session: s.session });
        listeners.message({ channel: 'situation', session: s.session, data: JSON.stringify({ GPSLatitude: 34.7, GPSLongitude: -80.8 }) });
        expect(client._lastSituationMsgAt).toBe(Date.now());
        expect(client._connected).toBe(true);
        // the logger really did throw on the way (failures, closes, restart, restore)
        expect(thrown.some((m) => /WS failure/.test(m))).toBe(true);
        expect(thrown.some((m) => /tracking restarted/.test(m))).toBe(true);
        expect(thrown.some((m) => /situation WS restored/.test(m))).toBe(true);
        window.removeEventListener('stratux:link-error', onLE);
        client.disconnect();
    });
});

describe('a channel that opens and stays open with no data (review finding: silent channels)', () => {
    // /traffic sends nothing without targets, /weather nothing without a FIS-B uplink: a
    // socket open for STABLE_MS counts as up, so a later drop is a new, logged outage.
    it('open 2 min, then the same drop: logged again with the earlier outage closed', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('traffic', FAIL_MSG);
        L.closed('traffic', 1006, REASON, closeText('traffic'));
        vi.advanceTimersByTime(30000);
        L.opened('traffic');
        vi.advanceTimersByTime(120000);                // open and silent for 2 min
        DiagLog.log.mockClear();
        L.failure('traffic', FAIL_MSG);
        expect(msgs()).toEqual([
            'traffic WS restored after 30 s (open 120 s, no data)',
            `traffic WS failure: ${FAIL_MSG}`,
        ]);
        expect(calls()[0][2]).toEqual({
            since: '2026-12-03T20:00:00.000Z', failures: 1, closes: 1,
            causes: [{ text: `traffic WS failure: ${FAIL_MSG}`, count: 1 }, { text: closeText('traffic'), count: 1 }],
        });
    });

    it('open less than 2 min before the drop: still the same outage, not logged', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('traffic', FAIL_MSG);
        L.opened('traffic');
        vi.advanceTimersByTime(119000);
        DiagLog.log.mockClear();
        L.failure('traffic', FAIL_MSG);
        expect(calls()).toHaveLength(0);
    });

    it('the open time is per socket: a close clears it', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('weather', FAIL_MSG);
        L.opened('weather');
        L.closed('weather', 1006, REASON, closeText('weather'));   // dropped at once
        vi.advanceTimersByTime(300000);                             // 5 min with no new open
        DiagLog.log.mockClear();
        L.failure('weather', FAIL_MSG);
        expect(msgs().filter((m) => /restored|WS failure/.test(m))).toEqual([]);
    });

    it('opened() with no outage logs nothing; wiring: onopen reports it', () => {
        const listeners = {};
        const opened = [];
        global.Capacitor = { Plugins: { StratuxWS: {
            addListener: (type, fn) => { listeners[type] = fn; },
            open: (args) => opened.push({ channel: args.channel, session: args.session }),
            close: vi.fn(),
        } } };
        const { StratuxClient } = load();
        const client = new StratuxClient();
        client.connect();
        const w0 = opened.filter((o) => o.channel === 'weather').at(-1);
        listeners.close({ channel: 'weather', session: w0.session, code: 1006, reason: REASON });
        vi.advanceTimersByTime(70000);
        const w1 = opened.filter((o) => o.channel === 'weather').at(-1);
        listeners.open({ channel: 'weather', session: w1.session });
        vi.advanceTimersByTime(120000);
        DiagLog.log.mockClear();
        listeners.close({ channel: 'weather', session: w1.session, code: 1006, reason: REASON });
        expect(msgs()).toEqual(['weather WS restored after 70 s (open 120 s, no data)', closeText('weather')]);
        client.disconnect();
    });
});
