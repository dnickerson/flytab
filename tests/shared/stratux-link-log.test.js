// tests/shared/stratux-link-log.test.js
//
// 12-03: with the Stratux unreachable (tablet at home), every reconnect cycle
// logged a "<channel> WS failure" plus a "WS closed code=1006" line for each of
// the four channels -- 991 of the 1,000 DiagLog entries -- and the previous
// flight's entries were evicted. _StratuxLinkLog logs the first failure/close of
// an outage, each new cause once, a "still down" summary every 10 min and one
// "restored" summary with counts. stratux:link-error still fires every time.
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
    it('first failure of an outage is logged verbatim', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('traffic', FAIL_MSG);
        expect(calls()).toEqual([['stratux', 'traffic WS failure: Failed to connect to /192.168.10.1:80']]);
    });

    it('repeats on any channel are counted, not logged', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 50; i++) cycle(L);
        // The first failure (traffic) and the first 1006 close (traffic's line);
        // every other failure/close has a cause already seen.
        expect(msgs()).toEqual([
            'traffic WS failure: Failed to connect to /192.168.10.1:80',
            closeText('traffic'),
        ]);
    });

    it('a failure differing only in numbers is a repeat, not a new cause', () => {
        const { _StratuxLinkLog: L } = load();
        L.failure('traffic', 'failed to connect to /192.168.10.1 (port 80) from /192.168.1.23 (port 41234) after 10000ms');
        L.failure('weather', 'failed to connect to /192.168.10.1 (port 80) from /192.168.1.23 (port 52011) after 10000ms');
        expect(calls()).toHaveLength(1);
    });

    it('a new cause is logged once', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 5; i++) cycle(L);
        DiagLog.log.mockClear();
        L.failure('weather', 'Network is unreachable');
        L.failure('weather', 'Network is unreachable');
        expect(calls()).toEqual([['stratux', 'weather WS failure: Network is unreachable']]);
    });

    it('still-down summary every 10 min carries counts', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 3; i++) cycle(L);          // t = 0: 3 failures + 3 closes per channel
        vi.advanceTimersByTime(600000);
        cycle(L);                                      // t = 10 min: the first call (traffic failure) emits it
        const sums = calls().filter((c) => /still down/.test(c[1]));
        expect(sums).toHaveLength(1);
        expect(sums[0][0]).toBe('stratux');
        expect(sums[0][1]).toBe('Stratux link still down 10 min');
        const d = sums[0][2];
        expect(d.since).toBe('2026-12-03T20:00:00.000Z');
        // At the traffic failure that triggered it: traffic 3 + this one = 4
        // failures, 3 closes; the other channels 3 and 3.
        expect(d.failures).toEqual({ traffic: 4, situation: 3, weather: 3, jsonio: 3 });
        expect(d.closes).toEqual({ traffic: 3, situation: 3, weather: 3, jsonio: 3 });
        // 3*4 + 1 failures, 3*4 closes.
        expect(d.causes).toEqual([
            { text: 'traffic WS failure: Failed to connect to /192.168.10.1:80', count: 13 },
            { text: closeText('traffic'), count: 12 },
        ]);

        vi.advanceTimersByTime(599000);
        cycle(L);                                      // 19 min 59 s since the start: 9 min 59 s since the last summary
        expect(calls().filter((c) => /still down/.test(c[1]))).toHaveLength(1);
        vi.advanceTimersByTime(1000);
        cycle(L);                                      // 20 min
        const sums2 = calls().filter((c) => /still down/.test(c[1]));
        expect(sums2).toHaveLength(2);
        expect(sums2[1][1]).toBe('Stratux link still down 20 min');
        // 3 + 1 + 1 earlier cycles + this traffic failure.
        expect(sums2[1][2].failures.traffic).toBe(6);
    });

    it('restore logs one summary with exact counts', () => {
        const { _StratuxLinkLog: L } = load();
        for (let i = 0; i < 50; i++) { cycle(L); vi.advanceTimersByTime(1000); }   // 50 s, no 10-min summary
        DiagLog.log.mockClear();
        L.up('Traffic WS');
        expect(calls()).toHaveLength(1);
        const [cat, msg, d] = calls()[0];
        expect(cat).toBe('stratux');
        expect(msg).toMatch(/^Stratux link restored after \d+ s \(Traffic WS\)$/);
        expect(msg).toBe('Stratux link restored after 50 s (Traffic WS)');
        expect(d.since).toBe('2026-12-03T20:00:00.000Z');
        expect(d.failures).toEqual({ traffic: 50, situation: 50, weather: 50, jsonio: 50 });
        expect(d.closes).toEqual({ traffic: 50, situation: 50, weather: 50, jsonio: 50 });
        expect(d.causes).toEqual([
            { text: 'traffic WS failure: Failed to connect to /192.168.10.1:80', count: 200 },
            { text: closeText('traffic'), count: 200 },
        ]);
        L.up('situation WS');                          // already closed: nothing more
        expect(calls()).toHaveLength(1);
    });

    it('client_close is logged as before and opens no outage', () => {
        const { _StratuxLinkLog: L } = load();
        L.closed('situation', 1000, 'client_close', 'Situation WS closed code=1000 reason=client_close');
        expect(msgs()).toEqual(['Situation WS closed code=1000 reason=client_close']);
        L.failure('traffic', FAIL_MSG);
        expect(msgs()).toEqual([
            'Situation WS closed code=1000 reason=client_close',
            'traffic WS failure: Failed to connect to /192.168.10.1:80',
        ]);
        // ...and a client_close during an outage is still logged.
        L.closed('situation', 1000, 'client_close', 'Situation WS closed code=1000 reason=client_close');
        expect(calls()).toHaveLength(3);
    });

    it('a second outage after a restore logs its first failure again', () => {
        const { _StratuxLinkLog: L } = load();
        cycle(L);
        cycle(L);
        L.up('Traffic WS');
        DiagLog.log.mockClear();
        cycle(L);
        expect(msgs()).toEqual([
            'traffic WS failure: Failed to connect to /192.168.10.1:80',
            closeText('traffic'),
        ]);
        DiagLog.log.mockClear();
        L.up('Traffic WS');
        // Counts start again from zero: one cycle in this outage.
        expect(calls()[0][2].failures).toEqual({ traffic: 1, situation: 1, weather: 1, jsonio: 1 });
    });

    it('up() with no outage logs nothing', () => {
        const { _StratuxLinkLog: L } = load();
        L.up('Traffic WS');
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

describe('_StratuxLinkLog: what ends an outage (review fix)', () => {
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
        return { client, listeners, opened };
    }

    it('one channel closing while Stratux data keeps flowing: the next data ends the outage', () => {
        const { client, listeners, opened } = nativeClient();
        client._noteData('Situation WS');                 // link healthy, situation data flowing
        DiagLog.log.mockClear();
        const jsonio = opened.find((o) => o.channel === 'jsonio');
        listeners.close({ channel: 'jsonio', session: jsonio.session, code: 1006, reason: REASON });
        expect(msgs().filter((m) => m.startsWith('Jsonio WS closed'))).toHaveLength(1);

        vi.advanceTimersByTime(1000);
        client._noteData('Situation WS');                 // data still arriving
        expect(msgs().filter((m) => /^Stratux link restored after 1 s \(Situation WS\)$/.test(m))).toHaveLength(1);

        // The outage is over, so the next jsonio close is logged again, not swallowed.
        vi.advanceTimersByTime(60000);
        const jsonio2 = opened.filter((o) => o.channel === 'jsonio').at(-1);
        listeners.close({ channel: 'jsonio', session: jsonio2.session, code: 1006, reason: REASON });
        expect(msgs().filter((m) => m.startsWith('Jsonio WS closed'))).toHaveLength(2);
        expect(msgs().some((m) => m.startsWith('Stratux link still down'))).toBe(false);
        client.disconnect();
    });

    it('a traffic socket that opens but brings no data does not end the outage', () => {
        const { client, listeners, opened } = nativeClient();
        const t1 = opened.filter((o) => o.channel === 'traffic')[0];
        listeners.error({ channel: 'traffic', session: t1.session, message: FAIL_MSG });
        listeners.close({ channel: 'traffic', session: t1.session, code: 1006, reason: REASON });
        vi.advanceTimersByTime(2000);                     // traffic reconnect
        const t2 = opened.filter((o) => o.channel === 'traffic')[1];
        listeners.open({ channel: 'traffic', session: t2.session });
        expect(msgs().some((m) => m.startsWith('Stratux link restored'))).toBe(false);
        // Drops again at once: same cause, still one outage, so not logged again.
        listeners.error({ channel: 'traffic', session: t2.session, message: FAIL_MSG });
        listeners.close({ channel: 'traffic', session: t2.session, code: 1006, reason: REASON });
        expect(msgs().filter((m) => m.includes('traffic WS failure'))).toHaveLength(1);
        expect(msgs().filter((m) => m.startsWith('Traffic WS closed'))).toHaveLength(1);
        client.disconnect();
    });
});
