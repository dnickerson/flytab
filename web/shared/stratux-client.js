/**
 * FlyTab — Stratux WebSocket Client
 * Direct WebSocket connection to Stratux at 192.168.10.1.
 * No HTTPS proxy — Android connects directly via HTTP/WS to Stratux.
 * Auto-reconnect with exponential backoff.
 * Fires DOM events: stratux:traffic, stratux:situation, stratux:connect, stratux:disconnect,
 *   stratux:stale, stratux:fresh, stratux:weather, stratux:nexrad, stratux:fisb-frame
 *
 * Transport: prefers the native StratuxWS Capacitor plugin (OkHttp under the hood,
 * with TCP keepalive and WebSocket protocol-level pings). Falls back to the
 * browser WebSocket API when running outside Capacitor. The browser API can't
 * detect half-closed connections, which manifests in flight as readyState=OPEN
 * forever after a network glitch with no onclose firing.
 */

// One global event router for the StratuxWS plugin: a single addListener per
// event type, dispatched to the active wrapper for each channel via session id
// (so events from a closed socket can't be misrouted to its replacement).
const _StratuxNativeBus = (() => {
    const native = (typeof Capacitor !== 'undefined' && Capacitor.Plugins && Capacitor.Plugins.StratuxWS)
        ? Capacitor.Plugins.StratuxWS : null;
    if (!native) return null;
    const sessions = new Map(); // channel → { id, handlers }
    const route = (type) => (ev) => {
        const s = sessions.get(ev.channel);
        if (!s || s.id !== ev.session) return;  // stale event from a replaced socket
        const h = s.handlers[type];
        if (h) h(ev);
    };
    native.addListener('open',    route('onopen'));
    native.addListener('message', route('onmessage'));
    native.addListener('close',   route('onclose'));
    native.addListener('error',   route('onerror'));
    let nextId = 1;
    return {
        attach(channel, handlers) {
            const id = String(nextId++);
            sessions.set(channel, { id, handlers });
            return id;
        },
        detach(channel, id) {
            const s = sessions.get(channel);
            if (s && s.id === id) sessions.delete(channel);
        },
        open(channel, url, session, ping) { native.open({ channel, url, session, ping }); },
        close(channel)              { native.close({ channel }); },
    };
})();

// One global router for the StratuxUDP plugin (GDL 90 over UDP). When this
// is available the client uses it for ownship + traffic and skips the WS
// /traffic and /situation channels entirely. FIS-B weather (/weather and
// /jsonio) keeps using the WS — GDL 90 doesn't carry pre-parsed FIS-B.
const _StratuxUdpBus = (() => {
    const native = (typeof Capacitor !== 'undefined' && Capacitor.Plugins && Capacitor.Plugins.StratuxUDP)
        ? Capacitor.Plugins.StratuxUDP : null;
    if (!native) return null;
    let attached = null;
    native.addListener('situation', (ev) => { if (attached && attached.onSituation) attached.onSituation(ev); });
    native.addListener('traffic',   (ev) => { if (attached && attached.onTraffic)   attached.onTraffic(ev); });
    native.addListener('heartbeat', (ev) => { if (attached && attached.onHeartbeat) attached.onHeartbeat(ev); });
    return {
        start(port) { return native.start({ port }); },
        stop()      { return native.stop(); },
        attach(handlers) { attached = handlers; },
        detach()         { attached = null; },
    };
})();

// DiagLog for Stratux link failures, per channel. With the Stratux unreachable
// every reconnect cycle used to log a "WS failure" plus a "WS closed code=1006"
// line per channel -- ~1,000 entries an hour at home (12-03), evicting the
// previous flight's entries. Now each channel's outage logs its first
// failure/close and each new cause on that channel once; one "still down"
// summary covers every down channel (10, 20, 40, then every 60 min); a channel's
// outage ends with one "restored" line when that channel's own message arrives
// (a socket merely opening doesn't count, and another channel's data doesn't
// either: one channel can keep failing while the others flow). connect() resets
// the tracking (new address). Counts and causes are in `d`. Deliberate closes
// (code 1000 client_close) are logged as before. Logging only: reconnects and
// stratux:link-error are not affected. Every entry point swallows its own errors
// (_guard): these calls sit in front of reconnect scheduling, link-error and
// message handling, and the connection must never depend on the logging.
const _StratuxLinkLog = (() => {
    const SUMMARY_MS = [600000, 1200000, 2400000, 3600000];   // then every 60 min
    const STABLE_MS = 120000;    // a socket open this long counts as up even with no data (silent /traffic, /weather)
    const down = new Map();      // channel → { since, failures, closes, causes: Map key → {text, count} }
    const openAt = new Map();    // channel → when its current socket opened
    let lastSummary = 0;
    let summaryIdx = 0;

    function _log(msg, d) {
        if (typeof DiagLog === 'undefined') return;
        if (d === undefined) DiagLog.log('stratux', msg);
        else DiagLog.log('stratux', msg, d);
    }

    function _chanSummary(o) {
        return {
            since: new Date(o.since).toISOString(),
            failures: o.failures,
            closes: o.closes,
            causes: [...o.causes.values()].map((c) => ({ text: c.text, count: c.count })),
        };
    }

    function _allSummary() {
        const d = {};
        for (const [ch, o] of down) d[ch] = _chanSummary(o);
        return d;
    }

    // Count one failure/close on `channel`; log `text` if it opens the channel's outage or its cause is new there.
    function _note(kind, channel, key, text) {
        const now = Date.now();
        // This socket was open long enough to count as up: its old outage is over and
        // this drop starts a new one (logged).
        const at = openAt.get(channel);
        openAt.delete(channel);
        const prev = down.get(channel);
        if (prev && at !== undefined && now - at >= STABLE_MS) {
            down.delete(channel);
            _log(`${channel} WS restored after ${Math.round((at - prev.since) / 1000)} s (open ${Math.round((now - at) / 1000)} s, no data)`, _chanSummary(prev));
        }
        if (down.size === 0) { lastSummary = now; summaryIdx = 0; }
        let o = down.get(channel);
        if (!o) { o = { since: now, failures: 0, closes: 0, causes: new Map() }; down.set(channel, o); }
        if (kind === 'failure') o.failures++; else o.closes++;
        const cause = o.causes.get(key);
        if (cause) {
            cause.count++;
        } else {
            o.causes.set(key, { text, count: 1 });
            _log(text);
        }
        const every = SUMMARY_MS[Math.min(summaryIdx, SUMMARY_MS.length - 1)];
        if (now - lastSummary >= every) {
            lastSummary = now;
            summaryIdx++;
            const first = Math.min(...[...down.values()].map((x) => x.since));
            _log(`Stratux link still down ${Math.floor((now - first) / 60000)} min: ${[...down.keys()].join(', ')}`, _allSummary());
        }
    }

    /** Run `fn`, never throwing: logging must not break the caller's connection code. */
    function _guard(fn) {
        try { fn(); } catch (e) { try { console.error('[StratuxLinkLog]', e); } catch { /* nothing */ } }
    }

    return {
        /** A native socket failure (OkHttp's cause). Causes differing only in numbers (ports, ms) are the same. */
        failure(channel, message) {
            _guard(() => {
                const m = String(message);
                _note('failure', channel, 'failure:' + m.replace(/\d+/g, '#'), `${channel} WS failure: ${m}`);
            });
        },
        /** A socket closed; `text` is the caller's close line, logged verbatim when it is logged. */
        closed(channel, code, reason, text) {
            _guard(() => {
                if (code === 1000 && reason === 'client_close') { _log(text); return; }
                _note('close', channel, `close:${code}:${reason}`, text);
            });
        },
        /** `channel`'s socket opened (not yet proof it's up: see STABLE_MS and up()). */
        opened(channel) {
            _guard(() => { openAt.set(channel, Date.now()); });
        },
        /** A message arrived on `channel`: its outage, if any, is over. */
        up(channel) {
            if (down.size === 0) return;          // the 10 Hz common case: one check, nothing else
            _guard(() => {
                const o = down.get(channel);
                if (!o) return;
                down.delete(channel);
                _log(`${channel} WS restored after ${Math.round((Date.now() - o.since) / 1000)} s`, _chanSummary(o));
            });
        },
        /** StratuxClient.connect(): log what was open and start fresh (the address may have changed). */
        reset() {
            _guard(() => {
                if (down.size === 0) return;
                const d = _allSummary();
                down.clear();                     // cleared even if the log call below fails
                openAt.clear();
                _log(`Stratux link outage tracking restarted (reconnect): ${Object.keys(d).join(', ')}`, d);
            });
        },
    };
})();

// _createStratuxWs returns an object that mimics the surface of the browser
// WebSocket API used by this client (readyState, onopen, onmessage, onclose,
// onerror, close()), backed by the native plugin when available.
function _createStratuxWs(channel, url) {
    const sock = _createStratuxWsRaw(channel, url);
    sock._createdAt = Date.now();   // StratuxClient's watchdog times out a stuck CONNECTING socket
    return sock;
}

function _createStratuxWsRaw(channel, url) {
    if (!_StratuxNativeBus) return new WebSocket(url);
    const ws = {
        url, readyState: 0,            // CONNECTING
        onopen: null, onmessage: null, onclose: null, onerror: null,
        _channel: channel, _sid: '',
        close() {
            if (this.readyState >= 2) return;
            this.readyState = 3;
            _StratuxNativeBus.detach(this._channel, this._sid);
            _StratuxNativeBus.close(this._channel);
            // Mirror the browser WebSocket: close() fires onclose. The native
            // plugin's eventual close event is filtered by session id, so this
            // is the only path that fires for client-initiated closes.
            const cb = this.onclose;
            if (cb) queueMicrotask(() => cb({ code: 1000, reason: 'client_close' }));
        },
    };
    ws._sid = _StratuxNativeBus.attach(channel, {
        onopen:    ()   => { ws.readyState = 1; if (ws.onopen)    ws.onopen({}); },
        onmessage: (ev) => { if (ws.onmessage) ws.onmessage({ data: ev.data }); },
        onclose:   (ev) => {
            if (ws.readyState === 3) return;
            ws.readyState = 3;
            _StratuxNativeBus.detach(channel, ws._sid);
            if (ws.onclose) ws.onclose({ code: ev.code, reason: ev.reason });
        },
        onerror:   (ev) => {
            // The close that follows carries only a catch-all reason; this is the
            // real OkHttp cause (ping timeout vs. network change vs. reset).
            _StratuxLinkLog.failure(channel, ev.message);
            // PositionHealthMonitor shows the latest one in the GPS detail panel.
            if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
                window.dispatchEvent(new CustomEvent('stratux:link-error', { detail: { channel, message: ev.message } }));
            }
            if (ws.onerror) ws.onerror({ message: ev.message });
        },
    });
    // No WebSocket protocol pings on /situation: Stratux's handleSituationWS
    // only Write()s and never Read()s, and golang.org/x/net/websocket only
    // answers a ping from inside Read() — so the pong never comes and OkHttp
    // kills the socket ~60 s after every connect. The situation channel's dead-
    // connection detection is StratuxClient's silence watchdog instead.
    _StratuxNativeBus.open(channel, url, ws._sid, channel !== 'situation');
    return ws;
}

class StratuxClient extends EventTarget {
    constructor() {
        super();
        this._trafficWs = null;
        this._situationWs = null;
        this._weatherWs = null;
        this._jsonioWs = null;
        this._connected = false;
        this._reconnectDelay = 2000;
        this._maxDelay = 30000;
        this._reconnectTimer = null;
        this._statusTimer = null;
        this._towerTimer = null;
        this._situationReconnectTimer = null;
        this._weatherReconnectTimer = null;
        this._jsonioReconnectTimer = null;
        this._disconnected = false;

        // Link health (see _linkWatchdogTick). _lastSituationMsgAt: last time the
        // situation WS opened or delivered a message (silence detection).
        // _lastDataAt: last real Stratux data — a situation WS message or a GDL 90
        // ownship/traffic datagram. Heartbeats don't count: Stratux keeps sending
        // heartbeats to clients it has stopped sending data to.
        this._linkWatchdog = null;
        this._lastTickAt = 0;
        this._lastSituationMsgAt = 0;
        this._lastDataAt = 0;
        this._udpHeartbeatLogged = false;
        // Reconnect backoff for the companion channels (traffic uses _reconnectDelay).
        this._channelDelay = { ...StratuxClient.CHANNEL_BASE_DELAY_MS };

        // Traffic map: icao_addr → target object
        this.traffic = new Map();
        // Latest situation data
        this.situation = null;
        // Last WebSocket situation only: true GPS MSL from one source (GDL 90 situations carry the
        // height above the ellipsoid as alt_msl). Read by the engine-out glide panel.
        this.wsSituation = null;
        // Device status from /getStatus, and when it last arrived (ms; 0 = never)
        this.deviceStatus = null;
        this.deviceStatusAt = 0;
        this._statusFailing = false;

        // "Use the home Stratux" fallback (_checkHomeFallback)
        this._homeFellBack = false;
        this._homeSilentSince = 0;
        this._homeProbe = null;
        this._homeTimer = null;
        // Tower data from /getTowers, and when it last arrived (ms; 0 = never)
        this.towerData = {};
        this.towerDataAt = 0;

        this._purgeInterval = null;

        // When true, _handleSituation only stores AHRS data — GPS events are not dispatched.
        // Set by GpsSource when internal (Android device) GPS is active.
        this._suppressGpsSituation = false;
        this._lastStratuxAhrs = null;

        // Stale-data detection: if no situation (WS or GDL 90) arrives within
        // STALE_MS of _staleRefAt, mark GPS/AHRS data stale. Checked by the link
        // watchdog tick (not a free-running setTimeout) so a JS suspension isn't
        // mistaken for staleness on resume.
        this._stale = false;
        this._staleRefAt = 0;
    }

    /** True when GDL 90 UDP transport is available and active. */
    get udpMode() { return !!_StratuxUdpBus && !this._simMode; }

    connect() {
        this._disconnected = false;
        // Fresh start (also config-editor's disconnect()+connect() on a Stratux IP
        // change): retry at the base delays, not wherever the old backoff got to.
        this._reconnectDelay = 2000;
        this._channelDelay = { ...StratuxClient.CHANNEL_BASE_DELAY_MS };
        // Cancel any pending reconnect timer so the external call and the timer
        // don't both call _connectTraffic() independently.
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `Connecting to Stratux at ${this._wsBase} (sim=${this._simMode}, udp=${this.udpMode})`);
        _StratuxLinkLog.reset();

        // Run UDP (GDL 90) and WS (JSON) in parallel: GDL 90 is the more
        // reliable transport (no connection state, no half-closed problem),
        // but WS is the proven path. Both feed the same _handleTraffic /
        // _handleSituation, keyed by ICAO so duplicate updates are harmless.
        // If either transport fails for any reason, the other keeps the
        // cockpit alive.
        if (this.udpMode) {
            _StratuxUdpBus.attach({
                onSituation: (msg) => { this._noteData('GDL 90'); this._handleSituation(msg, 'gdl90'); },
                onTraffic:   (msg) => { this._noteData('GDL 90'); this._handleTraffic(msg); },
                // A heartbeat alone does NOT mean connected: Stratux sends only
                // heartbeats to a client it considers sleeping (no ICMP echo reply
                // in 10 s, or a recent port-unreachable) — main/network.go
                // collectMessages. Log it once for diagnostics only.
                onHeartbeat: () => {
                    if (!this._udpHeartbeatLogged) {
                        this._udpHeartbeatLogged = true;
                        if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', 'GDL 90: first heartbeat');
                    }
                },
            });
            // Surface a bind failure to the diag log; WS path keeps the cockpit
            // alive in that case but the user should know UDP isn't available.
            Promise.resolve(_StratuxUdpBus.start(4000)).then(
                () => { if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', 'GDL 90 UDP listening on :4000'); },
                (e) => { if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `GDL 90 UDP start failed: ${e?.message || e}`); }
            );
        }
        this._connectTraffic();
        this._connectSituation();
        // FIS-B weather channels connect in BOTH real and sim mode. Real Stratux always
        // served these; the sim bridge (mock-stratux.py) now emits NEXRAD on /jsonio, so
        // sim mode must subscribe too or FIS-B/NEXRAD can never be exercised on the ground.
        this._connectWeather();
        this._connectJsonio();
        if (!this._simMode) {
            // HTTP status/towers polling targets the real Stratux REST API (the sim bridge
            // doesn't serve it), so keep these real-mode only.
            this._pollStatus();
            this._pollTowers();
        }
        this._startPurge();
        this._startLinkWatchdog();
        if (!this._homeTimer) this._homeTimer = setInterval(() => this._checkHomeFallback(), StratuxClient.HOME_CHECK_MS);
        this._homeSilentSince = Date.now();

        // Start the stale window immediately so that if Stratux never connects
        // (e.g. not on the Stratux Wi-Fi network), stratux:stale fires after ~5s
        // and GpsSource auto-fallback can activate device GPS.
        this._stale = false;
        this._staleRefAt = Date.now();
    }

    disconnect() {
        this._disconnected = true;
        if (_StratuxUdpBus) { _StratuxUdpBus.detach(); _StratuxUdpBus.stop(); }
        if (this._trafficWs) { this._trafficWs.close(); this._trafficWs = null; }
        if (this._situationWs) { this._situationWs.close(); this._situationWs = null; }
        if (this._weatherWs) { this._weatherWs.close(); this._weatherWs = null; }
        if (this._jsonioWs) { this._jsonioWs.close(); this._jsonioWs = null; }
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        if (this._situationReconnectTimer) { clearTimeout(this._situationReconnectTimer); this._situationReconnectTimer = null; }
        if (this._weatherReconnectTimer) { clearTimeout(this._weatherReconnectTimer); this._weatherReconnectTimer = null; }
        if (this._jsonioReconnectTimer) { clearTimeout(this._jsonioReconnectTimer); this._jsonioReconnectTimer = null; }
        if (this._purgeInterval) { clearInterval(this._purgeInterval); this._purgeInterval = null; }
        if (this._statusTimer) { clearInterval(this._statusTimer); this._statusTimer = null; }
        if (this._towerTimer) { clearInterval(this._towerTimer); this._towerTimer = null; }
        if (this._linkWatchdog) { clearInterval(this._linkWatchdog); this._linkWatchdog = null; }
        if (this._homeTimer) { clearInterval(this._homeTimer); this._homeTimer = null; }
        this._stale = false;
        this._setConnected(false);
    }

    /** Stratux IP — always direct, never location.hostname.
     *  No fallback: Settings.get() already defaults stratux_ip when unset (#130).
     *  "Use the home Stratux" (MORE → Configuration): the Home Stratux IP instead,
     *  until that falls back to Stratux IP (_checkHomeFallback). */
    get ip() {
        if (this.homeMode === 'home') return String(Settings.homeStratuxIp).trim();
        return Settings.stratuxIp;
    }

    /** 'off' (normal Stratux IP) | 'home' (home Stratux) | 'fallback' (home was
     *  silent, the normal Stratux IP answered: in use until the setting changes). */
    get homeMode() {
        const home = (typeof Settings !== 'undefined' && Settings.useHomeStratux)
            ? String(Settings.homeStratuxIp ?? '').trim() : '';
        if (!home) return 'off';
        return this._homeFellBack ? 'fallback' : 'home';
    }

    /** The setting or the home address changed: try the home Stratux again. */
    resetHomeFallback() {
        this._homeFellBack = false;
        this._homeSilentSince = Date.now();
    }

    /** Last time the address in use answered: its situation WS (open or a
     *  message), its /getStatus, or an open traffic WS. _homeSilentSince (connect,
     *  reset) gives it HOME_FALLBACK_AFTER_MS to start answering. */
    _homeAnsweredAt(now = Date.now()) {
        const traffic = this._trafficWs && this._trafficWs.readyState === WebSocket.OPEN ? now : 0;
        return Math.max(this._homeSilentSince || 0, this._lastSituationMsgAt || 0, this.deviceStatusAt || 0, traffic);
    }

    /**
     * "Use the home Stratux" left on in the aircraft must not cost GPS, traffic or
     * FIS-B: when the home Stratux has sent nothing for HOME_FALLBACK_AFTER_MS and
     * the normal Stratux IP answers /getStatus, switch to it (and stay there).
     */
    _checkHomeFallback() {
        if (this.homeMode !== 'home' || this._disconnected || this._homeProbe) return;
        const now = Date.now();
        // Only what came from the home address counts. GDL 90 (UDP) is taken from
        // any sender, so in the aircraft its GDL 90 kept "connected" true and this
        // never fell back: FIS-B, status and towers stayed on the home address
        // all flight (review 2026-10-29).
        const answered = this._homeAnsweredAt(now);
        if (now - answered < StratuxClient.HOME_FALLBACK_AFTER_MS) return;
        const flightIp = Settings.stratuxIp;
        this._homeProbe = fetch(`http://${flightIp}/getStatus`, { cache: 'no-store', signal: AbortSignal.timeout(StratuxClient.HTTP_TIMEOUT_MS) })
            .then((r) => {
                if (!r.ok || this.homeMode !== 'home' || this._disconnected) return;
                const at = this._homeAnsweredAt(Date.now());
                if (Date.now() - at < StratuxClient.HOME_FALLBACK_AFTER_MS) return;     // the home Stratux answered meanwhile
                this._homeFellBack = true;
                if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `Home Stratux ${Settings.homeStratuxIp} silent ${Math.round((Date.now() - at) / 1000)} s; ${flightIp} answers — using it`);
                this.disconnect();
                this.connect();
            })
            .catch(() => { /* not there either: keep trying the home Stratux */ })
            .finally(() => { this._homeProbe = null; });
    }

    /** True when cockpit-config.json has simMode: true */
    get _simMode() {
        return !!(CockpitConfig.raw.simMode);
    }

    /** WebSocket base (host:port) — uses bridge in sim mode */
    get _wsBase() {
        if (this._simMode) {
            const cfg = CockpitConfig.raw;
            const bridgeIp   = cfg.simBridgeIp   || '10.0.2.2'; // Android emulator host
            const bridgePort = cfg.simBridgePort  || 5678;
            return `${bridgeIp}:${bridgePort}`;
        }
        return this.ip;
    }

    /**
     * WebSocket URL — direct ws:// to Stratux.
     * No HTTPS proxy needed — Android is a native app, no mixed-content restrictions.
     */
    _wsUrl(stratuxPath) {
        return `ws://${this._wsBase}${stratuxPath}`;
    }

    // ========== Traffic WebSocket ==========

    _connectTraffic() {
        // A pending traffic reconnect belongs to the socket being replaced. Left
        // set, it would make _scheduleTrafficReconnect skip scheduling for the
        // NEW socket (`if (this._reconnectTimer) return`), then no-op on its own
        // identity check — stranding traffic closed with nothing to retry it.
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        if (this._trafficWs) {
            this._trafficWs.onclose = null;
            this._trafficWs.onerror = null;
            this._trafficWs.close();
        }
        const url = this._wsUrl('/traffic');
        try {
            this._trafficWs = _createStratuxWs('traffic', url);
        } catch { this._scheduleReconnect(); return; }

        this._trafficWs.onopen = () => {
            this._reconnectDelay = 2000;
            this._setConnected(true);
            if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', 'Traffic WS connected');
            _StratuxLinkLog.opened('traffic');
        };

        this._trafficWs.onmessage = (e) => {
            _StratuxLinkLog.up('traffic');
            try {
                const msg = JSON.parse(e.data);
                this._handleTraffic(msg);
            } catch { /* ignore malformed */ }
        };

        // Same stale-onclose race as situation/weather/jsonio (see _connectSituation
        // for the full explanation) — disconnect()+connect() can leave a deferred
        // onclose from the just-replaced socket to fire after a new one is live.
        const trafficWsRef = this._trafficWs;
        this._trafficWs.onclose = (e) => {
            _StratuxLinkLog.closed('traffic', e?.code, e?.reason || '', `Traffic WS closed, reconnecting traffic only… code=${e?.code} reason=${e?.reason || ''}`);
            if (!this._disconnected && this._trafficWs === trafficWsRef) {
                this._scheduleTrafficReconnect(trafficWsRef);
            }
        };
        this._trafficWs.onerror = () => { /* onclose will fire */ };
    }

    _handleTraffic(msg) {
        const icao = msg.Icao_addr;
        if (!icao) return;

        // Filter own-ship. Read from Settings (localStorage + JSON.parse) at most
        // every 5 s, not on every traffic message (~100/s with busy traffic).
        const now = Date.now();
        if (this._ownHex == null || now - (this._ownHexAt || 0) > 5000) {
            this._ownHex = String(Settings.ownshipModeS || '').toUpperCase();
            this._ownHexAt = now;
        }
        const ownHex = this._ownHex;
        if (icao.toString(16).toUpperCase().padStart(6, '0') === ownHex) return;

        const target = {
            icao_addr: icao,
            hex: icao.toString(16).toUpperCase().padStart(6, '0'),
            callsign: (msg.Tail || '').trim(),
            lat: msg.Lat,
            lon: msg.Lng,
            alt: msg.Alt,
            track: msg.Track,
            speed: msg.Speed,
            vvel: msg.Vvel,
            squawk: msg.Squawk,
            on_ground: msg.OnGround,
            age: msg.Age,
            last_seen: Date.now(),
            extrapolated: msg.ExtrapolatedPosition || false,
            signal_level: msg.SignalLevel,
            target_type: msg.TargetType,
        };

        this.traffic.set(icao, target);
        this.dispatchEvent(new CustomEvent('stratux:traffic', { detail: target }));
    }

    // ========== Situation WebSocket ==========

    _connectSituation() {
        if (this._situationWs) { this._situationWs.close(); }
        const url = this._wsUrl('/situation');
        try {
            this._situationWs = _createStratuxWs('situation', url);
        } catch { return; }

        this._situationWs.onopen = () => {
            this._lastSituationMsgAt = Date.now();
            this._channelDelay.situation = StratuxClient.CHANNEL_BASE_DELAY_MS.situation;
            _StratuxLinkLog.opened('situation');
        };

        this._situationWs.onmessage = (e) => {
            _StratuxLinkLog.up('situation');
            this._lastSituationMsgAt = Date.now();
            this._noteData('situation WS');
            try {
                const msg = JSON.parse(e.data);
                this._handleSituation(msg);
            } catch { /* ignore */ }
        };

        // Capture this specific socket instance so the handler below can tell
        // "this onclose belongs to the socket that's still current" from "this
        // onclose belongs to a socket that's already been replaced" — _disconnected
        // alone can't: connect() resets it synchronously, and _createStratuxWs's
        // close() defers firing onclose via queueMicrotask, so a stale onclose from
        // a socket disconnect() already closed can fire AFTER a synchronous
        // disconnect()+connect() cycle (e.g. config-editor.js's Stratux-IP-change
        // handler) has already reset the flag and stood up a brand-new socket.
        const situationWsRef = this._situationWs;
        this._situationWs.onclose = (e) => {
            _StratuxLinkLog.closed('situation', e?.code, e?.reason || '', `Situation WS closed code=${e?.code} reason=${e?.reason || ''}`);
            // Always reconnect (with backoff) while the client is running — not only
            // when the traffic WS happens to be OPEN at this instant, which used to
            // strand the situation channel closed with nothing to bring it back.
            if (!this._disconnected && this._situationWs === situationWsRef) {
                this._situationReconnectTimer = setTimeout(() => {
                    this._situationReconnectTimer = null;
                    // Guard: never reconnect if disconnect() ran, or this socket was
                    // replaced (e.g. by the traffic reconnect path), while pending.
                    if (!this._disconnected && this._situationWs === situationWsRef) {
                        this._connectSituation();
                    }
                }, this._nextChannelDelay('situation'));
            }
        };
    }

    /**
     * @param {object} msg       Stratux /situation JSON, or the GDL 90 plugin's equivalent
     * @param {'ws'|'gdl90'} [transport]
     */
    _handleSituation(msg, transport = 'ws') {
        // Always reset stale timer first — even during GPS suppression — so a Stratux
        // power-off/restart recovers without requiring a full WebSocket connect cycle.
        const wasStale = this._stale;
        this._stale = false;
        this._staleRefAt = Date.now();

        // When internal GPS is active, only extract AHRS data from Stratux —
        // do NOT overwrite situation or dispatch event (GpsSource handles that).
        if (this._suppressGpsSituation) {
            this._lastStratuxAhrs = {
                alt_baro: msg.BaroPressureAltitude,
                pitch: msg.AHRSPitch,
                roll: msg.AHRSRoll,
                g_load: msg.AHRSGLoad,
                g_load_min: msg.AHRSGLoadMin,
                g_load_max: msg.AHRSGLoadMax,
            };
            // Stratux data resumed after a stale period while still connected —
            // fire stratux:fresh so GpsSource can deactivate the GPS fallback.
            if (wasStale && this._connected) {
                if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', 'stratux:fresh — data resumed after stale while connected');
                this.dispatchEvent(new CustomEvent('stratux:fresh'));
            }
            return;
        }

        // GDL 90 has no fix quality of its own: the plugin maps the heartbeat's
        // "GPS position valid" bit to 2, and Stratux sets that bit for dead
        // reckoning too. While the WS is delivering, use its real GPSFixQuality
        // and satellite count for GDL 90 situations as well, so the two
        // interleaved transports never disagree about whether there's a fix.
        let fixQuality = msg.GPSFixQuality;
        let sats = msg.GPSSatellites;
        let satsSeen = msg.GPSSatellitesSeen;
        const now = Date.now();
        if (transport === 'ws') {
            this._wsFix = { quality: msg.GPSFixQuality, sats: msg.GPSSatellites, satsSeen: msg.GPSSatellitesSeen, at: now };
        } else if (this._wsFix && now - this._wsFix.at < StratuxClient.WS_FIX_FRESH_MS) {
            fixQuality = this._wsFix.quality;
            sats = this._wsFix.sats;
            satsSeen = this._wsFix.satsSeen;
        }

        const prevQuality = this.situation?.gps_fix_quality;
        this.situation = {
            lat: msg.GPSLatitude,
            lon: msg.GPSLongitude,
            alt_msl: msg.GPSAltitudeMSL,
            alt_baro: msg.BaroPressureAltitude,
            ground_speed: msg.GPSGroundSpeed,
            true_course: msg.GPSTrueCourse,
            // ft/min everywhere: Stratux's /situation GPSVerticalSpeed is ft/s (gps.go SituationData);
            // the GDL 90 plugin already reports ft/min.
            vertical_speed: (transport === 'ws' && Number.isFinite(msg.GPSVerticalSpeed)) ? msg.GPSVerticalSpeed * 60 : msg.GPSVerticalSpeed,
            gps_fix_quality: fixQuality,
            gps_sats: sats,
            gps_sats_seen: satsSeen,
            pitch: msg.AHRSPitch,
            roll: msg.AHRSRoll,
            g_load: msg.AHRSGLoad,
            g_load_min: msg.AHRSGLoadMin,
            g_load_max: msg.AHRSGLoadMax,
            timestamp: now,
        };
        if (transport === 'ws') this.wsSituation = this.situation;
        if (typeof DiagLog !== 'undefined') {
            if (prevQuality === undefined) {
                DiagLog.log('stratux', `First situation: fix=${fixQuality} lat=${msg.GPSLatitude} lon=${msg.GPSLongitude} sats=${sats}/${satsSeen}`);
            } else if (prevQuality !== fixQuality) {
                DiagLog.log('stratux', `GPS fix changed: ${prevQuality} → ${fixQuality} sats=${sats}`);
            }
        }
        this.dispatchEvent(new CustomEvent('stratux:situation', { detail: this.situation }));
        // stale window already reset at top of this function
    }

    // ========== Device Status Polling ==========

    _pollStatus() {
        if (this._statusTimer) return;
        const poll = async () => {
            // A failure is logged once, and its recovery: 10-27 the FIS-B badge was red
            // all flight and nothing said whether /getStatus was answering.
            const fail = (why) => {
                if (!this._statusFailing && typeof DiagLog !== 'undefined') DiagLog.log('stratux', `getStatus failing: ${why}`);
                this._statusFailing = true;
            };
            try {
                // Direct HTTP to Stratux — no proxy needed on Android
                const r = await fetch(`http://${this.ip}/getStatus`, { cache: 'no-store', signal: AbortSignal.timeout(StratuxClient.HTTP_TIMEOUT_MS) });
                if (!r.ok) { fail(`HTTP ${r.status}`); return; }
                this.deviceStatus = await r.json();
                this.deviceStatusAt = Date.now();
                if (this._statusFailing && typeof DiagLog !== 'undefined') DiagLog.log('stratux', 'getStatus answering again');
                this._statusFailing = false;
            } catch (e) { fail(`${e?.name || 'Error'}: ${e?.message || e}`); }
        };
        poll();
        this._statusTimer = setInterval(poll, 10000);
    }

    _pollTowers() {
        if (this._towerTimer) return;
        const poll = async () => {
            try {
                const r = await fetch(`http://${this.ip}/getTowers`, { cache: 'no-store', signal: AbortSignal.timeout(StratuxClient.HTTP_TIMEOUT_MS) });
                if (r.ok) {
                    this.towerData = await r.json();
                    this.towerDataAt = Date.now();
                    this.dispatchEvent(new CustomEvent('stratux:towers', { detail: this.towerData }));
                }
            } catch { /* offline */ }
        };
        poll();
        this._towerTimer = setInterval(poll, 10000);
    }

    // ========== Weather WebSocket (/weather) ==========

    _connectWeather() {
        if (this._weatherWs) { this._weatherWs.close(); }
        const url = this._wsUrl('/weather');
        try {
            this._weatherWs = _createStratuxWs('weather', url);
        } catch { return; }

        this._weatherWs.onopen = () => {
            this._channelDelay.weather = StratuxClient.CHANNEL_BASE_DELAY_MS.weather;
            _StratuxLinkLog.opened('weather');
        };

        this._weatherWs.onmessage = (e) => {
            _StratuxLinkLog.up('weather');
            try {
                const msg = JSON.parse(e.data);
                this.dispatchEvent(new CustomEvent('stratux:weather', { detail: msg }));
            } catch { /* ignore malformed */ }
        };

        // Capture this specific socket instance — see the matching comment in
        // _connectSituation() above. udpMode alone can't distinguish "this onclose
        // is for the current socket" from "this onclose is stale" because it's a
        // static plugin/config availability getter, not a connection-freshness
        // signal — on hardware with the native UDP plugin present, udpMode stays
        // true across a disconnect()+connect() cycle, so a flag-only gate (even
        // with !this._disconnected) still lets a stale onclose schedule a spurious
        // reconnect. The identity check closes that regardless of udpMode.
        const weatherWsRef = this._weatherWs;
        this._weatherWs.onclose = (e) => {
            _StratuxLinkLog.closed('weather', e?.code, e?.reason || '', `Weather WS closed code=${e?.code} reason=${e?.reason || ''}`);
            // Reconnect (with backoff) while the client is running. The gate must
            // wrap the setTimeout() call itself, not just the code inside it — a
            // stale onclose from a socket disconnect() already closed can still fire
            // (queueMicrotask defers it) after connect() runs; the identity check
            // rejects it, and !_disconnected stops reconnects after disconnect().
            if (!this._disconnected && this._weatherWs === weatherWsRef) {
                this._weatherReconnectTimer = setTimeout(() => {
                    this._weatherReconnectTimer = null;
                    if (!this._disconnected && this._weatherWs === weatherWsRef) {
                        this._connectWeather();
                    }
                }, this._nextChannelDelay('weather'));
            }
        };
    }

    // ========== FIS-B JSON I/O WebSocket (/jsonio) ==========

    _connectJsonio() {
        if (this._jsonioWs) { this._jsonioWs.close(); }
        const url = this._wsUrl('/jsonio');
        try {
            this._jsonioWs = _createStratuxWs('jsonio', url);
        } catch { return; }

        this._jsonioWs.onopen = () => {
            this._channelDelay.jsonio = StratuxClient.CHANNEL_BASE_DELAY_MS.jsonio;
            _StratuxLinkLog.opened('jsonio');
        };

        this._jsonioWs.onmessage = (e) => {
            _StratuxLinkLog.up('jsonio');
            // Most of /jsonio is Stratux's traffic/situation/radar broadcasts, which
            // the other channels already deliver; they never contain Product_id
            // (see below). Skip them before parsing: ~100/s with busy traffic (B5).
            if (typeof e.data === 'string' && e.data.indexOf('"Product_id"') === -1) return;
            try {
                const msg = JSON.parse(e.data);
                // /jsonio also carries Stratux's trafficUpdate/radarUpdate/situationUpdate
                // broadcasts (same connection subscribes to all four server-side) — those
                // are TrafficInfo/Settings/SituationData objects, never uatparse.Frame, so
                // they never carry a Product_id field (uatparse.Frame always sets it, even
                // to 0). Drop them here instead of misdispatching as stratux:fisb-frame.
                if (msg.Product_id === undefined) return;
                // Stratux UATFrame JSON uses field name "NEXRAD" ([]NEXRADBlock struct).
                // Discriminate by presence of NEXRAD array — covers all PIDs 51-64.
                if (msg.NEXRAD && msg.NEXRAD.length > 0) {
                    if (typeof DiagLog !== 'undefined' && !this._nexradLogged) {
                        this._nexradLogged = true;
                        DiagLog.log('stratux', `First NEXRAD block: PID=${msg.Product_id} blocks=${msg.NEXRAD.length}`);
                    }
                    this.dispatchEvent(new CustomEvent('stratux:nexrad', { detail: msg }));
                } else {
                    this.dispatchEvent(new CustomEvent('stratux:fisb-frame', { detail: msg }));
                }
            } catch { /* ignore malformed */ }
        };

        // Capture this specific socket instance — see the matching comments in
        // _connectSituation() and _connectWeather() above.
        const jsonioWsRef = this._jsonioWs;
        this._jsonioWs.onclose = (e) => {
            _StratuxLinkLog.closed('jsonio', e?.code, e?.reason || '', `Jsonio WS closed code=${e?.code} reason=${e?.reason || ''}`);
            // See the matching comment in _weatherWs.onclose above.
            if (!this._disconnected && this._jsonioWs === jsonioWsRef) {
                this._jsonioReconnectTimer = setTimeout(() => {
                    this._jsonioReconnectTimer = null;
                    if (!this._disconnected && this._jsonioWs === jsonioWsRef) {
                        this._connectJsonio();
                    }
                }, this._nextChannelDelay('jsonio'));
            }
        };
    }

    // ========== Reconnect ==========

    /** Reconnect only the traffic WS — don't tear down situation/weather/jsonio */
    _scheduleTrafficReconnect(trafficWsRef) {
        if (!this._dataFresh()) this._setConnected(false);
        if (this._reconnectTimer) return;
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            // Guard: never reconnect if disconnect() ran, or this socket was
            // already replaced by a fresh connect() cycle, while this timer
            // was pending — same race the identity check in _connectTraffic's
            // onclose exists for.
            if (this._disconnected || this._trafficWs !== trafficWsRef) return;
            this._connectTraffic();
            // Reconnect companion sockets only if fully closed — not if still connecting
            if (!this._situationWs || this._situationWs.readyState === WebSocket.CLOSED) {
                this._connectSituation();
            }
            if (!this._weatherWs || this._weatherWs.readyState === WebSocket.CLOSED) {
                this._connectWeather();
            }
            if (!this._jsonioWs || this._jsonioWs.readyState === WebSocket.CLOSED) {
                this._connectJsonio();
            }
        }, this._reconnectDelay);
        this._reconnectDelay = Math.min(this._reconnectDelay * 2, this._maxDelay);
    }

    _scheduleReconnect() {
        if (!this._dataFresh()) this._setConnected(false);
        if (this._reconnectTimer) return;
        this._reconnectTimer = setTimeout(() => {
            this._reconnectTimer = null;
            this._connectTraffic();
            this._connectSituation();
            this._connectWeather();
            this._connectJsonio();
        }, this._reconnectDelay);
        this._reconnectDelay = Math.min(this._reconnectDelay * 2, this._maxDelay);
    }

    // ========== Link Health ==========

    /** Real Stratux data arrived (situation WS message or GDL 90 ownship/traffic). */
    _noteData(source) {
        this._lastDataAt = Date.now();
        if (!this._connected) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `${source}: data flowing — connected`);
            this._setConnected(true);
        }
    }

    _dataFresh() {
        return this._lastDataAt > 0 && Date.now() - this._lastDataAt < StratuxClient.DATA_FRESH_MS;
    }

    /** Current backoff delay for a companion channel; doubles it for next time (capped). */
    _nextChannelDelay(name) {
        const d = this._channelDelay[name];
        this._channelDelay[name] = Math.min(d * 2, this._maxDelay);
        return d;
    }

    _startLinkWatchdog() {
        if (this._linkWatchdog) return;
        this._lastTickAt = Date.now();
        this._linkWatchdog = setInterval(() => this._linkWatchdogTick(), 1000);
    }

    /** 1 Hz link-health check. Runs from connect() until disconnect(). */
    _linkWatchdogTick() {
        const now = Date.now();

        // JS was suspended (app backgrounded / screen off): the wall clock moved
        // but no ticks ran and native messages are still queued behind this
        // tick. Shift every age reference forward by the lost time so the
        // suspension itself isn't mistaken for silence or a stuck connect.
        const lost = this._lastTickAt ? now - this._lastTickAt - 1000 : 0;
        this._lastTickAt = now;
        if (lost > StratuxClient.TICK_GAP_MS) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `Watchdog: JS was suspended ~${Math.round(lost / 1000)}s — not counting it as silence`);
            if (this._lastSituationMsgAt) this._lastSituationMsgAt += lost;
            if (this._lastDataAt) this._lastDataAt += lost;
            if (this._staleRefAt) this._staleRefAt += lost;
            for (const ws of [this._trafficWs, this._situationWs, this._weatherWs, this._jsonioWs]) {
                if (ws && ws._createdAt) ws._createdAt += lost;
            }
        }

        if (!this._stale && this._staleRefAt && now - this._staleRefAt > StratuxClient.STALE_MS) {
            this._stale = true;
            this.dispatchEvent(new CustomEvent('stratux:stale', { detail: { ageMs: now - this._staleRefAt } }));
        }

        const trafficOpen = this._trafficWs?.readyState === WebSocket.OPEN;

        // `connected` follows data: drop it once Stratux data (situation WS or
        // GDL 90) has gone quiet and the traffic WS (whose onopen is the other
        // thing that sets it) is not open.
        if (this._connected && !trafficOpen && !this._dataFresh()) {
            if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', 'Link down: traffic WS not open and no Stratux data');
            this._setConnected(false);
        }

        // A socket stuck in CONNECTING (a lost native open/close event, or a
        // browser socket hanging in SYN) never fires onclose, so nothing would
        // ever retry it. Replace it. Native connectTimeout is 10 s.
        const channels = [
            ['traffic',   this._trafficWs,   () => this._connectTraffic()],
            ['situation', this._situationWs, () => this._connectSituation()],
            ['weather',   this._weatherWs,   () => this._connectWeather()],
            ['jsonio',    this._jsonioWs,    () => this._connectJsonio()],
        ];
        for (const [name, ws, reconnect] of channels) {
            if (ws && ws.readyState === WebSocket.CONNECTING && now - (ws._createdAt ?? now) > StratuxClient.CONNECT_TIMEOUT_MS) {
                if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `${name} WS stuck connecting ${now - ws._createdAt}ms — replacing`);
                reconnect();
            }
        }

        const sit = this._situationWs;
        if (sit && sit.readyState === WebSocket.OPEN && now - this._lastSituationMsgAt > StratuxClient.SITUATION_SILENCE_MS) {
            // Stratux pushes situation at 10 Hz unconditionally; silence means the
            // TCP path to Stratux is dead (half-open — e.g. Stratux rebooted). The
            // other channels share that path but can't be silence-checked (traffic
            // and FIS-B are bursty) and would otherwise sit 'OPEN' until their 30 s
            // ping cycle fails them (30–60 s). Recycle them all together.
            if (typeof DiagLog !== 'undefined') DiagLog.log('stratux', `Situation WS silent ${now - this._lastSituationMsgAt}ms — link dead, reconnecting all channels`);
            this._connectTraffic();
            this._connectSituation();
            this._connectWeather();
            this._connectJsonio();
        }
    }

    _setConnected(state) {
        if (this._connected === state) return;
        this._connected = state;
        // Don't null situation on disconnect — the situation WS may still be
        // delivering data, and even if it isn't, the last known position is
        // more useful than nothing. The stale-data purge timer handles aging.
        // Keep the traffic purge running regardless of connected state — stopping it
        // on a WS drop causes phantom aircraft to persist until reconnect.
        const event = state ? 'stratux:connect' : 'stratux:disconnect';
        if (state) {
            // Traffic WS just connected — reset the stale timer so situation data
            // has a full 5s window to start flowing. Without this, the startup stale
            // timer could fire between traffic WS connect and the first situation
            // message (e.g. while the Pi is still booting), locking the app in
            // fallback mode even though Stratux is reachable.
            this._stale = false;
            this._staleRefAt = Date.now();
            // Rescue situation WS if it lost the startup race
            if (!this._situationWs || this._situationWs.readyState === WebSocket.CLOSED) {
                this._connectSituation();
            }
        }
        this.dispatchEvent(new CustomEvent(event));
    }

    get connected() { return this._connected; }
    /** When real Stratux data last arrived (ms), 0 if never. */
    get lastDataAt() { return this._lastDataAt; }
    get stale() { return this._stale; }

    // ========== Traffic Purge ==========

    _startPurge() {
        if (this._purgeInterval) return;
        this._purgeInterval = setInterval(() => {
            const now = Date.now();
            for (const [icao, target] of this.traffic) {
                if (now - target.last_seen > 60000) {
                    this.traffic.delete(icao);
                }
            }
        }, 5000);
    }
}

// Situation WS silence that counts as a dead connection. Real Stratux sends at
// 10 Hz, tools/mock-stratux.py at 1 Hz — 4 s tolerates both.
StratuxClient.SITUATION_SILENCE_MS = 4000;
// No situation (WS or GDL 90) for this long → stratux:stale (checked at 1 Hz).
StratuxClient.STALE_MS = 5000;
// Situation WS (10 Hz) / GDL 90 ownship (1 Hz): 3 s with neither = no Stratux data.
StratuxClient.DATA_FRESH_MS = 3000;
// A GDL 90 situation uses the WS's GPSFixQuality/satellites if the WS delivered
// one this recently (GDL 90's own "fix" can't tell dead reckoning from a fix).
StratuxClient.WS_FIX_FRESH_MS = 3000;
// A socket still CONNECTING after this is replaced (native connectTimeout is 10 s).
StratuxClient.CONNECT_TIMEOUT_MS = 15000;
// First reconnect delay per companion channel; doubles per failure up to _maxDelay,
// reset when the channel opens.
StratuxClient.CHANNEL_BASE_DELAY_MS = { situation: 2000, weather: 5000, jsonio: 5000 };
// Watchdog ticks further apart than 1 s + this mean JS was suspended.
StratuxClient.TICK_GAP_MS = 2000;
// Stratux REST polls (/getStatus, /getTowers).
StratuxClient.HTTP_TIMEOUT_MS = 3000;
// "Use the home Stratux": check this often; fall back after this long with no data.
StratuxClient.HOME_CHECK_MS = 5000;
StratuxClient.HOME_FALLBACK_AFTER_MS = 15000;     // > one /getStatus poll (10 s)
