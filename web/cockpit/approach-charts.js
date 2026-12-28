/**
 * FlyTab — Approach Charts (Georeferenced Plate Viewer)
 * Route-aware plate picker with ownship overlay + Leaflet map overlay mode.
 *
 * Architecture: Plates are stored locally on Android filesystem at
 * Documents/FlyTab/plates/ and served by NanoHTTPD at http://localhost:9090/plates/.
 * Pi is data relay only — no plate data from Pi.
 */

const PLATES_BASE = 'http://localhost:9090/plates';
const CIFP_BUNDLE_URL = 'http://localhost:9090/cifp/cifp_bundle.json';
// The synced CIFP's cycle (written with it by the sync): the cached bundle is
// used only if it is of this cycle (2026-10-16 review).
const CIFP_CYCLE_URL = 'http://localhost:9090/cifp/cifp_cycle_info.json';
const PLATES_FETCH_TIMEOUT = 3000; // 3s timeout for NanoHTTPD requests
// v2: pipeline corrected altitude field offset (col 84:89 not 83:88); stale caches show altitudes 10× too small
const CIFP_BUNDLE_CACHE_KEY = 'cifp_bundle_v2';

/** Fetch with a timeout (AbortController). Rejects on timeout. */
function _fetchWithTimeout(url, opts = {}, timeoutMs = PLATES_FETCH_TIMEOUT) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...opts, signal: controller.signal }).finally(() => clearTimeout(timer));
}

class ApproachCharts {
    /**
     * Runway end id as the pipeline's normalise_end_id writes it: strip a leading
     * "RW", left-pad a lone leading digit ("6" / "6L" -> "06" / "06L"), upper-case.
     * Letter-only ids ("N", "NE") are left alone.
     */
    static _normEndId(id) {
        let s = String(id == null ? '' : id).trim().toUpperCase();
        if (s.startsWith('RW')) s = s.slice(2);
        if (/^\d(?!\d)/.test(s)) s = '0' + s;
        return s;
    }

    /**
     * Landing threshold of a runway end, from the NASR bundle (v11) runway fields.
     * fixId is an approach fix such as "RW24", "RW06", "RW6", "RW18L".
     * Uses {base,recip}_thr_lat/lon (the displaced threshold if there is one, else
     * the physical end), falling back to {base,recip}_lat/lon. Decided by coordinate
     * finiteness, never by *_id: an end can have an id and no position, and bundle
     * v10 has an id with a lone latitude. Returns null when no usable pair exists,
     * so the caller can fall back to the airport reference point.
     * @param {object} airport  NasrDB airport record ({runways: [...]})
     * @param {string} fixId
     * @returns {{lat:number, lon:number, elevFt?:number, tchFt?:number}|null}
     */
    static runwayThreshold(airport, fixId) {
        const want = ApproachCharts._normEndId(fixId);
        if (!want || !Array.isArray(airport?.runways)) return null;
        const num = (v) => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
        for (const rwy of airport.runways) {
            if (!rwy) continue;
            for (const end of ['base', 'recip']) {
                if (ApproachCharts._normEndId(rwy[end + '_id']) !== want) continue;
                for (const pre of [end + '_thr_', end + '_']) {
                    const lat = num(rwy[pre + 'lat']);
                    const lon = num(rwy[pre + 'lon']);
                    if (lat === null || lon === null) continue;
                    const out = { lat, lon };
                    const elev = num(rwy[end + '_elev_ft']);
                    const tch = num(rwy[end + '_tch_ft']);
                    if (elev !== null) out.elevFt = elev;
                    if (tch !== null) out.tchFt = tch;
                    return out;
                }
            }
        }
        return null;
    }

    constructor(container) {
        this._container = container;
        this._plateIndex = null;
        this._geoIndex = null;
        this._cifpBundle = null; // All CIFP approach procedures in memory
        this._routeAirports = [];
        this._currentPlate = null;
        this._ownshipPos = null;
        this._ownshipHeading = 0;

        this._pickerEl = null;
        this._viewerEl = null;
        this._canvasEl = null;
        this._imgEl = null;
        this._panContainer = null;
        this._mapBtn = null;
        this._plates = [];
        this._plateIdx = 0;
        this._loadPromise = null;
        this._panZoom = null; // set in _buildDOM via attachPinchZoom
        this._pickerShownAt = 0; // timestamp guard against synthetic click ghost-taps

        // Map overlay
        this._leafletMap = null;
        this._mapOverlay = null;
        this._overlayBar = null;
        this._lastOverlayPlate = null; // Remember last plate for toggle
        this._plateToggleBtn = null;

        this._buildDOM();
    }

    // ========== Public API ==========

    setNasrDb(db) { this._nasrDb = db; }

    async loadIndex() {
        // Offline-first: try IndexedDB cache first for instant load
        if (this._nasrDb) {
            try {
                const [cachedPlates, cachedGeo] = await Promise.all([
                    this._nasrDb.getAppCache('plate_index'),
                    this._nasrDb.getAppCache('plate_geo_index'),
                ]);
                if (cachedPlates) {
                    this._plateIndex = cachedPlates;
                    this._hasMasterIndex = true;
                    console.log('[ApproachCharts] Plate index from cache:', Object.keys(cachedPlates).length, 'airports');
                }
                if (cachedGeo) this._geoIndex = cachedGeo;
            } catch { /* IDB not ready */ }
        }

        // CIFP bundle from the IndexedDB cache -- only if it is the synced cycle.
        // It was used whatever its cycle and never replaced (2026-10-16 review);
        // a cache without a recorded cycle is from before and is replaced.
        const diskCifp = await this._cifpDiskInfo();
        if (this._nasrDb) {
            try {
                const [cachedCifp, cachedCycle] = await Promise.all([
                    this._nasrDb.getAppCache(CIFP_BUNDLE_CACHE_KEY),
                    this._nasrDb.getAppCache(CIFP_BUNDLE_CACHE_KEY + '_cycle'),
                ]);
                const current = diskCifp?.cycle_code ? cachedCycle === diskCifp.cycle_code : !!cachedCycle;
                if (cachedCifp && current) {
                    this._cifpBundle = cachedCifp;
                    this._cifpInfo = diskCifp || { cycle_code: cachedCycle };
                    console.log('[ApproachCharts] CIFP bundle from cache:', Object.keys(cachedCifp).length, 'airports, cycle', cachedCycle);
                } else if (cachedCifp) {
                    console.log('[ApproachCharts] Cached CIFP bundle is cycle', cachedCycle, '— the tablet has', diskCifp?.cycle_code, '— reloading');
                }
            } catch { /* IDB not ready */ }
        }

        // Background refresh from network (or foreground if no cache)
        const hadCache = !!this._plateIndex;
        await this._refreshIndex();
        if (!hadCache && !this._plateIndex) {
            console.warn('[ApproachCharts] No plate index available (offline, no cache)');
        }
    }

    async _refreshIndex() {
        // Try master plate_index.json first (has proper chart names + types)
        try {
            const resp = await _fetchWithTimeout(`${PLATES_BASE}/plate_index.json`);
            if (resp.ok) {
                const data = await resp.json();
                if (data && typeof data === 'object' && !Array.isArray(data)) {
                    this._plateIndex = data;
                    this._hasMasterIndex = true;
                    if (this._nasrDb) this._nasrDb.putAppCache('plate_index', data).catch(() => {});
                    console.log('[ApproachCharts] Master plate index loaded:', Object.keys(data).length, 'airports');
                }
            }
        } catch { /* master index optional */ }

        // Fall back to per-airport index.json if no master index
        if (!this._plateIndex && this._routeAirports.length > 0) {
            if (!this._plateIndex) this._plateIndex = {};
            await Promise.all(this._routeAirports.map(icao => this._fetchSingleAirportIndex(icao)));
        }

        // Load georef index from NanoHTTPD (saved during pre-flight plate download)
        try {
            const resp = await _fetchWithTimeout(`${PLATES_BASE}/plate_geo_index.json`);
            if (resp.ok) {
                const data = await resp.json();
                this._geoIndex = data;
                if (this._nasrDb) this._nasrDb.putAppCache('plate_geo_index', data).catch(() => {});
            }
        } catch { /* georef optional */ }

        // Load CIFP approach procedure bundle (14MB, all airports in one file)
        if (!this._cifpBundle) await this._loadCifpFromDisk();
    }

    /** The synced CIFP's cycle info ({ cycle_code, effective_date, expiration_date }), or null. */
    async _cifpDiskInfo() {
        try {
            const resp = await _fetchWithTimeout(CIFP_CYCLE_URL);
            return resp.ok ? await resp.json() : null;
        } catch { return null; }
    }

    /** Load the synced CIFP bundle from the tablet's files and cache it with its cycle. */
    async _loadCifpFromDisk() {
        try {
            const [resp, info] = await Promise.all([_fetchWithTimeout(CIFP_BUNDLE_URL, {}, 30000), this._cifpDiskInfo()]); // 30s: large file
            if (!resp.ok) return false;
            const data = await resp.json();
            this._cifpBundle = data;
            this._cifpInfo = info;
            console.log('[ApproachCharts] CIFP bundle loaded:', Object.keys(data).length, 'airports, cycle', info?.cycle_code);
            if (this._nasrDb) {
                this._nasrDb.putAppCache(CIFP_BUNDLE_CACHE_KEY, data).catch(() => {});
                this._nasrDb.putAppCache(CIFP_BUNDLE_CACHE_KEY + '_cycle', info?.cycle_code || null).catch(() => {});
            }
            return true;
        } catch (err) {
            console.warn('[ApproachCharts] CIFP bundle not available:', err.message);
            return false;
        }
    }

    /** The cycle of the procedures in use ({ cycle_code, effective_date, expiration_date }), or null. */
    cifpCycle() { return this._cifpInfo || null; }

    /**
     * After a sync (Data Status): the new cycle's procedures and plate index now,
     * not at the next start -- the old ones pointed at files just replaced.
     */
    async reloadAfterSync() {
        this._cifpBundle = null;
        this._cifpInfo = null;
        await this._loadCifpFromDisk();
        await this._refreshIndex();
    }

    async ensureLoaded() {
        if (this._plateIndex) return;
        if (this._loadPromise) return this._loadPromise;
        this._loadPromise = this.loadIndex();
        return this._loadPromise;
    }

    setRouteAirports(icaoList) {
        this._routeAirports = icaoList || [];
    }

    setMap(leafletMap) {
        this._leafletMap = leafletMap;
        // Create plate toggle button on the map
        if (leafletMap) {
            this._plateToggleBtn = document.createElement('button');
            this._plateToggleBtn.className = 'plate-toggle-btn';
            this._plateToggleBtn.textContent = 'PLATE';
            this._plateToggleBtn.style.display = 'none';
            let touchFired = false;
            this._plateToggleBtn.addEventListener('touchstart', (e) => {
                e.stopPropagation();
                touchFired = true;
                this._togglePlateOverlay();
                setTimeout(() => { touchFired = false; }, 400);
            });
            this._plateToggleBtn.addEventListener('click', () => {
                if (!touchFired) this._togglePlateOverlay();
            });
            L.DomEvent.disableClickPropagation(this._plateToggleBtn);
            leafletMap.getContainer().appendChild(this._plateToggleBtn);
        }
    }

    /**
     * Resolve the FAA filesystem id used in the plate index and on-disk paths.
     * Small US airports (X60, 75J) are indexed without K prefix; proper 4-letter
     * ICAO airports (KATL, KMCO) keep it. Try the app's id first, then K-stripped.
     */
    _faaId(icao) {
        if (this._plateIndex?.[icao]) return icao;
        if (icao.length === 4 && icao[0] === 'K') {
            const s = icao.slice(1);
            if (this._plateIndex?.[s]) return s;
        }
        return icao;
    }

    async showForAirport(icao) {
        if (this._loadPromise) {
            this._showMessage('Loading plates…');
            await this._loadPromise;
        }

        let faaId = this._faaId(icao);

        // The master index is this cycle's list of every airport's plates: an
        // airport it doesn't list has none current. The fallbacks below (an old
        // per-airport index.json, the folder's files, the geo index) listed
        // expired charts left on the tablet -- KPBI, dropped from the FAA's
        // d-TPP, still showed 55 (2026-10-16). Only without a master index.
        if (this._hasMasterIndex && !this._plateIndex?.[faaId]) {
            this._showMessage(`No current plates for ${icao} in this cycle's charts`);
            this._pickerShownAt = Date.now();
            this._pickerEl.style.display = 'flex';
            return;
        }

        if (!this._plateIndex?.[faaId]) {
            this._showMessage('Loading plates…');
            await this._fetchSingleAirportIndex(faaId);
            faaId = this._faaId(icao); // re-resolve after fetch
        }
        if (!this._plateIndex?.[faaId]) {
            const geoPlates = this._buildPlatesFromGeoIndex(faaId);
            if (geoPlates) {
                if (!this._plateIndex) this._plateIndex = {};
                this._plateIndex[faaId] = geoPlates;
                console.log(`[ApproachCharts] Built ${geoPlates.plates.length} plates for ${icao} from geo index`);
            }
        }
        if (!this._plateIndex?.[faaId]) {
            this._showMessage(`No plates for ${icao} — sync approach plates from the home server`);
            this._pickerShownAt = Date.now();
            this._pickerEl.style.display = 'flex';
            return;
        }

        this._viewerEl.style.display = 'none';
        // Pass faaId (not icao) so plate.icao in _buildPicker matches filesystem paths
        // and geo index keys (e.g. 'X60' not 'KX60').
        this._buildPicker(faaId);
        this._pickerShownAt = Date.now();
        this._pickerEl.style.display = 'flex';
    }

    /**
     * Open the viewer straight at one of an airport's plates, e.g. the airport
     * diagram from the airport panel's DIAG tab. `match(plate)` picks it from the
     * airport's list; with no match the list stays open.
     */
    async showPlateForAirport(icao, match) {
        await this.showForAirport(icao);
        const idx = (this._plates || []).findIndex(match);
        if (idx >= 0) this._showPlate(idx);
    }

    async showForRoute() {
        if (this._loadPromise) {
            this._showMessage('Loading plates…');
            await this._loadPromise;
        }
        // No index loaded — fetch per-airport from local filesystem
        if (!this._plateIndex && this._routeAirports.length > 0) {
            this._showMessage('Loading plates…');
            // K-strip manually here because _plateIndex is null so _faaId() can't help yet.
            // Do NOT alias faaId back to icao — _buildPicker will resolve via _faaId() after fetch.
            await Promise.all(this._routeAirports.map(icao => {
                const faaId = (icao.length === 4 && icao[0] === 'K') ? icao.slice(1) : icao;
                return this._fetchSingleAirportIndex(faaId);
            }));
        }
        this._viewerEl.style.display = 'none';
        this._buildPicker(null);
        this._pickerShownAt = Date.now();
        this._pickerEl.style.display = 'flex';
    }

    /** Fetch plate list for a single airport from local NanoHTTPD filesystem. */
    async _fetchSingleAirportIndex(icao) {
        try {
            const resp = await _fetchWithTimeout(`${PLATES_BASE}/${encodeURIComponent(icao)}/index.json`);
            if (resp.status === 404) {
                // No index.json — try NanoHTTPD directory listing (always works if plates are on device)
                await this._fetchPlateList(icao);
                return;
            }
            if (!resp.ok) return;
            let data = await resp.json();
            // index.json may be { plates: [...] } or a flat array of filenames.
            // Normalize flat array to { plates: [{filename, name}, ...] }
            if (Array.isArray(data)) {
                // The pipeline creates two copies of each plate:
                //   - Raw FAA code: "05853BARMY.PDF"  (uppercase .PDF — meaningless name)
                //   - Readable name: "BARMY_FIVE_(RNAV).pdf"  (lowercase .pdf — human readable)
                // Only show lowercase .pdf files so names are meaningful.
                const readable = data.filter(f => typeof f === 'string' && f.endsWith('.pdf'));
                // Fall back to all PDFs if no readable files found (edge case)
                const pdfs = readable.length > 0
                    ? readable
                    : data.filter(f => typeof f === 'string' && /\.pdf$/i.test(f));
                data = { plates: pdfs.map(f => {
                    if (typeof f !== 'string') return f;
                    const name = f.replace(/\.pdf$/, '').replace(/_/g, ' ');
                    const type = /rnav|ils|vor|ndb|lda|loc|gls|rwy/i.test(name) ? 'IAP'
                               : /sid|departure/i.test(name) ? 'SID'
                               : /star|arrival/i.test(name) ? 'STAR'
                               : /odp|obstacle/i.test(name) ? 'ODP' : 'IAP';
                    return { filename: f, name, type };
                }) };
            }
            if (data.plates?.length) {
                if (!this._plateIndex) this._plateIndex = {};
                this._plateIndex[icao] = data;
            }
        } catch (err) {
            if (err.name === 'AbortError') {
                console.warn(`[ApproachCharts] Fetch timed out for ${icao} plates`);
            }
        }
    }

    /** Fetch plate list from NanoHTTPD directory listing when index.json is absent. */
    async _fetchPlateList(icao) {
        try {
            const resp = await _fetchWithTimeout(`${PLATES_BASE}/${encodeURIComponent(icao)}/list`);
            if (!resp.ok) return;
            const files = await resp.json();
            if (!Array.isArray(files) || files.length === 0) return;
            const plates = files.map(f => {
                const name = f.replace(/\.pdf$/, '').replace(/_/g, ' ');
                const type = /rnav|ils|vor|ndb|lda|loc|gls|rwy/i.test(name) ? 'IAP'
                           : /sid|departure/i.test(name) ? 'SID'
                           : /star|arrival/i.test(name) ? 'STAR'
                           : /odp|obstacle/i.test(name) ? 'ODP' : 'IAP';
                return { filename: f, name, type };
            });
            if (!this._plateIndex) this._plateIndex = {};
            this._plateIndex[icao] = { plates };
            console.log(`[ApproachCharts] Listed ${plates.length} plates for ${icao} from NanoHTTPD`);
        } catch (err) {
            if (err.name === 'AbortError') {
                console.warn(`[ApproachCharts] List timed out for ${icao}`);
            }
        }
    }

    /** Build a synthetic plate list from _geoIndex when no index.json is available.
     *  Prefers human-readable keys (e.g. RNAV_(GPS)_RWY_06) over raw FAA codes (05853R6). */
    _buildPlatesFromGeoIndex(icao) {
        if (!this._geoIndex) return null;
        const prefix = icao + '/';
        const plates = [];
        const seen = new Set(); // deduplicate by webp stem
        for (const key of Object.keys(this._geoIndex)) {
            if (!key.startsWith(prefix)) continue;
            const stem = key.slice(prefix.length);
            // Skip raw FAA code entries (start with digits e.g. "05853R6")
            // The georef index has duplicate entries — readable name preferred
            if (/^\d/.test(stem)) continue;
            const name = stem.replace(/_/g, ' ');
            const entry = this._geoIndex[key];
            const webpFile = entry?.webp ? entry.webp.split('/').pop() : null;
            if (webpFile && seen.has(webpFile)) continue;
            if (webpFile) seen.add(webpFile);
            const type = /rnav|ils|vor|ndb|lda|loc|gls|rwy/i.test(name) ? 'IAP'
                       : /sid|departure/i.test(name) ? 'SID'
                       : /star|arrival/i.test(name) ? 'STAR' : 'IAP';
            // Use readable stem as PDF filename (e.g. RNAV_(GPS)_RWY_06.pdf)
            plates.push({ filename: stem + '.pdf', name, type });
        }
        if (plates.length === 0) return null;
        return { plates };
    }

    /** Own-ship on the plate; lat/lon null hides it (no 3D GPS solution). */
    updateOwnship(lat, lon, heading) {
        this._ownshipPos = (lat == null || lon == null) ? null : { lat, lon };
        this._ownshipHeading = heading || 0;
        if (this._currentPlate && this._viewerEl.style.display !== 'none') {
            this._renderOwnship();
        }
    }

    hide() {
        if (this._pickerEl) this._pickerEl.style.display = 'none';
        if (this._viewerEl) this._viewerEl.style.display = 'none';
        this._currentPlate = null;
    }

    // ========== Map Overlay ==========

    showOnMap(idx) {
        if (idx === undefined) idx = this._plateIdx;
        if (idx < 0 || idx >= this._plates.length) return;

        const plate = this._plates[idx];
        const georef = this._findGeoref(plate);

        if (!georef || !georef.bounds || !georef.webp) {
            if (typeof app !== 'undefined') {
                const toast = app.showToast('No georef data for this plate');
                setTimeout(() => toast?.remove(), 3000);
            }
            return;
        }

        if (!this._leafletMap) return;

        // Remove existing overlay
        this.removeMapOverlay();

        const webpUrl = `${PLATES_BASE}/${georef.webp.split('/').map(encodeURIComponent).join('/')}`;
        const bounds = L.latLngBounds(georef.bounds);

        this._mapOverlay = L.imageOverlay(webpUrl, bounds, {
            opacity: 0.75,
            interactive: false,
            zIndex: 450,
        }).addTo(this._leafletMap);

        this._currentPlate = plate;
        this._plateIdx = idx;

        // Remember for toggle
        this._lastOverlayPlate = { idx, plate, georef };
        if (this._plateToggleBtn) this._plateToggleBtn.style.display = 'none';

        // Hide standalone viewer
        this._viewerEl.style.display = 'none';
        this._pickerEl.style.display = 'none';

        // Fit map to plate bounds with padding
        this._leafletMap.fitBounds(bounds, { padding: [20, 20] });

        // Show overlay control bar
        this._showOverlayBar(plate, georef);
    }

    removeMapOverlay() {
        if (this._mapOverlay) {
            this._leafletMap.removeLayer(this._mapOverlay);
            this._mapOverlay = null;
        }
        if (this._overlayBar) {
            this._overlayBar.remove();
            this._overlayBar = null;
        }
        // Show toggle button so user can re-display the plate
        if (this._lastOverlayPlate && this._plateToggleBtn) {
            this._plateToggleBtn.style.display = '';
        }
    }

    _togglePlateOverlay() {
        if (!this._lastOverlayPlate) return;
        const { idx, plate, georef } = this._lastOverlayPlate;
        // Re-add the overlay without re-fitting the map
        const webpUrl = `${PLATES_BASE}/${georef.webp.split('/').map(encodeURIComponent).join('/')}`;
        const bounds = L.latLngBounds(georef.bounds);

        this._mapOverlay = L.imageOverlay(webpUrl, bounds, {
            opacity: 0.75,
            interactive: false,
            zIndex: 450,
        }).addTo(this._leafletMap);

        this._currentPlate = plate;
        this._plateIdx = idx;
        if (this._plateToggleBtn) this._plateToggleBtn.style.display = 'none';
        this._showOverlayBar(plate, georef);
    }

    hasMapOverlay() {
        return !!this._mapOverlay;
    }

    // ========== DOM ==========

    _buildDOM() {
        // Plate picker overlay
        this._pickerEl = document.createElement('div');
        this._pickerEl.className = 'approach-picker';
        this._pickerEl.style.display = 'none';
        this._pickerEl.innerHTML = `
            <div class="approach-picker-header">
                <span>APPROACH CHARTS</span>
                <button class="btn-close approach-close-btn" data-action="close-picker">✕</button>
            </div>
            <div class="approach-picker-list"></div>
        `;
        wireTap(this._pickerEl.querySelector('[data-action="close-picker"]'), () => this.hide());

        // Plate viewer overlay
        this._viewerEl = document.createElement('div');
        this._viewerEl.className = 'approach-viewer';
        this._viewerEl.style.display = 'none';
        this._viewerEl.innerHTML = `
            <div class="approach-viewer-header">
                <button class="approach-nav-btn" data-action="prev">◀</button>
                <span class="approach-viewer-title"></span>
                <button class="approach-nav-btn" data-action="next">▶</button>
                <button class="approach-map-btn" data-action="show-on-map" title="Show on map">MAP</button>
                <button class="approach-load-btn" data-action="load-proc" title="Load procedure waypoints">LOAD</button>
                <button class="btn-close approach-close-btn" data-action="close-viewer">✕</button>
                <button class="approach-fullscreen-btn" data-action="fullscreen">⛶</button>
            </div>
            <div class="approach-viewer-body">
                <div class="plate-pan-container">
                    <img class="approach-plate-img" />
                    <canvas class="approach-ownship-canvas"></canvas>
                </div>
            </div>
        `;

        this._imgEl = this._viewerEl.querySelector('.approach-plate-img');
        this._canvasEl = this._viewerEl.querySelector('.approach-ownship-canvas');
        this._panContainer = this._viewerEl.querySelector('.plate-pan-container');
        this._mapBtn = this._viewerEl.querySelector('[data-action="show-on-map"]');

        // Viewer button handlers — use wireTap() for Android touch reliability
        wireTap(this._viewerEl.querySelector('[data-action="close-viewer"]'), () => {
            this._viewerEl.style.display = 'none';
            this._pickerEl.style.display = 'flex';
        });
        wireTap(this._viewerEl.querySelector('[data-action="prev"]'), () => this._navigate(-1));
        wireTap(this._viewerEl.querySelector('[data-action="next"]'), () => this._navigate(1));
        wireTap(this._viewerEl.querySelector('[data-action="fullscreen"]'), () => {
            this._viewerEl.requestFullscreen?.();
        });
        wireTap(this._mapBtn, () => this.showOnMap());
        wireTap(this._viewerEl.querySelector('[data-action="load-proc"]'), () => {
            if (this._currentPlate) this._loadCurrentPlateProc(this._currentPlate);
        });

        // Touch swipe for plate navigation (only when not zoomed in)
        let touchStartX = 0;
        this._viewerEl.addEventListener('touchstart', (e) => {
            touchStartX = e.touches[0].clientX;
        }, { passive: true });
        this._viewerEl.addEventListener('touchend', (e) => {
            if (this._viewerEl.style.display === 'none') return; // close button was tapped
            if (this._pz.scale > 1.05) return; // don't navigate while zoomed
            if (this._procPickerEl?.parentNode) return; // don't swipe while picking procedure
            const dx = e.changedTouches[0].clientX - touchStartX;
            if (Math.abs(dx) > 50) {
                this._navigate(dx < 0 ? 1 : -1);
            }
        });

        // Pinch-to-zoom + pan
        this._setupPanZoom();

        this._container.appendChild(this._pickerEl);
        this._container.appendChild(this._viewerEl);
    }

    _setupPanZoom() {
        const body = this._viewerEl.querySelector('.approach-viewer-body');
        this._panZoom = attachPinchZoom(body, this._panContainer, { onApply: () => this._renderOwnship() });
        this._pz = this._panZoom.state;
    }

    _resetPanZoom() {
        this._panZoom?.reset();
    }

    _buildPicker(focusIcao) {
        const listEl = this._pickerEl.querySelector('.approach-picker-list');
        this._plates = [];

        const seen = new Set();
        const airports = [];
        if (focusIcao && this._plateIndex?.[focusIcao]) {
            airports.push(focusIcao);
            seen.add(focusIcao);
        }
        for (const icao of this._routeAirports) {
            const faaId = this._faaId(icao);
            if (!seen.has(faaId) && this._plateIndex?.[faaId]) {
                airports.push(faaId);
                seen.add(faaId);
                seen.add(icao); // guard against duplicate if both KX60 and X60 appear in route
            }
        }

        if (airports.length === 0) {
            listEl.innerHTML = '<div class="approach-empty">No plates available for route airports</div>';
            return;
        }

        let html = '';
        for (const icao of airports) {
            const entry = this._plateIndex[icao];
            const plates = entry?.plates || (Array.isArray(entry) ? entry : []);
            if (plates.length === 0) continue;

            const sorted = [...plates].sort((a, b) => {
                const order = { IAP: 1, SID: 2, STAR: 3, DP: 4, ODP: 5, MIN: 6 };
                const ka = a.type || a.chart_code || '';
                const kb = b.type || b.chart_code || '';
                const typeOrder = (order[ka] || 8) - (order[kb] || 8);
                if (typeOrder !== 0) return typeOrder;
                // Within same type: MAP (georef) plates first
                const aGeo = !!this._findGeoref({ ...a, icao });
                const bGeo = !!this._findGeoref({ ...b, icao });
                return (aGeo ? 0 : 1) - (bGeo ? 0 : 1);
            });

            const aptName = entry?.name || '';
            const cur = this._plateCurrency(icao);
            const escTxt = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
            html += `<div class="approach-airport-group">
                <div class="approach-airport-header"><span class="approach-chevron">\u25bc</span> ${icao} ${aptName}</div>
                <div class="approach-currency${cur.bad ? ' is-bad' : ''}">${escTxt(cur.text)}</div>`;

            for (const plate of sorted) {
                const idx = this._plates.length;
                this._plates.push({ ...plate, icao });
                const hasGeo = !!this._findGeoref({ ...plate, icao });
                const geoIcon = hasGeo ? ' <span class="approach-geo-badge">MAP</span>' : '';
                html += `<button class="approach-plate-item" data-idx="${idx}">${plate.name || plate.chart_name || plate.filename || '?'}${geoIcon}</button>`;
            }

            html += '</div>';
        }

        listEl.innerHTML = html;

        // Collapsible airport group headers — same Android touch pattern
        listEl.querySelectorAll('.approach-airport-header').forEach(hdr => {
            let t0 = 0, x0 = 0, y0 = 0;
            hdr.addEventListener('touchstart', (e) => {
                t0 = Date.now();
                x0 = e.touches[0].clientX;
                y0 = e.touches[0].clientY;
            }, { passive: true });
            hdr.addEventListener('touchend', (e) => {
                const dx = Math.abs(e.changedTouches[0].clientX - x0);
                const dy = Math.abs(e.changedTouches[0].clientY - y0);
                if (dx < 20 && dy < 20 && (Date.now() - t0) < 500) {
                    e.preventDefault();
                    const group = hdr.closest('.approach-airport-group');
                    const collapsed = group.classList.toggle('collapsed');
                    hdr.querySelector('.approach-chevron').textContent = collapsed ? '\u25b6' : '\u25bc';
                }
            });
            hdr.addEventListener('click', () => {
                const group = hdr.closest('.approach-airport-group');
                const collapsed = group.classList.toggle('collapsed');
                hdr.querySelector('.approach-chevron').textContent = collapsed ? '\u25b6' : '\u25bc';
            });
        });

        // Direct per-button touch handlers — click delegation is unreliable in
        // scrollable containers on the Android/Capacitor WebView (same class of
        // issue as CLAUDE.md's "Leaflet Touch Handling" section documents for the
        // map layer). Each button gets its own touchstart/touchend with x+y
        // movement + time guard.
        listEl.querySelectorAll('.approach-plate-item').forEach(btn => {
            let t0 = 0, x0 = 0, y0 = 0;
            btn.addEventListener('touchstart', (e) => {
                t0 = Date.now();
                x0 = e.touches[0].clientX;
                y0 = e.touches[0].clientY;
            }, { passive: true });
            btn.addEventListener('touchend', (e) => {
                const dx = Math.abs(e.changedTouches[0].clientX - x0);
                const dy = Math.abs(e.changedTouches[0].clientY - y0);
                if (dx < 20 && dy < 20 && (Date.now() - t0) < 500) {
                    e.preventDefault();
                    this._showPlate(parseInt(btn.dataset.idx));
                }
            });
            // Fallback for non-touch (desktop) — guard against synthetic click ghost-tap
            btn.addEventListener('click', () => {
                if (Date.now() - this._pickerShownAt < 600) return;
                this._showPlate(parseInt(btn.dataset.idx));
            });
        });
    }

    /**
     * This airport's charts: cycle and expiry from what the tablet recorded at
     * sync (FaaCurrency, offline, 0901Z) -- the viewer showed none, so expired
     * charts looked current in flight (round 2 review, 2026-10-17). An airport
     * in a state whose sync failed has the previous cycle's files under this
     * cycle's index: said so.
     */
    _plateCurrency(icao) {
        const dev = FaaCurrency.deviceManifest();
        const p = FaaCurrency.products(dev, null, Date.now()).find((x) => x.key === 'plates');
        const entry = this._plateIndex?.[icao] || {};
        const st = String(entry.state || '').toUpperCase();
        if (st && (dev.plates?.failed_states || []).includes(st)) {
            return { text: `${st} charts not updated — previous cycle's; sync in MORE → Data Status`, bad: true };
        }
        return { text: FaaCurrency.describe({ ...p, cycle: entry.cycle || p.cycle }),
                 bad: p.state === 'expired' || p.state === 'unknown' };
    }

    _showPlate(idx) {
        if (idx < 0 || idx >= this._plates.length) return;

        this._resetPanZoom();
        this._plateIdx = idx;
        this._currentPlate = this._plates[idx];
        const plate = this._currentPlate;
        const file = plate.filename || plate.pdf_name;

        const body = this._viewerEl.querySelector('.approach-viewer-body');
        const prev = this._panContainer.querySelector('.approach-plate-pdf');
        if (prev) prev.remove();
        this._imgEl.style.display = 'none';

        // Check for WebP raster (georef plates) — enables pinch zoom
        const georef = this._findGeoref(plate);

        // All plates served from local NanoHTTPD at Documents/FlyTab/plates/
        const plateUrl = (f) => `${PLATES_BASE}/${plate.icao}/${encodeURIComponent(f)}`;

        // Takeoff/alternate minimums are one FAA document per volume (SE3TO.PDF:
        // 49 pages, every SE-3 airport); the pipeline's image is this airport's
        // own page(s). Drawing the PDF started at page 1 -- another airport
        // (2026-10-16, KTMB).
        const isMin = (plate.chart_code || plate.type || '').toUpperCase() === 'MIN';

        if (georef?.webp || (isMin && file)) {
            // Use WebP raster — pinch zoom works via _setupPinchZoom
            // webp path in geoIndex is relative to plates dir (e.g. "KLKR/05853R6.webp")
            const webpUrl = georef?.webp
                ? `${PLATES_BASE}/${georef.webp.split('/').map(encodeURIComponent).join('/')}`
                : plateUrl(file.replace(/\.pdf$/i, '.webp'));
            this._imgEl.style.display = '';
            this._imgEl.src = webpUrl;
            this._imgEl.style.transform = '';
            // If the webp file doesn't exist on device, fall back to PDF rendering --
            // except minimums: the volume PDF's first page is another airport's,
            // so say the page is missing instead (pre-merge review).
            this._imgEl.onerror = () => {
                this._imgEl.onerror = null;
                this._imgEl.style.display = 'none';
                if (isMin) {
                    const msg = document.createElement('div');
                    msg.className = 'approach-plate-pdf';
                    msg.style.cssText = 'padding:24px;background:var(--bg-primary);color:var(--text-primary);font-family:var(--font-ui);font-size:var(--text-md);font-weight:700;text-align:center;';
                    msg.textContent = `${plate.icao} ${plate.name || plate.chart_name || 'minimums'}: this airport's minimums page is not on this tablet — sync plates in MORE → Data Status.`;
                    this._panContainer.appendChild(msg);
                } else if (file && file.toLowerCase().endsWith('.pdf')) {
                    this._renderPdf(plateUrl(file), body);
                }
            };
        } else if (file && file.toLowerCase().endsWith('.pdf')) {
            // Render PDF with PDF.js — Capacitor's Android WebView has no built-in
            // PDF viewer, so a plain <iframe src="...pdf"> would show nothing
            this._renderPdf(plateUrl(file), body);
        } else {
            this._imgEl.style.display = '';
            this._imgEl.src = plateUrl(file);
            this._imgEl.style.transform = '';
        }

        // MAP button: show only when georef + map available
        this._mapBtn.style.display = (georef && this._leafletMap) ? '' : 'none';

        // Update title
        const titleEl = this._viewerEl.querySelector('.approach-viewer-title');
        titleEl.textContent = `${plate.icao} — ${plate.name || plate.chart_name || file}  (${idx + 1}/${this._plates.length})`;
        // The chart's cycle and expiry, red when expired or not updated.
        let cur = this._viewerEl.querySelector('.approach-currency');
        if (!cur) {
            cur = document.createElement('div');
            cur.className = 'approach-currency';
            const hdr = this._viewerEl.querySelector('.approach-viewer-header');
            if (hdr) hdr.after(cur); else this._viewerEl.prepend(cur);
        }
        const c = this._plateCurrency(plate.icao);
        cur.textContent = c.text;
        cur.classList.toggle('is-bad', c.bad);

        this._pickerEl.style.display = 'none';
        this._viewerEl.style.display = 'flex';

        this._renderOwnship();
    }

    async _renderPdf(url, body) {
        const prev = this._panContainer.querySelector('.approach-plate-pdf');
        if (prev) prev.remove();
        await renderPdfToContainer(url, this._panContainer, { cssClass: 'approach-plate-pdf', errorLabel: 'plate' });
    }

    _navigate(direction) {
        const newIdx = this._plateIdx + direction;
        if (newIdx >= 0 && newIdx < this._plates.length) {
            this._showPlate(newIdx);
        }
    }

    _geoKey(plate) {
        // Try PDF filename stem first — webp files on Pi are named by stem
        // (e.g. KLKR/05853R6.webp), not by chart name.
        const file = plate.filename || plate.pdf_name || '';
        if (file) {
            const stem = file.replace(/\.pdf$/i, '');
            const stemKey = `${plate.icao}/${stem}`;
            if (this._geoIndex?.[stemKey]) return stemKey;
        }
        // Fall back to chart name (e.g. "KLKR/RNAV_(GPS)_RWY_06")
        const name = plate.name || plate.chart_name || '';
        if (name) {
            const nameKey = `${plate.icao}/${name.replace(/\s+/g, '_')}`;
            if (this._geoIndex?.[nameKey]) return nameKey;
        }
        // Last resort: filename stem even if not in georef index
        const stem = file.replace(/\.pdf$/i, '');
        return `${plate.icao}/${stem}`;
    }

    /**
     * Find the best georef entry for a plate — prefers entries whose webp file
     * actually exists on device. The pipeline sometimes creates two geoIndex entries
     * for the same plate (raw FAA code "05853R6" and readable name "RNAV_(GPS)_RWY_06")
     * but only writes one webp file (the raw-code one). This method finds the
     * raw-code sibling so WebP overlay works.
     */
    _findGeoref(plate) {
        if (!this._geoIndex) return null;
        const preferredKey = this._geoKey(plate);
        const georef = this._geoIndex[preferredKey];
        if (!georef) return null;

        // If this entry's webp uses a readable name (not a raw FAA code), the webp
        // file may not exist. Look for a sibling entry with the same bounds whose
        // webp name starts with digits (raw FAA code — those always have real files).
        const webpFile = georef.webp ? georef.webp.split('/').pop().replace(/\.webp$/i, '') : '';
        if (webpFile && /^\d/.test(webpFile)) return georef; // already a raw-code webp — good

        // webp is readable-name or missing. Scan for raw-code sibling with same bounds.
        const prefix = plate.icao + '/';
        for (const [key, entry] of Object.entries(this._geoIndex)) {
            if (!key.startsWith(prefix)) continue;
            const stem = key.slice(prefix.length);
            if (!/^\d/.test(stem)) continue; // only raw-code keys
            if (!entry.webp || !entry.bounds) continue;
            if (this._boundsApproxMatch(georef.bounds, entry.bounds)) {
                return entry; // raw-code entry with same bounds — its webp exists
            }
        }
        return georef; // fall back to original (onerror in _showPlate handles missing webp)
    }

    _boundsApproxMatch(b1, b2, tol = 0.02) {
        if (!b1 || !b2 || b1.length < 2 || b2.length < 2) return false;
        return Math.abs(b1[0][0] - b2[0][0]) < tol
            && Math.abs(b1[0][1] - b2[0][1]) < tol
            && Math.abs(b1[1][0] - b2[1][0]) < tol
            && Math.abs(b1[1][1] - b2[1][1]) < tol;
    }

    // ========== Map Overlay Bar ==========

    _showOverlayBar(plate, georef) {
        if (this._overlayBar) this._overlayBar.remove();

        const bar = document.createElement('div');
        bar.className = 'plate-overlay-bar';
        bar.innerHTML = `
            <span class="plate-overlay-name">${plate.icao} — ${plate.name || ''}</span>
            <input type="range" class="plate-opacity-slider" min="20" max="100" value="75" step="5">
            <button class="btn-close plate-overlay-close">✕</button>
        `;

        bar.querySelector('.plate-opacity-slider').addEventListener('input', (e) => {
            if (this._mapOverlay) {
                this._mapOverlay.setOpacity(parseInt(e.target.value) / 100);
            }
        });

        const closeBtn = bar.querySelector('.plate-overlay-close');
        let closeTouchFired = false;
        closeBtn.addEventListener('touchstart', (e) => {
            e.stopPropagation();
            closeTouchFired = true;
            this.removeMapOverlay();
            setTimeout(() => { closeTouchFired = false; }, 400);
        });
        closeBtn.addEventListener('click', () => {
            if (!closeTouchFired) this.removeMapOverlay();
        });

        // Insert into the map container so it floats over the map
        const mapContainer = this._leafletMap.getContainer();
        mapContainer.appendChild(bar);
        this._overlayBar = bar;
    }

    // ========== Ownship Rendering (standalone viewer) ==========

    _renderOwnship() {
        if (!CockpitConfig.get('approachCharts.georefEnabled')) return;
        if (!this._currentPlate || !this._ownshipPos || !this._geoIndex) {
            this._canvasEl.style.display = 'none';
            return;
        }

        const geoKey = this._geoKey(this._currentPlate);
        const georef = this._geoIndex[geoKey];
        if (!georef || !georef.corners) {
            this._canvasEl.style.display = 'none';
            return;
        }

        if (!this._imgEl.naturalWidth) {
            this._imgEl.onload = () => this._renderOwnship();
            return;
        }

        const corners = georef.corners;
        const imgW = this._imgEl.naturalWidth;
        const imgH = this._imgEl.naturalHeight;
        const lat = this._ownshipPos.lat;
        const lon = this._ownshipPos.lon;

        const latFrac = (lat - corners.bottomLeft[0]) / (corners.topLeft[0] - corners.bottomLeft[0]);
        const lonFrac = (lon - corners.topLeft[1]) / (corners.topRight[1] - corners.topLeft[1]);

        if (latFrac < -0.1 || latFrac > 1.1 || lonFrac < -0.1 || lonFrac > 1.1) {
            this._canvasEl.style.display = 'none';
            return;
        }

        // Use offsetWidth/Height (unscaled display size) so ownship coords are
        // in the same space as the canvas, regardless of current zoom level.
        // The pan-container transform moves both image and canvas together.
        const dispW = this._imgEl.offsetWidth;
        const dispH = this._imgEl.offsetHeight;
        if (!dispW || !dispH) return;

        this._canvasEl.width = dispW;
        this._canvasEl.height = dispH;
        this._canvasEl.style.display = 'block';

        const drawX = lonFrac * dispW;
        const drawY = (1 - latFrac) * dispH;

        const ctx = this._canvasEl.getContext('2d');
        ctx.clearRect(0, 0, this._canvasEl.width, this._canvasEl.height);

        const size = CockpitConfig.get('approachCharts.ownshipIconSize') || 24;
        ctx.save();
        ctx.translate(drawX, drawY);
        ctx.rotate((this._ownshipHeading || 0) * Math.PI / 180);

        ctx.beginPath();
        ctx.moveTo(0, -size / 2);
        ctx.lineTo(size / 3, size / 2);
        ctx.lineTo(0, size / 3);
        ctx.lineTo(-size / 3, size / 2);
        ctx.closePath();

        ctx.fillStyle = '#00d4ff';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
        ctx.restore();
    }

    // ========== CIFP Procedure Loading ==========

    /**
     * Procedures at an airport, for the route planner: { key, procs: [{ name,
     * type: 'APPROACH'|'SID'|'STAR', transitions }] }. `key` is the CIFP bundle
     * key (4-letter ids are K-prefixed, 3-character FAA ids are not).
     */
    async proceduresFor(icao) {
        if (!this._cifpBundle) await this._loadCifpFromDisk();
        const id = String(icao || '').toUpperCase();
        const bare = id.length === 4 && id[0] === 'K' ? id.slice(1) : id;
        const key = this._cifpBundle?.[id] ? id : (this._cifpBundle?.[bare] ? bare : id);
        const a = this._cifpBundle?.[key];
        return {
            key,
            loaded: !!this._cifpBundle,
            procs: (a?.procedures || []).map(p => ({
                name: p.name || p.proc_name,
                type: p.proc_type || 'APPROACH',
                transitions: p.transitions || [],
            })),
        };
    }

    /** Load a procedure into the route (fires cifp:load-procedure, as the plate viewer does). */
    loadProcedure(icao, procName, transition) {
        return this._loadProcedure(icao, procName, transition || '');
    }

    /**
     * The CIFP procedure a plate shows, or null (the caller then shows the full
     * picker). Type, runway and Y/Z suffix must all agree: matching on the runway
     * alone loaded the ILS from an RNAV plate (KBEH RNAV (GPS) RWY 28, 2026-12-28).
     *
     * @param {string} chartName  FAA chart name, e.g. 'RNAV (GPS) Y RWY 28L'
     * @param {Array}  procs      [{ proc_name, proc_type, transitions }]
     */
    static matchPlateToProc(chartName, procs) {
        const c = String(chartName || '').toUpperCase();
        // First letter of the CIFP name for each chart type. Kept strict: KLNS has a
        // VOR and a VOR/DME plate to runway 08, and only the VOR/DME (D08) is coded.
        const TYPES = [
            [/^RNAV \(RNP\)/, 'H'], [/^RNAV \(GPS\)/, 'R'], [/^GPS\b/, 'P'], [/^ILS\b/, 'I'],
            [/^LOC\b.*\bBC\b/, 'B'], [/^LOC\b/, 'L'], [/^LDA\b/, 'X'], [/^SDF\b/, 'U'], [/^GLS\b/, 'J'],
            [/^VOR\/DME\b/, 'D'], [/^VOR\b/, 'VS'], [/^NDB\/DME\b/, 'Q'], [/^NDB\b/, 'N'], [/^TACAN\b/, 'T'],
        ];
        const types = TYPES.find(([re]) => re.test(c))?.[1];
        const rwy = c.match(/\bRWY\s*(\d{1,2})([LRC]?)(?![\dLRC/])/);
        if (!types || !rwy) return null;            // copter, visual, circling-only (VOR-A)
        const suffix = c.slice(0, rwy.index).match(/\b([S-Z])\b/)?.[1] || '';
        // CIFP: R28, R28L, R28-Y, R28LY
        const tail = rwy[1].padStart(2, '0') + rwy[2] + (suffix && !rwy[2] ? '-' : '') + suffix;
        const hits = procs.filter((p) => {
            const n = p.proc_name.toUpperCase();
            return p.proc_type === 'APPROACH' && types.includes(n[0]) && n.slice(1) === tail;
        });
        return hits.length === 1 ? hits[0] : null;  // two codings (V34 and S34 at KOQU): the pilot picks
    }

    /**
     * The fix where an RNAV (GPS) approach's transitions join the final course
     * (KBEH RNAV 28: GIDPE), for when ATC clears the aircraft direct to it; null
     * when it is already offered as a transition. RNAV (GPS) only: on an ILS/LOC
     * this can be a database-only fix (CFxxx) that is not on the plate. Not called
     * "IF" on screen: the bundle does not carry the fix's charted role.
     */
    static directEntryFix(proc, steps) {
        if (!/^[RP]\d/.test(proc?.proc_name || '') || !Array.isArray(steps)) return null;
        const id = (s) => (s?.fix_id || '').trim();
        const first = id(steps.find((s) => s.transition === ''));
        if (!first || /^RW\d/.test(first) || proc.transitions.includes(first)) return null;
        const joins = proc.transitions.some((t) => id(steps.filter((s) => s.transition === t).pop()) === first);
        return joins ? first : null;
    }

    async _loadCurrentPlateProc(plate) {
        const icao = plate.icao;
        try {
            // Ensure CIFP bundle is loaded before checking
            if (!this._cifpBundle) {
                this._showToast('Loading CIFP data…');
                await this._loadCifpFromDisk();
            }
            const airportCifp = this._cifpBundle?.[icao];
            if (!airportCifp) {
                this._showToast('No procedures for ' + icao);
                return;
            }
            const rawProcs = airportCifp.procedures || [];
            // Bundle uses {name, transitions}; normalize to {proc_name, proc_type, transitions}
            const procs = rawProcs.map(p => ({
                proc_name: p.name || p.proc_name,
                proc_type: p.proc_type || 'APPROACH',
                transitions: p.transitions || [],
            }));
            if (procs.length === 0) {
                this._showToast('No procedures for ' + icao);
                return;
            }

            // The procedure loaded must be the one on the plate: no exact match -> full picker.
            const matched = ApproachCharts.matchPlateToProc(plate.name || plate.chart_name, procs);
            const direct = matched
                ? ApproachCharts.directEntryFix(matched, airportCifp.details?.[matched.proc_name]) : null;

            if (matched && (matched.transitions.length > 1 || direct)) {
                // Jump straight to IAF/transition picker
                this._renderIafPicker(icao, matched, direct);
            } else if (matched) {
                // Single or no transition — load directly
                this._loadProcedure(icao, matched.proc_name, matched.transitions[0] || '');
            } else {
                // Couldn't match plate to procedure — show full picker
                this._renderProcPicker(icao, procs);
            }
        } catch (err) {
            this._showToast('Failed to load procedures');
        }
    }

    async _showProcedurePicker(icao) {
        try {
            const airportCifp = this._cifpBundle?.[icao];
            if (!airportCifp) {
                this._showToast('No procedures — CIFP data not loaded');
                return;
            }
            const rawProcs = airportCifp.procedures || [];
            const procs = rawProcs.map(p => ({
                proc_name: p.name || p.proc_name,
                proc_type: p.proc_type || 'APPROACH',
                transitions: p.transitions || [],
            }));
            if (procs.length === 0) {
                this._showToast('No procedures for ' + icao);
                return;
            }
            this._renderProcPicker(icao, procs);
        } catch (err) {
            this._showToast('Failed to load procedures');
        }
    }

    _renderProcPicker(icao, procs) {
        // Remove existing picker
        if (this._procPickerEl) this._procPickerEl.remove();

        const el = document.createElement('div');
        el.className = 'cifp-proc-picker';

        // Group by type
        const groups = { APPROACH: [], SID: [], STAR: [] };
        for (const p of procs) {
            const g = groups[p.proc_type] || [];
            g.push(p);
            groups[p.proc_type] = g;
        }

        let html = `<div class="cifp-proc-header">
            <span>${icao} PROCEDURES</span>
            <button class="btn-close cifp-proc-close">✕</button>
        </div><div class="cifp-proc-list">`;

        for (const [type, list] of Object.entries(groups)) {
            if (list.length === 0) continue;
            html += `<div class="cifp-proc-group-label">${type}</div>`;
            for (const p of list) {
                const transText = p.transitions.length > 0
                    ? ` (${p.transitions.join(', ')})`
                    : '';
                html += `<div class="cifp-proc-item" data-proc="${p.proc_name}" data-type="${p.proc_type}">${p.proc_name}${transText}</div>`;
            }
        }
        html += '</div>';
        el.innerHTML = html;

        wireTap(el.querySelector('.cifp-proc-close'), () => el.remove());

        el.querySelectorAll('.cifp-proc-item').forEach(item => {
            wireTap(item, () => {
                const procName = item.dataset.proc;
                const proc = procs.find(p => p.proc_name === procName);
                if (proc && proc.transitions.length > 1) {
                    this._renderTransitionPicker(icao, proc, el);
                } else {
                    const transition = proc?.transitions[0] || '';
                    this._loadProcedure(icao, procName, transition);
                    el.remove();
                }
            });
        });

        this._procPickerEl = el;
        this._container.appendChild(el);
    }

    _renderIafPicker(icao, proc, directFix = null) {
        if (this._procPickerEl) this._procPickerEl.remove();
        const el = document.createElement('div');
        el.className = 'cifp-proc-picker';
        let html = `<div class="cifp-proc-header">
            <span>${proc.proc_name} — SELECT START FIX</span>
            <button class="btn-close cifp-proc-close">\u2715</button>
        </div><div class="cifp-proc-list">`;
        for (const t of proc.transitions) {
            html += `<div class="cifp-proc-item" data-trans="${t}">${t}</div>`;
        }
        // '' = no transition: the route starts at the fix itself.
        if (directFix) html += `<div class="cifp-proc-item" data-trans="">Direct to ${directFix} \u2014 only when cleared by ATC</div>`;
        html += '</div>';
        el.innerHTML = html;
        wireTap(el.querySelector('.cifp-proc-close'), () => el.remove());
        el.querySelectorAll('.cifp-proc-item').forEach(item => {
            wireTap(item, () => {
                this._loadProcedure(icao, proc.proc_name, item.dataset.trans);
                el.remove();
            });
        });
        this._procPickerEl = el;
        this._container.appendChild(el);
    }

    _renderTransitionPicker(icao, proc, parentEl) {
        const listEl = parentEl.querySelector('.cifp-proc-list');
        listEl.innerHTML = `<div class="cifp-proc-group-label">${proc.proc_name} — SELECT TRANSITION</div>`;

        for (const t of proc.transitions) {
            const item = document.createElement('div');
            item.className = 'cifp-proc-item';
            item.textContent = t;
            wireTap(item, () => {
                this._loadProcedure(icao, proc.proc_name, t);
                parentEl.remove();
            });
            listEl.appendChild(item);
        }
    }

    async _loadProcedure(icao, procName, transition) {
        try {
            const airportCifp = this._cifpBundle?.[icao];
            const rawSteps = airportCifp?.details?.[procName];
            if (!rawSteps || rawSteps.length === 0) {
                this._showToast('No procedure detail for ' + procName);
                return;
            }

            // NASR bundle K-prefixes 3-char FAA ids (X60 → KX60). Use nasrIcao for
            // all getAirport() calls so RW## fixes resolve to real coordinates.
            const nasrIcao = icao.length <= 3 ? 'K' + icao : icao;

            // Build ordered sequence: transition steps first, then common segment
            const transSteps = rawSteps.filter(s => s.transition === transition);
            const commonSteps = rawSteps.filter(s => s.transition === '');
            const ordered = [...transSteps, ...commonSteps];

            // Deduplicate by fix_id (no lat/lon check — coordinates resolved from NASR below)
            const seen = new Set();
            const uniqueSteps = ordered.filter(s => {
                const id = (s.fix_id || '').trim();
                if (!id) return false;
                if (seen.has(id)) return false;
                seen.add(id);
                return true;
            });

            if (uniqueSteps.length === 0) {
                this._showToast('No waypoints in procedure');
                return;
            }

            // Resolve coordinates from NASR DB for each step.
            // CIFP bundle has null lat/lon — must look up by fix_id.
            const resolveCoords = async (id, section) => {
                if (!this._nasrDb) return null;
                try {
                    // RW## pattern: runway threshold — use nasrIcao (K-prefixed) for getAirport
                    if (/^RW\d/.test(id) || section === 'PG') {
                        const r = await this._nasrDb.getAirport(nasrIcao);
                        // The runway threshold (displaced threshold where there is one);
                        // bundle v10 / airports without runway positions fall back to the
                        // airport reference point, as before.
                        const thr = ApproachCharts.runwayThreshold(r, id);
                        if (thr) return { lat: thr.lat, lon: thr.lon };
                        if (typeof DiagLog !== 'undefined') {
                            DiagLog.log('approach', `${id}: no threshold in NASR \u2014 airport reference point used`);
                        }
                        if (r?.lat) return { lat: r.lat, lon: r.lon };
                        return null;
                    }
                    if (section === 'D') {
                        const r = await this._nasrDb.getNavaid(id);
                        if (r?.lat) return { lat: r.lat, lon: r.lon };
                    } else if (section === 'PA') {
                        const r = await this._nasrDb.getAirport(id);
                        if (r?.lat) return { lat: r.lat, lon: r.lon };
                    } else {
                        // PC, EA, unset — fix first, navaid fallback
                        let r = await this._nasrDb.getFix(id);
                        if (r?.lat) return { lat: r.lat, lon: r.lon };
                        r = await this._nasrDb.getNavaid(id);
                        if (r?.lat) return { lat: r.lat, lon: r.lon };
                    }
                } catch {}
                return null;
            };

            const resolved = await Promise.all(uniqueSteps.map(async s => {
                const id = (s.fix_id || '').trim();
                const coords = await resolveCoords(id, s.fix_section || '');
                if (!coords) return null;
                return { ...s, fix_id: id, lat: coords.lat, lon: coords.lon };
            }));
            const steps = resolved.filter(Boolean);

            if (steps.length === 0) {
                this._showToast('No waypoints with coordinates found in NASR');
                return;
            }

            // altitude1 in the pipeline bundle is already in feet (confirmed from real data:
            // KLKR CORON IAF = 2200 ft, RW06 = 507 ft matches field elevation).
            const toWp = s => ({
                icao: s.fix_id,
                name: s.fix_id,
                lat: s.lat,
                lon: s.lon,
                alt: s.altitude1 > 0 ? s.altitude1 : null,
                altLocked: s.altitude1 > 0,
            });

            // RW## = runway threshold fix. All fixes from IAF through RW## go
            // insertBefore the airport; everything after (MAP, missed approach) goes insertAfter.
            const rwIdx = steps.findIndex(s => /^RW\d/.test(s.fix_id));

            let insertBefore, insertAfter;

            if (rwIdx < 0) {
                insertBefore = steps.map(toWp);
                insertAfter = [];
            } else {
                insertBefore = steps.slice(0, rwIdx + 1).map(toWp);
                insertAfter  = steps.slice(rwIdx + 1).map(toWp);
            }

            // Airport waypoint for empty-route case.
            // Lock altitude to field elevation so it doesn't inherit cruise altitude.
            const rwStep = rwIdx >= 0 ? steps[rwIdx] : steps[steps.length - 1];
            let aptElev = null;
            if (this._nasrDb) {
                try {
                    const aptData = await this._nasrDb.getAirport(nasrIcao);
                    aptElev = aptData?.elev_ft ?? null;
                } catch {}
            }
            // Deliberate: the destination airport waypoint takes the RW step's
            // coordinates, so it now sits at the landing threshold (not the airport
            // reference point) -- and insertApproach caches it for the planner session.
            const airportWp = rwStep
                ? { icao, name: icao, lat: rwStep.lat, lon: rwStep.lon, type: 'APT',
                    elev_ft: aptElev, alt: aptElev ?? 0, altLocked: true }
                : null;

            document.dispatchEvent(new CustomEvent('cifp:load-procedure', {
                // procType: an approach replaces an approach, not the arrival (STAR) before it.
                detail: { icao, procName, transition, insertBefore, insertAfter, airportWp,
                          procType: (airportCifp?.procedures || []).find((p) => (p.name || p.proc_name) === procName)?.proc_type || 'APPROACH' },
            }));

            const labels = [...insertBefore.map(w => w.icao), icao, ...insertAfter.map(w => w.icao)];
            this._showToast(`Approach: ${labels.join(' → ')}`);
        } catch (err) {
            this._showToast('Failed to load procedure');
        }
    }

    _showToast(msg) {
        if (typeof app !== 'undefined' && app.showToast) {
            const toast = app.showToast(msg);
            setTimeout(() => toast?.remove(), 3000);
        }
    }

    _showMessage(msg) {
        this._pickerEl.querySelector('.approach-picker-list').innerHTML =
            `<div class="approach-empty">${msg}</div>`;
        this._pickerEl.style.display = 'flex';
    }
}
