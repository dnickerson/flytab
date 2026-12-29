/**
 * FlyTab — Cockpit Config Loader
 * Fetches cockpit-config.json and aircraft-config.json once,
 * provides dot-path access with hardcoded defaults.
 */

class CockpitConfig {
    static _config = null;
    static _aircraft = null;
    static _loaded = false;

    static DEFAULTS = {
        // Simulation mode — set in cockpit-config.json to use X-Plane bridge
        simMode:      false,
        simBridgeIp:  '127.0.0.1',
        simBridgePort: 5678,

        map: {
            defaultBaseLayer: 'vector',
            defaultCenter: [35.0, -80.0],
            defaultZoom: 8,
            overlays: {
                airspace: { enabled: true, minZoom: 6 },
                airports: { enabled: true, minZoom: 7, labelsMinZoom: 8 },
                navaids: { enabled: true, minZoom: 7, labelsMinZoom: 9 },
                fixes: { enabled: false, minZoom: 10 },
                airways: { enabled: false, minZoom: 8 },
                sua:     { enabled: true  },
            },
        },
        // Airport display filter — persisted per-device, user-adjustable via layer panel
        airportFilter: {
            showHeliports:     false,
            showSeaplaneBases: false,
            showUltralight:    false,
            showGliderports:   false,
            minRunwayFt:       2500,   // default: hide short grass strips
            pavedOnly:         false,
        },
        routeTable: {
            defaultHeight: '30vh',
            columns: [
                { key: 'wpt', label: 'WPT', width: 'auto' },
                { key: 'alt', label: 'ALT', width: '55px' },
                { key: 'hdg', label: 'HDG', width: '50px' },
                { key: 'dist', label: 'DIST', width: '50px' },
                { key: 'gs', label: 'GS', width: '45px' },
                { key: 'ete', label: 'ETE', width: '55px' },
                { key: 'fuel_rem', label: 'FUEL', width: '55px' },
            ],
        },
        engineOverlay: {
            enabled: true,
            position: 'top-right',
            fields: [
                { key: 'carb_temp', label: 'CARB TEMP', unit: '°F' },
            ],
        },
        enginePage: {
            trendChartMinutes: 30,
            fuelCautionGal: 8,
            fuelWarningGal: 4,
            stickyValveThresholdPct: 50,
            stickyValveWindowMinutes: 10,
            egtChartEnabled: true,
            showBsfc: true,
            showPeakDelta: true,
        },
        flightRecording: {
            autoRecord: true,
            rpmStartThreshold: 500,
            rpmStopThreshold: 100,
            stopDelaySeconds: 60,
            maxFlightsIdb: 5,
            autoSyncWhenOnline: true,
        },
        logbook: {
            autoCreate: true,
            defaultConditions: 'VFR',
            trackHobbs: true,
            hobbsSource: 'engine_hours',
        },
        radar: {
            loopDurationHours: 2,
            frameIntervalMinutes: 10,
            playbackSpeedMs: 500,
            opacity: 0.5,
            autoLoop: true,
            cacheHours: 3,
            conusDefaultZoom: 6,
        },
        approachCharts: {
            georefEnabled: true,
            ownshipIconSize: 24,
            autoRotateTrackUp: false,
            preloadRoutePlates: true,
        },
        // Engine-out glide panel (GlideModel.DEFAULTS.pilot holds the same values; a test keeps them equal).
        engineOutGlide: {
            turnBankDeg: 30,
            marginFt: 200,
            lineUpFtPerDeg: 1.5,
            finalPointFraction: 0.25,
            finalPointMinFt: 500,
            finalPointMaxFt: 1000,
            noWindHeadwindKt: 10,
            planBHysteresisFt: 100,
            onCourseDeg: 5,
            windMaxStationNm: 100,
            windMaxAgeMin: 360,
            metarMaxAgeMin: 75,
            metarMaxStationNm: 10,
            showAboveGsKt: 25,
            surfaceWindMaxAglFt: 1000,
        },
        takeoffAlerts: {
            showDmms: true,
            dmmsDisplayUntilAglFt: 1000,
            dmmsFlashWhenBelow: true,
            lowAltitudeMessages: [],
        },
        ifr: {
            showCdPhone: true,
            defaultCdPhone: '1-888-766-8267',
            showCraft: true,
            cdPhones: {},
        },
        fisb: {
            enableWeather: true,
            enableNexrad: true,
            nexradOpacity: 0.5,
            showPireps: true,
            showSigmets: true,
            showAirmets: true,
            showWeatherStrip: true,
            alertSoundEnabled: false,
            pirepMaxAgeMin: 60,
            nexradMaxAgeMin: 15,
            metarMaxAgeMin: 90,
            sigmetAlertRadiusNm: 50,
        },
        traffic: {
            maxAboveAlt: 5000,
            maxBelowAlt: 5000,
            showCallsign: true,
        },
        patternAltAboveFieldFt: 1000,
        radioCalls: { aircraftType: '', sayExperimental: true, sayNovember: false },
        airspaceStyles: {
            B: { color: '#0088ff', weight: 2, fillOpacity: 0.08 },
            C: { color: '#ff44ff', weight: 1.5, fillOpacity: 0.06 },
            D: { color: '#0088ff', weight: 1, dashArray: '6,4', fillOpacity: 0.04 },
            E: { color: '#ff44ff', weight: 1, dashArray: '4,4', fillOpacity: 0.02 },
        },
        geoStyles: {
            stateBoundaries: { color: '#334466', weight: 1, opacity: 0.5 },
            coastlines: { color: '#446688', weight: 1.5 },
            water: { fillColor: '#1a2a44', fillOpacity: 0.6 },
        },
        notam: {
            apiKey: '',
            apiSecret: '',
            baseUrl: 'https://api-staging.cgifederal-aim.com',
        },
        airspace_alerts: {
            enabled: true,
            lead_time_min: 2,
            types: {
                class_b: true,
                class_c: true,
                class_d: true,
                trsa: true,
                class_e_surface: false,
                sua: false,
            },
        },
    };

    static AIRCRAFT_DEFAULTS = {
        id: 'unknown',
        tail: 'N00000',
        type: 'Unknown',
        performance: {
            cruise_speed_kt: 120,
            cruise_gph: 9.0,
            climb_speed_kt: 85,
            climb_fpm: 600,
            descent_speed_kt: 110,
            descent_fpm: 500,
            pattern_speed_kt: 90,
            approach_speed_kt: 75,
            instrument_approach_ias_kt: 90,   // approach legs in the route planner (not approach_speed_kt: that is the landing speed, synced from flywhere)
            instrument_approach_pwr_pct: 50,  // power when level on an approach leg
            vso_kt: 55,
            vs1_kt: 55,
            dmms_factor: 1.404,
            fuel_capacity_gal: 50,
            min_runway_ft: 2500,
            glide_ias_kt: 65,                 // engine-out glide (GlideModel.DEFAULTS.aircraft)
            glide_sink_fpm: 700,
            glide_density_pct_per_kft: 2,
        },
    };

    /**
     * Load both config files. Call once at app init.
     * Falls back to defaults if fetch fails (offline, missing file, etc.)
     */
    static async load() {
        if (CockpitConfig._loaded) return;

        const [config, aircraft] = await Promise.all([
            CockpitConfig._fetchJson('cockpit-config.json'),
            CockpitConfig._fetchJson('aircraft-config.json'),
        ]);

        CockpitConfig._config = config || {};
        CockpitConfig._aircraft = aircraft || {};
        // The bundle as shipped, before user overrides -- patch() diffs against it so
        // only what the pilot changed is stored (same rule as the config editor, #112).
        CockpitConfig._bundle = JSON.parse(JSON.stringify(CockpitConfig._config));

        // Merge user overrides saved by the config editor on top of bundled defaults.
        // Uses a separate localStorage key so _fetchJson's offline cache doesn't clobber edits.
        CockpitConfig._config = CockpitConfig._mergeUserOverrides(CockpitConfig._config, 'flypi_user_cockpit');
        CockpitConfig._aircraft = CockpitConfig._mergeUserOverrides(CockpitConfig._aircraft, 'flypi_user_aircraft');

        CockpitConfig._loaded = true;
    }

    /**
     * Deep-merge user overrides from localStorage on top of a base config object.
     * Returns the merged result (base is not mutated).
     *
     * Self-heals the stored override on every call (#112): the config editor used to
     * persist the WHOLE edited object regardless of which fields the pilot actually
     * touched, so any key merely displayed-and-resaved got frozen at whatever value
     * it had at that moment — silently shadowing every later bundled correction to
     * that key (this happened for real: `descent_gph` was corrected 4 -> 6.9 in the
     * bundle and a stale `4` from months earlier kept winning). Re-diffing the stored
     * override against the current bundle on every load drops any key that now
     * matches the bundle — nothing was really overridden there — so a bundle
     * correction takes effect for any key the pilot never actually diverged from,
     * without waiting for the pilot to re-open the config editor. A key that still
     * differs is kept: this cannot distinguish a deliberate pilot value from one that
     * coincidentally still differs, so the conservative choice is to never discard it.
     */
    static _mergeUserOverrides(base, storageKey) {
        try {
            const raw = localStorage.getItem(storageKey);
            if (!raw) return base;
            const saved = JSON.parse(raw);
            const shrunk = CockpitConfig._diffAgainstBundle(saved, base);
            if (JSON.stringify(shrunk) !== JSON.stringify(saved)) {
                try { localStorage.setItem(storageKey, JSON.stringify(shrunk)); } catch { /* quota */ }
            }
            return CockpitConfig._deepMerge(base, shrunk);
        } catch { return base; }
    }

    /**
     * Recursive merge of `over` onto `base` (neither mutated): plain objects merge
     * key by key at every depth; arrays and primitives replace. Overrides are stored
     * as diffs (only the leaves that differ), so a one-level merge would let
     * {airspace_alerts:{types:{class_b:true}}} wipe out every other alert type.
     */
    static _deepMerge(base, over) {
        const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
        if (!isObj(over)) return over;
        const out = isObj(base) ? { ...base } : {};
        for (const key of Object.keys(over)) {
            out[key] = isObj(over[key]) ? CockpitConfig._deepMerge(out[key], over[key]) : over[key];
        }
        return out;
    }

    /**
     * Recursively diff a stored override against the current bundle, keeping only
     * keys/subkeys that actually differ. A key present in `saved` with no bundle
     * counterpart at all is always kept — that is a device-specific setting with
     * nothing to compare against (homeServer, flightUpload), not a shadowed bundle
     * value. Primitives and arrays are compared by JSON equality; empty resulting
     * sub-objects are dropped rather than kept as clutter.
     */
    static _diffAgainstBundle(saved, bundle) {
        if (saved == null || typeof saved !== 'object' || Array.isArray(saved)) return saved;
        const out = {};
        for (const key of Object.keys(saved)) {
            const sv = saved[key];
            const bv = (bundle && typeof bundle === 'object' && !Array.isArray(bundle)) ? bundle[key] : undefined;
            if (sv != null && typeof sv === 'object' && !Array.isArray(sv)) {
                const sub = CockpitConfig._diffAgainstBundle(sv, bv);
                if (sub && typeof sub === 'object' && Object.keys(sub).length > 0) out[key] = sub;
            } else if (bv === undefined || JSON.stringify(sv) !== JSON.stringify(bv)) {
                out[key] = sv;
            }
        }
        return out;
    }

    /**
     * Reload aircraft config from API (after plan sync updates it).
     */
    static async loadAircraft() {
        // Try local aircraft-config.json first (bundled with app), fall back to server
        const local = await CockpitConfig._fetchJson('aircraft-config.json');
        if (local) { CockpitConfig._aircraft = local; return; }
        // No Pi fallback in FlyTab — aircraft config is bundled locally
        console.warn('CockpitConfig: aircraft-config.json not found locally');
        CockpitConfig._aircraft = {};
    }

    static async _fetchJson(url) {
        const cacheKey = 'flypi_cfg_' + url.replace(/[^a-z0-9]/gi, '_');
        try {
            const resp = await fetch(url, { cache: 'reload', signal: AbortSignal.timeout(5000) });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            // Cache to localStorage for offline fallback
            try { localStorage.setItem(cacheKey, JSON.stringify(data)); } catch {}
            return data;
        } catch {
            // Try localStorage before returning null
            try {
                const cached = localStorage.getItem(cacheKey);
                if (cached) return JSON.parse(cached);
            } catch {}
            return null;
        }
    }

    /**
     * Dot-path access into cockpit config with defaults fallback.
     * e.g. CockpitConfig.get('map.overlays.airspace.minZoom') → 6
     */
    static get(path) {
        return CockpitConfig._resolve(path, CockpitConfig._config, CockpitConfig.DEFAULTS);
    }

    /**
     * Dot-path access into aircraft config with defaults fallback.
     * e.g. CockpitConfig.aircraft('performance.vs1_kt') → 55
     */
    static aircraft(path) {
        return CockpitConfig._resolve(path, CockpitConfig._aircraft, CockpitConfig.AIRCRAFT_DEFAULTS);
    }

    /**
     * Computed DMMS speed from aircraft config.
     */
    static get dmmsKt() {
        const vs1 = CockpitConfig.aircraft('performance.vs1_kt');
        const factor = CockpitConfig.aircraft('performance.dmms_factor');
        return Math.round(vs1 * factor);
    }

    /**
     * Patch a dot-path in the live config and persist to localStorage.
     * Used for in-app edits that should survive a reload without re-editing the JSON.
     * e.g. CockpitConfig.patch('instrumentStrip.fields', ['gs','alt','fuel'])
     */
    static patch(path, value) {
        if (!CockpitConfig._config) CockpitConfig._config = {};
        const keys = path.split('.');
        let obj = CockpitConfig._config;
        for (let i = 0; i < keys.length - 1; i++) {
            if (obj[keys[i]] == null || typeof obj[keys[i]] !== 'object') obj[keys[i]] = {};
            obj = obj[keys[i]];
        }
        obj[keys[keys.length - 1]] = value;
        // Persist to flypi_user_cockpit (read by _mergeUserOverrides on next load) so the
        // patch survives a reload -- but only what differs from the bundle, like the
        // config editor (#112). Writing the whole live config froze every other key at
        // today's value, so a later bundle correction to any of them never took effect.
        try {
            const stored = CockpitConfig._bundle
                ? CockpitConfig._diffAgainstBundle(CockpitConfig._config, CockpitConfig._bundle)
                : CockpitConfig._withPath(JSON.parse(localStorage.getItem('flypi_user_cockpit') || '{}') || {}, keys, value);
            localStorage.setItem('flypi_user_cockpit', JSON.stringify(stored));
        } catch { /* quota / corrupt */ }
    }

    /** `obj` with `value` set at the key path (creating objects along the way). */
    static _withPath(obj, keys, value) {
        let o = obj;
        for (let i = 0; i < keys.length - 1; i++) {
            if (o[keys[i]] == null || typeof o[keys[i]] !== 'object' || Array.isArray(o[keys[i]])) o[keys[i]] = {};
            o = o[keys[i]];
        }
        o[keys[keys.length - 1]] = value;
        return obj;
    }

    /**
     * Get the full cockpit config object (for iteration).
     */
    static get raw() {
        return CockpitConfig._config || {};
    }

    /**
     * Returns the home server base URL (no trailing slash, no path segment).
     * Reads from homeServer.nasrBase (strips /nasr suffix) as the canonical source.
     * Never falls back to a hardcoded IP — returns null if unconfigured so
     * callers can decide whether to skip the request.
     */
    static get homeBase() {
        const hs = CockpitConfig.raw?.homeServer || {};
        if (hs.base)    return hs.base.replace(/\/$/, '');
        if (hs.nasrBase) return hs.nasrBase.replace(/\/nasr\/?$/, '').replace(/\/$/, '');
        if (hs.tileBase) return hs.tileBase.replace(/\/tiles\/?$/, '').replace(/\/$/, '');
        return null;
    }

    /**
     * Returns the Tailscale fallback base URL (no trailing slash).
     * Returns null if not configured.
     */
    static get fallbackBase() {
        const fb = CockpitConfig.raw?.homeServer?.fallbackBase;
        return fb ? fb.replace(/\/$/, '') : null;
    }

    /**
     * Returns the NOTAM proxy base URL (no trailing slash).
     * When set, NOTAMs are fetched from this server (e.g. FitPC via Tailscale Funnel)
     * instead of the flywhere worker. Falls back to null so callers use workerBase.
     */
    static get notamBase() {
        const nb = CockpitConfig.raw?.notamBase;
        return (nb && nb.trim()) ? nb.replace(/\/$/, '') : null;
    }

    /**
     * Returns [primaryBase, fallbackBase] as an array, filtering out nulls.
     * Use to try home server then Tailscale in order.
     */
    static get homeBases() {
        return [CockpitConfig.homeBase, CockpitConfig.fallbackBase].filter(Boolean);
    }

    /**
     * Get the full aircraft config object.
     */
    static get aircraftRaw() {
        return CockpitConfig._aircraft || {};
    }

    // ========== Internal ==========

    static _resolve(path, obj, defaults) {
        const keys = path.split('.');
        let val = obj;
        let def = defaults;

        for (const key of keys) {
            if (val != null && typeof val === 'object' && key in val) {
                val = val[key];
            } else {
                val = undefined;
            }
            if (def != null && typeof def === 'object' && key in def) {
                def = def[key];
            } else {
                def = undefined;
            }
        }

        return val !== undefined ? val : def;
    }
}
