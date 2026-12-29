/**
 * FlyTab — Weather Briefing Panel
 * Route weather timeline using NOAA GFS MOS (MAV short-range + MEX extended).
 *
 * Two display modes:
 *   7-DAY  — one column per day, worst flight category during prime flying hours.
 *            MEX data extends to day 8. Useful for "which day should I fly?"
 *   24H    — one column per 3h period, next 24h from MAV data.
 *            Detailed ceiling / vis / wind per period.
 *
 * Go/No-Go summary bar shows the planned day vs. alternatives at a glance.
 * Tap any airport row to expand full MOS detail table.
 */
class WxBriefing {
    /** Flight category for a class name: only the categories the CSS knows, else 'unknown'. */
    static _catClass(cat) {
        const c = typeof cat === 'string' ? cat.toUpperCase() : '';
        return ['VFR', 'MVFR', 'IFR', 'LIFR'].includes(c) ? c.toLowerCase() : 'unknown';
    }

    constructor(db, config = {}) {
        this._db           = db;
        this._config       = config;
        this._el           = null;
        this._flightPlan   = null;
        this._mosData      = null;
        this._mode         = 'day';
        this._loading      = false;
        this._expandedIcao = null;
        this.visible       = false;

        this._metarData    = null;
        this._tafData      = null;
        this._tafFetchFailed = false;
        this._metarPartialFail = false;
        this._tafPartialFail = false;
        this._mosFetchError = null;
        this._airmets      = null;
        this._afds         = null;
        this._notams         = null;
        this._enrouteNotams  = null;

        this._metarFetchedAt       = 0;
        this._airmetFetchedAt      = 0;
        this._afdFetchedAt         = 0;
        this._notamFetchedAt       = 0;
        this._enrouteNotamFetchedAt = 0;

        this._routeCoords  = null;

        const savedCorridor = parseInt(localStorage.getItem('flytab_wx_corridor'));
        this._corridorMi    = [10, 25, 50].includes(savedCorridor) ? savedCorridor : 25;
        this._notamFetchError = null;
        this._enrouteNotamFetchError = null;
        // Stations / ARTCCs whose NOTAMs shown are the last downloaded, not
        // this refresh's ([{ station, at }]), and those with none at all.
        this._notamStale = null;
        this._notamMissing = null;
        this._enrouteNotamStale = null;
        this._enrouteNotamMissing = null;
        this._airmetFetchError = null;
        this._lightsExpanded = false;
        this._notamSearch = '';
        this._tafPillOpen = new Set();
        this._mosPillOpen = new Set();
    }

    init() {
        this._buildPanel();
    }

    show() {
        if (!this._el) this.init();
        this._el.classList.add('visible');
        this.visible = true;

        if (!this._mosData && this._flightPlan?.weather_cache?.mos) {
            this._mosData = this._normalizeMos(this._flightPlan.weather_cache.mos);
        }

        this._renderAll();
        this._fetchColdSections();
    }

    hide() {
        this._el?.classList.remove('visible');
        this.visible = false;
        this._tafPillOpen.clear();
        this._mosPillOpen.clear();
    }

    setFlightPlan(plan) {
        const before = this._getStationList().join(',');
        this._flightPlan = plan;
        // A new route's NOTAMs, not the old route's for up to 15 min; its saved
        // ones (and their TFRs on the map) at once, also at startup (2026-10-19).
        if (this._getStationList().join(',') !== before) {
            this._notamFetchedAt = this._enrouteNotamFetchedAt = 0;
            this._notams = []; this._enrouteNotams = [];
            this._notamStale = this._notamMissing = this._enrouteNotamStale = this._enrouteNotamMissing = null;
            this._notamFetchError = this._enrouteNotamFetchError = null;
            // A fetch still running is for the old route: its answer is dropped
            // (it was applied to the new route -- review 2026-10-19).
            this._notamGen = (this._notamGen || 0) + 1; this._enrouteGen = (this._enrouteGen || 0) + 1;
            this._notamBusy = this._enrouteBusy = false;
            this._routeCoords = null;
            // The saved airport NOTAMs are restored at once (before the first
            // await); the download does not wait for the en-route part's route
            // lookup (it could hang on the NASR database -- review).
            Promise.resolve().then(() => {
                this._restoreSavedNotams().catch((e) => console.warn('WX: saved NOTAMs not restored:', e));
                if (this.visible) this._fetchColdSections();
            });
        }
        if (plan?.weather_cache?.mos) this._mosData = this._normalizeMos(plan.weather_cache.mos);
        this._routeCoords = null;
        if (this.visible) this._renderAll();
    }

    _fetchColdSections() {
        const now = Date.now();
        const TTL15 = 15 * 60000;
        const TTL60 = 60 * 60000;

        const fetches = [];
        if (now - this._metarFetchedAt  > TTL15) fetches.push(this._fetchMetarTaf());
        if (now - this._airmetFetchedAt > TTL15) fetches.push(this._fetchAirmets());
        if (now - this._afdFetchedAt    > TTL60) fetches.push(this._fetchAfds());
        if (now - this._notamFetchedAt        > TTL15) fetches.push(this._fetchNotams());
        if (now - this._enrouteNotamFetchedAt > TTL15) fetches.push(this._fetchEnrouteNotams());

        if (fetches.length) Promise.allSettled(fetches);
    }

    _refreshAll() {
        this._notamFetchError = null;
        this._enrouteNotamFetchError = null;
        this._metarFetchedAt = this._airmetFetchedAt = this._afdFetchedAt =
            this._notamFetchedAt = this._enrouteNotamFetchedAt = 0;
        this._fetchMos();
        this._fetchColdSections();
    }


    _renderAll() {
        if (!this._el) return;
        this._renderSummaryBar();
        this._renderAgeGroup();
        this._renderMos();
        this._renderMetarSection();
        this._renderAirmetSection();
        this._renderAfdSection();
        this._renderNotamSection();
        this._renderPlanningSection();
    }

    _section(id) {
        return this._el?.querySelector(`#${id}`);
    }

    _setSection(id, html) {
        const el = this._section(id);
        if (el) el.innerHTML = html;
    }

    _loadingHtml(label) {
        return `<div class="wx-section-loading">Fetching ${label}…</div>`;
    }

    _errorHtml(label) {
        return `<div class="wx-section-error">⚠ ${label} unavailable — tap ↻ to retry</div>`;
    }

    _renderAgeGroup() {
        const el = this._section('wx-age-group');
        if (!el) return;
        const now = Date.now();
        const age = (ts) => {
            if (!ts) return null;
            const m = Math.round((now - ts) / 60000);
            return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`;
        };
        const tag = (label, ts, ttl) => {
            const a = age(ts);
            const stale = !a || (now - ts) > ttl;
            return `<span class="wx-age-tag${stale ? ' wx-age-stale' : ''}">
                <span class="wx-age-dot"></span>
                <b>${label}</b>${a ? ' ' + a : ' —'}
            </span>`;
        };
        el.innerHTML =
            tag('MOS', this._mosData ? new Date(this._mosData.fetched_at).getTime() : 0, 60 * 60000) +
            tag('METARs', this._metarFetchedAt, 15 * 60000) +
            tag('AIRMETs', this._airmetFetchedAt, 15 * 60000) +
            tag('NOTAMs', this._notamFetchedAt, 15 * 60000);
    }

    _isWarm(ts, ttlMinutes) {
        return ts > 0 && (Date.now() - ts) < ttlMinutes * 60000;
    }

    _renderSummaryBar() {
        const bar = this._el?.querySelector('#wx-summary-bar');
        if (!bar) return;
        const stations = this._getStationList();
        const dep  = stations[0]  || '—';
        const dest = stations[stations.length - 1] || '—';
        const route = dep !== dest ? `${dep} → ${dest}` : dep;

        let badgeHtml = '';
        if (this._mosData) {
            const best = this._findBestDay(stations);
            if (best) {
                const label = this._isSameDay(best.date, new Date())
                    ? 'Today'
                    : this._dayLabel(best.date);
                const cls = (best.worstCat || 'unknown').toLowerCase();
                badgeHtml = `<span class="wx-summary-badge ${cls}">${label}: ${best.worstCat}</span>`;
            }
        }

        bar.innerHTML = `<span class="wx-summary-route">${route}</span>${badgeHtml}`;
    }

    _renderMos() {
        const sec = this._section('wx-mos-section');
        if (!sec) return;
        sec.innerHTML = '';

        const allStations = this._getStationList();
        // Filter to only stations that have MOS data
        const stations = this._mosData
            ? allStations.filter(id => {
                const stData = this._mosData.stations?.[id] || this._mosData[id];
                return stData != null;
            })
            : allStations;
        if (!stations.length) {
            sec.innerHTML = '<div class="wx-section-empty">No flight plan loaded.</div>';
            return;
        }

        if (this._loading) {
            sec.innerHTML = this._loadingHtml('MOS');
            return;
        }

        if (!this._mosData) {
            sec.innerHTML = this._mosFetchError
                ? `<div class="wx-section-error">⚠ ${this._escHtml(this._mosFetchError)} · tap ↻ to retry</div>`
                : '<div class="wx-section-empty">No MOS cached. Tap ↻ to fetch.</div>';
            return;
        }

        const wrap = document.createElement('div');
        wrap.className = 'wx-mos-wrap';

        if (this._mosFetchError) {
            wrap.insertAdjacentHTML('beforeend',
                `<div class="wx-section-error">⚠ ${this._escHtml(this._mosFetchError)} · tap ↻ to retry</div>`);
        }

        if (this._mode === 'day') {
            wrap.appendChild(this._buildDayGrid(stations));
            const best = this._findBestDay(stations);
            if (best) {
                const note = document.createElement('div');
                note.className = 'wx-mos-note';
                note.textContent = `Best: ${this._dayLabel(best.date)} (${best.worstCat}) · Days 6–8 trend only`;
                wrap.appendChild(note);
            }
        } else {
            wrap.appendChild(this._buildHourGrid(stations));
        }

        if (this._mosData.fetched_at) {
            const ageMin = Math.round((Date.now() - new Date(this._mosData.fetched_at)) / 60000);
            const ageEl = document.createElement('div');
            ageEl.className = 'wx-mos-note';
            ageEl.textContent = `MOS ${ageMin < 60 ? ageMin + 'm' : Math.round(ageMin / 60) + 'h'} old`;
            wrap.appendChild(ageEl);
        }

        sec.appendChild(wrap);
    }
    _renderMetarSection() {
        const sec = this._section('wx-metar-section');
        if (!sec) return;

        sec.innerHTML = '';

        // Corridor chip row — render before early returns so it persists during loading
        const chips = document.createElement('div');
        chips.className = 'wx-corridor-chips';
        for (const mi of [10, 25, 50]) {
            const btn = document.createElement('button');
            btn.className = 'wx-corridor-chip' + (this._corridorMi === mi ? ' active' : '');
            btn.textContent = `${mi} mi`;
            btn.addEventListener('click', () => {
                if (this._corridorMi === mi) return;
                this._corridorMi = mi;
                localStorage.setItem('flytab_wx_corridor', String(mi));
                this._metarFetchedAt = 0;
                this._metarData = null;
                this._renderAirmetSection();
                this._fetchMetarTaf();
            });
            chips.appendChild(btn);
        }
        sec.appendChild(chips);

        if (this._metarData === null) {
            sec.insertAdjacentHTML('beforeend', this._loadingHtml('METARs & TAFs'));
            return;
        }
        if (this._metarData._error) {
            sec.insertAdjacentHTML('beforeend', this._errorHtml('METARs & TAFs'));
            return;
        }

        const stations = this._getStationList();
        const allIcaos = Object.keys(this._metarData).filter(k => k !== '_error');
        const routeIndexMap = new Map(stations.map((id, i) => [id, i]));
        const coords = this._routeCoords || [];

        const sorted = [...allIcaos].sort((a, b) => {
            const aIdx = routeIndexMap.has(a) ? routeIndexMap.get(a) : Infinity;
            const bIdx = routeIndexMap.has(b) ? routeIndexMap.get(b) : Infinity;
            const aOnRoute = aIdx < Infinity, bOnRoute = bIdx < Infinity;
            if (aOnRoute !== bOnRoute) return aOnRoute ? -1 : 1;
            if (aOnRoute) return aIdx - bIdx;   // both on-route: preserve dep→dest order
            if (!coords.length) return 0;
            const distA = this._distToNearestCoord(this._metarData[a]?.lat, this._metarData[a]?.lon, coords);
            const distB = this._distToNearestCoord(this._metarData[b]?.lat, this._metarData[b]?.lon, coords);
            return distA - distB;
        });

        const count = allIcaos.length;

        // Section header
        const hdrDiv = document.createElement('div');
        hdrDiv.className = 'wx-section-hdr';
        hdrDiv.innerHTML = `
            <span class="wx-section-hdr-title">METARs &amp; TAFs</span>
            <span class="wx-section-hdr-sub">${count} STATION${count !== 1 ? 'S' : ''}</span>
        `;
        sec.appendChild(hdrDiv);

        if (this._tafFetchFailed) {
            sec.insertAdjacentHTML('beforeend',
                '<div class="wx-section-error">⚠ TAFs unavailable — showing METARs only · tap ↻ to retry</div>');
        } else if (this._tafPartialFail) {
            sec.insertAdjacentHTML('beforeend',
                '<div class="wx-section-error">⚠ Some TAFs failed to load · tap ↻ to retry</div>');
        }
        if (this._metarPartialFail) {
            sec.insertAdjacentHTML('beforeend',
                '<div class="wx-section-error">⚠ Some METARs failed to load — missing stations may just be unreported · tap ↻ to retry</div>');
        }

        for (const icao of sorted) {
            const m = this._metarData[icao];
            if (!m) continue;
            sec.appendChild(this._buildStationCard(icao, m, routeIndexMap.has(icao)));
        }
    }
    _renderAirmetSection() {
        const sec = this._section('wx-airmet-section');
        if (!sec) return;

        if (this._airmets === null) {
            sec.innerHTML = this._buildRhsHeader('G-AIRMETs', null, 'Fetching…').outerHTML;
            return;
        }

        if (this._airmetFetchError) {
            sec.innerHTML = '';
            sec.appendChild(this._buildRhsHeader('G-AIRMETs', 'warn', 'UNAVAIL'));
            const errBody = document.createElement('div');
            errBody.className = 'wx-rhs-body open';
            errBody.innerHTML = `<div class="wx-section-error">⚠ ${this._escHtml(this._airmetFetchError)} · tap ↻ to retry</div>`;
            sec.appendChild(errBody);
            return;
        }

        const filtered = this._filterAdvisoriesForRoute(this._airmets);
        const hdr = this._buildRhsHeader('G-AIRMETs', filtered.length > 0 ? 'warn' : 'ok',
            filtered.length > 0 ? `${filtered.length} ON ROUTE` : 'NONE ON ROUTE');

        sec.innerHTML = '';
        sec.appendChild(hdr);

        const body = document.createElement('div');
        body.className = 'wx-rhs-body open';

        if (!filtered.length) {
            body.innerHTML = '<div class="wx-section-empty">No active G-AIRMETs in route corridor.</div>';
        } else {
            const TYPE_ORDER = { ZULU: 0, TANGO: 1, SIERRA: 2 };
            const sorted = filtered.slice().sort((a, b) => {
                const pa = TYPE_ORDER[a.product] ?? 9;
                const pb = TYPE_ORDER[b.product] ?? 9;
                if (pa !== pb) return pa - pb;
                return (parseAltFt(a.base) ?? 0) - (parseAltFt(b.base) ?? 0);
            });
            for (const adv of sorted) {
                body.appendChild(this._buildGairmetCard(adv));
            }
        }

        sec.appendChild(body);
    }

    _buildGairmetCard(adv) {
        const product  = adv.product  || 'AIRMET';
        const typeClass = product.toLowerCase();
        const isFrzlvl = (adv.hazard || '').toUpperCase() === 'FRZLVL';
        // For FRZLVL the band already conveys it ("FZL X") — drop redundant text.
        const hazard   = isFrzlvl ? 'Freezing level' : (adv.due_to || adv.hazard || 'Advisory');
        const altBand  = formatAdvisoryAltBand(adv);
        const statesStr = adv.states?.length ? adv.states.join(' · ') : '';
        const fzlBase  = formatAlt(adv.fzlbase);
        const fzlTop   = formatAlt(adv.fzltop);
        const fzlBaseFt = parseAltFt(adv.fzlbase);
        const fzlStr   = (!isFrzlvl && fzlBase && fzlTop && fzlBaseFt != null && fzlBaseFt < 18000)
                       ? `FRZLVL ${fzlBase}–${fzlTop}`
                       : '';
        const sevClass = { LGT: 'sev-lgt', MDT: 'sev-mdt', SEV: 'sev-sev' }[adv.severity] || '';
        const sevStr   = adv.severity ? `<span class="wx-adv-sev ${sevClass}">${adv.severity}</span>` : '';
        const metaParts = [sevStr, fzlStr].filter(Boolean);
        const validUntil = adv.expires_at
            ? new Date(adv.expires_at).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) + ' L'
            : '—';

        const card = document.createElement('div');
        card.className = 'wx-adv-card';
        card.innerHTML = `
            <div class="wx-adv-hdr">
                <span class="wx-adv-type ${typeClass}">${product}</span>
                <div class="wx-adv-info">
                    <div class="wx-adv-hazard">${this._escHtml(hazard)}</div>
                    <div class="wx-adv-alt">${this._escHtml(altBand)}</div>
                    ${statesStr ? `<div class="wx-adv-states">${this._escHtml(statesStr)}</div>` : ''}
                </div>
            </div>
            <div class="wx-adv-foot">
                <span class="wx-adv-meta-left">${metaParts.join(' · ')}</span>
                <span class="wx-adv-valid-time">Until ${this._escHtml(validUntil)}</span>
            </div>`;
        return card;
    }
    _renderAfdSection() {
        const sec = this._section('wx-afd-section');
        if (!sec) return;

        if (this._afds === null) {
            sec.innerHTML = this._buildRhsHeader('Fcst Discussions', null, 'Fetching…').outerHTML;
            return;
        }

        const count = this._afds.length;
        const hdr = this._buildRhsHeader('Fcst Discussions', 'info',
            count > 0 ? `${count} OFFICE${count > 1 ? 'S' : ''}` : 'NONE');

        sec.innerHTML = '';
        sec.appendChild(hdr);

        const body = document.createElement('div');
        body.className = 'wx-rhs-body open';

        if (!this._afds.length) {
            body.innerHTML = '<div class="wx-section-empty">No AFDs fetched — requires internet.</div>';
        } else {
            for (const afd of this._afds) {
                const issued = afd.issued
                    ? new Date(afd.issued).toLocaleString([], {weekday:'short',hour:'2-digit',minute:'2-digit'}) + ' L'
                    : '—';
                body.appendChild(this._buildAdvCard(
                    afd.office, 'afd',
                    afd.name || afd.office,
                    `Issued ${issued}`,
                    this._extractAviationSection(afd.text),
                    '',
                    true
                ));
            }
        }

        sec.appendChild(body);
    }
    _renderNotamSection() {
        const sec = this._section('wx-notam-section');
        if (!sec) return;

        const loading = this._notams === null || this._enrouteNotams === null;
        const all = loading ? [] : this._sortedNotams();
        const critical = all.filter(n => this._notamTier(n) === 0);
        // The error alone only when there is nothing else to show (saved
        // en-route NOTAMs and the warning lines were hidden -- review 2026-10-19).
        // Not while a retry is downloading: that is "Fetching…", not the last
        // attempt's error (2026-10-19).
        const fetchErr = !loading && this._notamFetchError && !this._notamBusy && !this._notams?.length && !this._enrouteNotams?.length
            && !this._notamStale && !this._enrouteNotamStale;
        const anyErr = fetchErr || (!loading && (this._notamFetchError || this._enrouteNotamFetchError));
        // One list still downloading with nothing of its own on screen: not
        // "NONE" (a green badge while en-route NOTAMs download -- review).
        const downloading = !loading && ((this._notamBusy && !this._notamStale && !this._notams?.length)
            || (this._enrouteBusy && !this._enrouteNotamStale && !this._enrouteNotams?.length));
        this._notamsDownloading = downloading;
        const notCurrent = !loading && (anyErr || downloading || this._notamStale || this._notamMissing || this._enrouteNotamStale || this._enrouteNotamMissing);

        const neutral = loading || (downloading && !all.length && !fetchErr);
        const badgeClass = neutral ? null
            : (fetchErr || notCurrent ? 'warn' : critical.length ? 'warn' : all.length ? 'info' : 'ok');
        const badgeText = neutral ? 'Fetching…'
            : (anyErr && !all.length) ? 'UNAVAIL'
            : critical.length ? `${critical.length} CRITICAL`
            : all.length ? `${all.length} ACTIVE`
            : 'NONE';

        const hdr = this._buildRhsHeader('NOTAMs', badgeClass, badgeText);
        sec.innerHTML = '';
        sec.appendChild(hdr);

        const body = document.createElement('div');
        body.className = 'wx-rhs-body open';

        if (fetchErr) {
            body.insertAdjacentHTML('beforeend',
                `<div class="wx-section-error">⚠ ${this._escHtml(this._notamFetchError)} · tap ↻ to retry</div>`);
            sec.appendChild(body);
            return;
        }
        // What is not from this refresh, by station (2026-10-19): the last
        // downloaded NOTAMs with their time, or none at all.
        if (!loading) {
            const warn = (t) => body.insertAdjacentHTML('beforeend', `<div class="wx-section-error">⚠ ${this._escHtml(t)} · tap ↻ to retry</div>`);
            const z = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, '0'); return `${p(d.getUTCDate())} ${p(d.getUTCHours())}${p(d.getUTCMinutes())}Z`; };
            const list = (st) => st.map(x => `${x.station} ${z(x.at)}`).join(', ');
            const how = (busy, err) => busy ? 'Refreshing' : err ? 'Refresh failed' : 'Not refreshed';
            if (this._notamBusy && !this._notamStale && !this._notams?.length) body.insertAdjacentHTML('beforeend', '<div class="wx-section-error">Downloading airport NOTAMs…</div>');
            if (this._enrouteBusy && !this._enrouteNotamStale && !this._enrouteNotams?.length) body.insertAdjacentHTML('beforeend', '<div class="wx-section-error">Downloading en-route NOTAMs…</div>');
            if (this._notamFetchError && !this._notamBusy && !this._notamStale && !this._notams?.length) warn(`Airport NOTAMs: ${this._notamFetchError}`);
            if (this._notamStale) warn(`${how(this._notamBusy, this._notamFetchError)} — showing NOTAMs downloaded earlier: ${list(this._notamStale)}`);
            // Not "No NOTAMs for …": read as "none in force" (review 2026-10-19).
            if (this._notamMissing) warn(`${this._notamMissing.join(', ')}: NOTAMs NOT AVAILABLE — never downloaded`);
            if (this._enrouteNotamStale) warn(`En-route: ${how(this._enrouteBusy, this._enrouteNotamFetchError).toLowerCase()} — showing NOTAMs downloaded earlier: ${list(this._enrouteNotamStale)}`);
            if (this._enrouteNotamMissing) warn(`En-route NOTAMs NOT AVAILABLE for ${this._enrouteNotamMissing.join(', ')} — never downloaded; TFRs and restrictions may be missing`);
            // An en-route error with nothing saved to show (e.g. the route lookup
            // failed): say so -- the section read "No active NOTAMs." (review).
            if (this._enrouteNotamFetchError && !this._enrouteBusy && !this._enrouteNotamStale && !this._enrouteNotamMissing) {
                warn(`En-route NOTAMs not checked: ${this._enrouteNotamFetchError} — TFRs and restrictions may be missing`);
            }
        }

        // Search bar
        const searchRow = document.createElement('div');
        searchRow.className = 'wx-notam-search-row';
        const searchInput = document.createElement('input');
        searchInput.className = 'wx-notam-search';
        searchInput.type = 'text';
        searchInput.placeholder = 'Search NOTAMs…';
        searchInput.value = this._notamSearch;
        searchRow.appendChild(searchInput);

        if (this._notamSearch) {
            const clearBtn = document.createElement('button');
            clearBtn.className = 'wx-notam-search-clear';
            clearBtn.textContent = '✕';
            wireTap(clearBtn, () => {
                this._notamSearch = '';
                this._renderNotamSection();
            });
            searchRow.appendChild(clearBtn);
        }

        searchInput.addEventListener('input', () => {
            this._notamSearch = searchInput.value;
            const list = body.querySelector('#wx-notam-list');
            if (list) this._renderNotamList(list);
        });
        body.appendChild(searchRow);

        // Sorted/filtered NOTAM list
        const listContainer = document.createElement('div');
        listContainer.id = 'wx-notam-list';
        body.appendChild(listContainer);
        sec.appendChild(body);

        this._renderNotamList(listContainer);
    }

    // ── Panel construction ────────────────────────────────────────────────────

    _buildPanel() {
        this._el = document.createElement('div');
        this._el.className = 'wx-briefing-page';
        this._el.innerHTML = `
            <div class="wx-briefing-header">
                <span class="wx-briefing-title">⛅ WX BRIEFING</span>
                <div class="wx-age-group" id="wx-age-group"></div>
                <div class="wx-mode-toggle">
                    <button class="wx-mode-btn active" data-mode="day">7-DAY</button>
                    <button class="wx-mode-btn" data-mode="hour">24H</button>
                </div>
                <button class="wx-refresh-btn" title="Refresh all weather">↻</button>
                <button class="wx-close-btn" aria-label="Close">✕</button>
            </div>
            <div class="wx-briefing-body">
                <div class="wx-left">
                    <div class="wx-summary-bar" id="wx-summary-bar">
                        <span class="wx-summary-route">—</span>
                    </div>
                    <div id="wx-mos-section"></div>
                    <div id="wx-metar-section"></div>
                </div>
                <div class="wx-right">
                    <div id="wx-planning-section"></div>
                    <div id="wx-airmet-section"></div>
                    <div id="wx-afd-section"></div>
                    <div id="wx-notam-section"></div>
                </div>
            </div>
        `;

        this._el.querySelector('.wx-close-btn').addEventListener('click', () => this.hide());
        this._el.querySelector('.wx-refresh-btn').addEventListener('click', () => this._refreshAll());

        this._el.querySelectorAll('.wx-mode-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                this._mode = btn.dataset.mode;
                this._el.querySelectorAll('.wx-mode-btn').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                this._renderMos();
            });
        });

        (document.getElementById('mainContent') || document.body).appendChild(this._el);
    }

    // ── Data fetching ─────────────────────────────────────────────────────────

    async _fetchMos() {
        const baseStations = this._getStationList();
        let stations = baseStations;
        try {
            const corridorApts = await this._getCorridorAirports(20);
            if (corridorApts.length) {
                const baseSet = new Set(baseStations);
                const extra = corridorApts.map(a => a.icao).filter(id => !baseSet.has(id));
                stations = [...baseStations, ...extra];
            }
        } catch (_) {}
        if (!stations.length) {
            return;
        }

        this._loading = true;
        this._mosFetchError = null;
        this._renderMos();

        // The /mos endpoint caps each request at 8 stations (each station needs 3
        // chained NWS gridpoint calls; more per request risked Vercel-timeout 503s).
        // Route/corridor lists routinely exceed 8, so split into parallel batches
        // instead of losing every station past the cap.
        const MOS_BATCH_SIZE = 8;
        const batches = [];
        for (let i = 0; i < stations.length; i += MOS_BATCH_SIZE) batches.push(stations.slice(i, i + MOS_BATCH_SIZE));

        try {
            const base = Settings.workerBase || 'https://www.flywhere.app/api';
            const results = await Promise.allSettled(batches.map(batch =>
                fetch(`${base}/mos?ids=${batch.join(',')}`, { signal: AbortSignal.timeout(45000) })
                    .then(resp => {
                        if (!resp.ok) throw new Error(`Server error ${resp.status}`);
                        return resp.json();
                    })
            ));

            const merged = { fetched_at: new Date().toISOString(), stations: {} };
            let anyOk = false;
            const failedStationIds = [];
            for (let i = 0; i < results.length; i++) {
                const r = results[i];
                if (r.status !== 'fulfilled') { failedStationIds.push(...batches[i]); continue; }
                anyOk = true;
                Object.assign(merged.stations, this._normalizeMos(r.value).stations);
            }
            // Every batch failed (e.g. proxy/NWS unreachable) — surface it rather than
            // silently caching an empty result.
            if (!anyOk) throw results[0].reason;
            // Some batches ok, some failed: mark the missing stations explicitly so
            // _buildDayGrid can tell "fetch failed" apart from "no forecast issued"
            // (stationData.error) instead of rendering both identically as "—".
            for (const id of failedStationIds) {
                if (!merged.stations[id]) merged.stations[id] = { error: true };
            }
            if (failedStationIds.length) this._mosFetchError = 'Some MOS stations failed to load';
            this._mosData = merged;

            // Cache in flight plan for offline use
            if (this._flightPlan) {
                if (!this._flightPlan.weather_cache) this._flightPlan.weather_cache = {};
                this._flightPlan.weather_cache.mos = this._mosData;
                // Persist to Pi if sync available
                if (window.flightSync?.savePlan) {
                    window.flightSync.savePlan(this._flightPlan).catch(() => {});
                }
            }
        } catch (err) {
            console.error('MOS fetch failed:', err);
            this._mosFetchError = err.message || 'MOS fetch failed';
        } finally {
            this._loading = false;
            this._renderSummaryBar();
            this._renderAgeGroup();
            this._renderMos();
            this._renderMetarSection(); // refresh METAR cards so MOS pills appear
            this._renderPlanningSection();
        }
    }

    // ── 7-Day grid ────────────────────────────────────────────────────────────

    _buildDayGrid(stations) {
        const wrapper = document.createElement('div');
        wrapper.className = 'wx-grid-wrapper';

        // Collect 7 days of UTC dates starting from today
        const days = [];
        const now = new Date();
        for (let d = 0; d < 7; d++) {
            const dt = new Date(now);
            dt.setUTCDate(now.getUTCDate() + d);
            dt.setUTCHours(0, 0, 0, 0);
            days.push(dt);
        }

        // Header row
        const grid = document.createElement('div');
        grid.className = 'wx-grid';
        grid.style.gridTemplateColumns = `80px repeat(${days.length}, 1fr)`;

        // Corner cell
        grid.appendChild(this._cell('', 'wx-grid-corner'));

        // Day headers
        for (const day of days) {
            const isToday = this._isSameDay(day, now);
            const h = this._cell(this._dayLabel(day, true), 'wx-grid-header' + (isToday ? ' wx-today' : ''));
            grid.appendChild(h);
        }

        // Airport rows
        for (const icao of stations) {
            const stationData = this._mosData?.stations?.[icao];
            const isExpanded = this._expandedIcao === icao;

            // Airport label cell
            const labelCell = document.createElement('div');
            labelCell.className = 'wx-grid-label' + (isExpanded ? ' wx-label-active' : '');
            labelCell.textContent = icao;
            labelCell.addEventListener('click', () => {
                this._expandedIcao = isExpanded ? null : icao;
                this._renderMos();
            });
            grid.appendChild(labelCell);

            // Day cells
            for (const day of days) {
                const worstP = this._worstPeriodForDay(stationData, day);
                const cat = worstP?.flight_cat || null;
                const isToday = this._isSameDay(day, now);
                const cell = document.createElement('div');
                cell.className = `wx-grid-cell wx-cat-${(cat || 'unknown').toLowerCase()}${isToday ? ' wx-today-col' : ''}`;
                if (!stationData || stationData.error) {
                    cell.classList.add('wx-cat-unknown');
                    cell.textContent = '—';
                    if (stationData?.error) cell.title = 'MOS fetch failed for this airport — tap ↻ to retry';
                } else if (!cat) {
                    cell.textContent = '—';
                    cell.classList.add('wx-cat-unknown');
                } else {
                    const cig = worstP.cig_label ?? (worstP.cld === 'BK' ? 'BKN' : worstP.cld === 'OV' ? 'OVC' : null);
                    cell.innerHTML = `
                        <span class="wx-cell-cat">${cat === 'MVFR' ? 'MVF' : cat}</span>
                        ${cig ? `<span class="wx-cell-detail">${cig}</span>` : ''}
                    `;
                    // Check reliability (MEX days 4+)
                    const reliable = this._isDayReliable(stationData, day);
                    if (!reliable) cell.classList.add('wx-cell-mex');
                }
                // Click to jump to hour view for this day
                cell.addEventListener('click', () => {
                    this._expandedIcao = icao;
                    this._renderMos();
                });
                grid.appendChild(cell);
            }
        }

        // T-storm row
        const tsRow = this._buildTstormRow(stations, days);
        if (tsRow) {
            for (const el of tsRow) grid.appendChild(el);
        }

        wrapper.appendChild(grid);
        return wrapper;
    }

    // ── 24H grid ──────────────────────────────────────────────────────────────

    _buildHourGrid(stations) {
        const wrapper = document.createElement('div');
        wrapper.className = 'wx-grid-wrapper';

        // Get the next 24h worth of periods from MAV data
        const now = new Date();
        const cutoff = new Date(now.getTime() + 27 * 3600000); // 27h window

        // Collect all unique valid times across stations
        const timesSet = new Set();
        for (const icao of stations) {
            const sd = this._mosData?.stations?.[icao];
            if (!sd?.periods) continue;
            for (const p of sd.periods) {
                if (!p.valid_time) continue;
                const vt = new Date(p.valid_time);
                if (vt >= now && vt <= cutoff) timesSet.add(p.valid_time);
            }
        }
        const times = [...timesSet].sort();

        if (!times.length) {
            const el = document.createElement('div');
            el.className = 'wx-empty';
            el.textContent = 'No 24h MOS periods available. Fetch fresh data.';
            wrapper.appendChild(el);
            return wrapper;
        }

        const grid = document.createElement('div');
        grid.className = 'wx-grid wx-grid-hour';
        grid.style.gridTemplateColumns = `80px repeat(${times.length}, 80px)`;

        // Corner
        grid.appendChild(this._cell('', 'wx-grid-corner'));

        // Time headers
        for (const vt of times) {
            const dt = new Date(vt);
            const h = dt.getUTCHours();
            const label = `${String(h).padStart(2, '0')}Z`;
            grid.appendChild(this._cell(label, 'wx-grid-header'));
        }

        // Airport rows
        for (const icao of stations) {
            const sd = this._mosData?.stations?.[icao];
            const isExpanded = this._expandedIcao === icao;

            const labelCell = document.createElement('div');
            labelCell.className = 'wx-grid-label' + (isExpanded ? ' wx-label-active' : '');
            labelCell.textContent = icao;
            labelCell.addEventListener('click', () => {
                this._expandedIcao = isExpanded ? null : icao;
                this._renderMos();
            });
            grid.appendChild(labelCell);

            // Build period lookup for this station
            const periodMap = {};
            if (sd?.periods) {
                for (const p of sd.periods) {
                    if (p.valid_time) periodMap[p.valid_time] = p;
                }
            }

            for (const vt of times) {
                const p = periodMap[vt];
                const cell = document.createElement('div');
                const cat = p?.flight_cat;
                cell.className = `wx-grid-cell wx-cat-${(cat || 'unknown').toLowerCase()}`;

                if (!p || !cat) {
                    cell.textContent = '—';
                    cell.classList.add('wx-cat-unknown');
                } else {
                    const wind = (p.wdr != null && p.wsp != null)
                        ? `${String(Math.round(p.wdr / 10) * 10).padStart(3, '0')}/${p.wsp}`
                        : '';
                    const cig = p.cig_label ?? (p.cld === 'BK' ? 'BKN' : p.cld === 'OV' ? 'OVC' : null);
                    const vis = p.vis_label ?? null;
                    const tp = p.tp6 ?? p.tp12 ?? null;
                    const obv = (p.obv && p.obv !== 'N') ? p.obv : null;
                    const pop = p.pop != null && p.pop >= 20 ? p.pop : null;
                    cell.innerHTML = `
                        <span class="wx-cell-cat">${cat === 'MVFR' ? 'MVF' : cat}</span>
                        ${cig ? `<span class="wx-cell-detail">${cig}</span>` : ''}
                        ${vis ? `<span class="wx-cell-detail">${vis}</span>` : ''}
                        ${wind ? `<span class="wx-cell-detail">${wind}</span>` : ''}
                        ${obv ? `<span class="wx-cell-detail wx-cell-obv">${obv}</span>` : ''}
                        ${pop != null ? `<span class="wx-cell-detail wx-cell-pop">${pop}%</span>` : ''}
                        ${tp != null ? `<span class="wx-cell-tstorm">⛈${tp}%</span>` : ''}
                    `;
                }
                grid.appendChild(cell);
            }
        }

        wrapper.appendChild(grid);
        return wrapper;
    }

    // ── T-storm row (day grid) ────────────────────────────────────────────────

    _buildTstormRow(stations, days) {
        // Only show if any station has TP > 10%
        let hasAny = false;
        const maxByDay = days.map(day => {
            let max = 0;
            for (const icao of stations) {
                const sd = this._mosData?.stations?.[icao];
                if (!sd?.periods) continue;
                for (const p of sd.periods) {
                    if (!p.valid_time || !this._isSameDay(new Date(p.valid_time), day)) continue;
                    const tp = p.tp6 ?? p.tp12 ?? 0;
                    if (tp > max) max = tp;
                }
            }
            if (max >= 10) hasAny = true;
            return max;
        });

        if (!hasAny) return null;

        const cells = [];
        cells.push(this._cell('T-stm', 'wx-grid-label wx-tstorm-label'));

        for (let i = 0; i < days.length; i++) {
            const pct = maxByDay[i];
            const cell = document.createElement('div');
            cell.className = 'wx-grid-cell wx-tstorm-cell';
            if (pct >= 40) {
                cell.classList.add('wx-tstorm-high');
                cell.textContent = `⛈${pct}%`;
            } else if (pct >= 20) {
                cell.classList.add('wx-tstorm-med');
                cell.textContent = `⛈${pct}%`;
            } else if (pct >= 10) {
                cell.classList.add('wx-tstorm-low');
                cell.textContent = `${pct}%`;
            } else {
                cell.textContent = '';
            }
            cells.push(cell);
        }

        return cells;
    }

    // ── Airport detail table ──────────────────────────────────────────────────

    _buildAirportDetail(icao) {
        const sd = this._mosData?.stations?.[icao];
        if (!sd?.periods?.length) return null;

        const section = document.createElement('div');
        section.className = 'wx-detail-section';

        const title = document.createElement('div');
        title.className = 'wx-detail-title';
        title.innerHTML = `<strong>${icao}</strong> — MOS Detail
            <button class="wx-detail-close">✕</button>`;
        title.querySelector('.wx-detail-close').addEventListener('click', () => {
            this._expandedIcao = null;
            this._renderMos();
        });
        section.appendChild(title);

        const table = document.createElement('table');
        table.className = 'wx-detail-table';

        const headers = ['Time', 'Local', 'Cat', 'Ceil', 'Vis', 'Wind', 'Type', 'Precip%', 'T-stm%', 'Mix Ht', 'Tmp', 'Dew'];
        const thead = document.createElement('thead');
        thead.innerHTML = '<tr>' + headers.map(h => `<th>${h}</th>`).join('') + '</tr>';
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        const now = new Date();
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        let lastLocalDate = null;

        for (const p of sd.periods) {
            if (!p.valid_time) continue;
            const vt = new Date(p.valid_time);
            const isPast = vt < now;
            if (isPast) continue; // skip past periods

            // Day separator when local date changes
            const localDate = `${vt.getFullYear()}/${vt.getMonth()}/${vt.getDate()}`;
            if (lastLocalDate !== null && localDate !== lastLocalDate) {
                const sep = document.createElement('tr');
                sep.className = 'wx-day-separator';
                const dayName = dayNames[vt.getDay()];
                const mm = String(vt.getMonth() + 1).padStart(2, '0');
                const dd = String(vt.getDate()).padStart(2, '0');
                sep.innerHTML = `<td colspan="${headers.length}">${dayName} ${mm}/${dd}</td>`;
                tbody.appendChild(sep);
            }
            lastLocalDate = localDate;

            const row = document.createElement('tr');
            if (!p.reliable) row.classList.add('wx-row-mex');

            const timeLabel = `${String(vt.getUTCMonth() + 1).padStart(2, '0')}/${String(vt.getUTCDate()).padStart(2, '0')} ${String(vt.getUTCHours()).padStart(2, '0')}Z`;
            const localHH = String(vt.getHours()).padStart(2, '0');
            const localMM = String(vt.getMinutes()).padStart(2, '0');
            const localLabel = `${localHH}:${localMM}L`;
            const wdStr = p.wdr != null ? String(Math.round(p.wdr / 10) * 10).padStart(3, '0') : null;
            const wind = (wdStr != null && p.wsp != null)
                ? (p.wgst && p.wgst > p.wsp ? `${wdStr}/${p.wsp}G${p.wgst}kt` : `${wdStr}/${p.wsp}kt`)
                : '—';
            const tp = p.tp6 ?? p.tp12 ?? null;
            const pop = p.pop ?? null;
            const mixHt = p.mix_ht != null ? `${p.mix_ht.toLocaleString()}ft` : '—';
            const esc = (v) => this._escHtml(String(v ?? ''));   // MOS labels arrive over the network

            row.innerHTML = `
                <td class="wx-dt">${timeLabel}</td>
                <td class="wx-dt wx-dt-local">${localLabel}</td>
                <td class="wx-cat-badge wx-cat-${WxBriefing._catClass(p.flight_cat)}">${esc(p.flight_cat || '—')}</td>
                <td>${esc(p.cig_label ?? (p.cld === 'BK' ? 'BKN' : p.cld === 'OV' ? 'OVC' : '—'))}</td>
                <td>${esc(p.vis_label || '—')}</td>
                <td>${esc(wind)}</td>
                <td>${esc(p.obv && p.obv !== 'N' ? p.obv : (p.typ || '—'))}</td>
                <td class="${pop >= 50 ? 'wx-val-caution' : ''}">${pop !== null ? esc(pop) + '%' : '—'}</td>
                <td class="${tp >= 40 ? 'wx-val-danger' : tp >= 20 ? 'wx-val-caution' : ''}">${tp !== null ? esc(tp) + '%' : '—'}</td>
                <td class="wx-dt">${esc(mixHt)}</td>
                <td>${p.tmp != null ? esc(p.tmp) + '°' : '—'}</td>
                <td>${p.dpt != null ? esc(p.dpt) + '°' : '—'}</td>
            `;
            tbody.appendChild(row);
        }

        table.appendChild(tbody);
        section.appendChild(table);

        const today = new Date(); today.setUTCHours(0, 0, 0, 0);
        const noteText = this._buildMosSummaryNote(icao, today);
        if (noteText) {
            const noteEl = document.createElement('div');
            noteEl.className = 'wx-hourly-note';
            noteEl.textContent = noteText;
            section.appendChild(noteEl);
        }

        return section;
    }

    _buildMosSummaryNote(icao, day) {
        const sd = this._mosData?.stations?.[icao];
        if (!sd?.periods) return '';

        const dayStart = new Date(day); dayStart.setUTCHours(0, 0, 0, 0);
        const dayEnd   = new Date(day); dayEnd.setUTCHours(24, 0, 0, 0);
        const order = ['LIFR', 'IFR', 'MVFR', 'VFR'];

        const periods = sd.periods
            .filter(p => p.valid_time && p.flight_cat)
            .map(p => ({ vt: new Date(p.valid_time), cat: p.flight_cat }))
            .filter(p => p.vt >= dayStart && p.vt < dayEnd)
            .sort((a, b) => a.vt - b.vt);

        if (!periods.length) return '';
        if (periods.every(p => p.cat === 'VFR')) return 'VFR all day ✓';

        const fmtH = d => d.toLocaleTimeString([], { hour: 'numeric', hour12: true });

        const blocks = [];
        let i = 0;
        while (i < periods.length) {
            if (periods[i].cat === 'VFR') { i++; continue; }
            let j = i;
            let worst = periods[i].cat;
            while (j < periods.length && periods[j].cat !== 'VFR') {
                if (order.indexOf(periods[j].cat) < order.indexOf(worst)) worst = periods[j].cat;
                j++;
            }
            const clearsAfter = j < periods.length;
            blocks.push({ start: periods[i].vt, end: periods[j - 1].vt, cat: worst, clearsAfter });
            i = j;
        }

        if (!blocks.length) return 'VFR all day ✓';

        return blocks.map(b =>
            `${b.cat} ${fmtH(b.start)}–${fmtH(b.end)}${b.clearsAfter ? ', then VFR' : ''}`
        ).join(' · ');
    }

    _findFirstVfrTime(icao, day) {
        const sd = this._mosData?.stations?.[icao];
        if (!sd?.periods) return null;

        const dayStart = new Date(day); dayStart.setUTCHours(0, 0, 0, 0);
        const dayEnd   = new Date(day); dayEnd.setUTCHours(24, 0, 0, 0);

        const periods = sd.periods
            .filter(p => p.valid_time && p.flight_cat)
            .map(p => ({ vt: new Date(p.valid_time), cat: p.flight_cat }))
            .filter(p => p.vt >= dayStart && p.vt < dayEnd)
            .sort((a, b) => a.vt - b.vt);

        if (!periods.length) return null;
        if (periods[0].cat === 'VFR') return periods[0].vt;

        for (let i = 1; i < periods.length; i++) {
            if (periods[i].cat === 'VFR' && periods[i - 1].cat !== 'VFR') return periods[i].vt;
        }
        return null;
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    _normalizeMos(data) {
        if (!data) return data;
        if (data.stations && typeof data.stations === 'object') return data;
        const { fetched_at, ...rest } = data;
        return { fetched_at, stations: rest };
    }

    _getStationList() {
        const plan = this._flightPlan;
        if (!plan) return [];
        const dep  = plan.flight_plan?.departure  || plan.departure;
        const dest = plan.flight_plan?.destination || plan.destination;
        // Extract ICAO codes from waypoints (same structure used by approach charts)
        const wps = plan.waypoints || [];
        // An id with a digit is an airport (KC91, KT73) or a fix (RW28, CF123): airports
        // only. Until v13.84 every one was dropped, so their NOTAMs were never asked
        // for and nothing said so.
        const icaos = wps.filter(wp => wp.icao && (/^[A-Z]{3,4}$/.test(wp.icao)
            || (/^[A-Z0-9]{3,4}$/.test(wp.icao) && (wp.type === 'APT' || wp.icao === dep || wp.icao === dest)))).map(wp => wp.icao);
        if (icaos.length) {
            // Guard: if waypoints were stored destination-first (e.g. reversed route
            // saved in an older session), the sort would put destination at the top.
            // Detect by checking whether the known departure appears last.
            if (dep && icaos[0] !== dep && icaos[icaos.length - 1] === dep) {
                icaos.reverse();
            }
            // Ensure destination appears last — flight plans often store only
            // intermediate waypoints, leaving the destination out of plan.waypoints.
            // The same for the departure: left out, its NOTAMs were never asked for.
            if (dep && !icaos.includes(dep)) icaos.unshift(dep);
            if (dest && dest !== dep && !icaos.includes(dest)) icaos.push(dest);
            return icaos;
        }
        // Fallback: departure/destination strings
        const list = [];
        if (dep) list.push(dep);
        if (dest && dest !== dep) list.push(dest);
        return list;
    }

    _getFlightWindow() {
        const plan = this._flightPlan;
        if (!plan) return null;
        const proposed = plan.filed_plan?.proposed_departure;
        const etdMs = proposed ? Math.max(new Date(proposed).getTime(), Date.now()) : Date.now();
        const legs = plan.flight_plan?.legs || [];
        const eteTotalMin = legs.reduce((s, l) => s + (l.ete_min || 0), 0);
        const etaMs = etdMs + (eteTotalMin > 0 ? eteTotalMin : 240) * 60000;
        return { etd: etdMs, eta: etaMs };
    }

    _filterByFlightWindow(notams) {
        const win = this._getFlightWindow();
        if (!win) return notams;
        return notams.filter(n => {
            const from = n.validFrom ? new Date(n.validFrom).getTime() : 0;
            const to   = n.validTo   ? (new Date(n.validTo).getTime() || Infinity) : Infinity;
            return from <= win.eta && to >= win.etd;
        });
    }

    _notamTier(n) {
        if (['TFR','RESTR','RWY','FISB','GPS','APCH','MEA'].includes(n.type)) return 0;
        if (n.type === 'OBST_LGT') return 3;
        if (n.isEnroute) return 2;
        return 1;
    }

    _sortedNotams() {
        const apt = Array.isArray(this._notams)
            ? this._filterByFlightWindow(this._notams) : [];
        const enr = Array.isArray(this._enrouteNotams)
            ? this._filterByFlightWindow(this._enrouteNotams) : [];

        const stations = this._getStationList();
        const stationIdx = new Map(stations.map((id, i) => [id, i]));
        const T0 = ['TFR','RESTR','RWY','FISB','GPS','APCH','MEA'];

        return [...apt, ...enr].sort((a, b) => {
            const ta = this._notamTier(a), tb = this._notamTier(b);
            if (ta !== tb) return ta - tb;
            if (ta === 0) {
                const ai = T0.indexOf(a.type), bi = T0.indexOf(b.type);
                if (ai !== bi) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
            }
            if (ta === 1) {
                const ai = stationIdx.get(a.airport) ?? 999;
                const bi = stationIdx.get(b.airport) ?? 999;
                if (ai !== bi) return ai - bi;
            }
            return 0;
        });
    }

    /**
     * Worst flight category for a station on a given UTC day,
     * considering only prime flying hours (15Z–03Z, ~11AM–11PM Eastern).
     */
    /** Full MOS period (not just category) that produced the worst flight category for a day. */
    _worstPeriodForDay(stationData, day) {
        if (!stationData?.periods) return null;
        const order = ['LIFR', 'IFR', 'MVFR', 'VFR'];
        let worst = null;

        const dayStart = new Date(day);
        dayStart.setUTCHours(15, 0, 0, 0); // 15Z = ~11AM Eastern
        const dayEnd   = new Date(day);
        dayEnd.setUTCHours(27, 0, 0, 0);   // next day 03Z = ~11PM Eastern

        for (const p of stationData.periods) {
            if (!p.valid_time || !p.flight_cat) continue;
            const vt = new Date(p.valid_time);
            if (vt < dayStart || vt >= dayEnd) continue;
            if (!worst || order.indexOf(p.flight_cat) < order.indexOf(worst.flight_cat)) {
                worst = p;
            }
        }
        return worst;
    }

    _worstCatForDay(stationData, day) {
        return this._worstPeriodForDay(stationData, day)?.flight_cat || null;
    }

    _isDayReliable(stationData, day) {
        if (!stationData?.periods) return true;
        const dayStart = new Date(day);
        dayStart.setUTCHours(15, 0, 0, 0);
        for (const p of stationData.periods) {
            if (!p.valid_time) continue;
            if (new Date(p.valid_time) >= dayStart && !p.reliable) return false;
        }
        return true;
    }

    /** Max thunderstorm probability on a given day across all stations */
    _maxTstormForDay(stations, day) {
        let max = 0;
        const dayStart = new Date(day); dayStart.setUTCHours(15, 0, 0, 0);
        const dayEnd   = new Date(day); dayEnd.setUTCHours(27, 0, 0, 0);
        for (const icao of stations) {
            const sd = this._mosData?.stations?.[icao];
            if (!sd?.periods) continue;
            for (const p of sd.periods) {
                if (!p.valid_time) continue;
                const vt = new Date(p.valid_time);
                if (vt < dayStart || vt >= dayEnd) continue;
                const tp = p.tp6 ?? p.tp12 ?? 0;
                if (tp > max) max = tp;
            }
        }
        return max;
    }

    _findBestDay(stations) {
        const now = new Date();
        const order = ['LIFR', 'IFR', 'MVFR', 'VFR'];
        let bestDay = null;
        let bestCat = null;

        for (let d = 0; d < 7; d++) {
            const day = new Date(now);
            day.setUTCDate(now.getUTCDate() + d);
            day.setUTCHours(0, 0, 0, 0);

            let worstForRoute = 'VFR';
            for (const icao of stations) {
                const sd = this._mosData?.stations?.[icao];
                const cat = this._worstCatForDay(sd, day);
                if (!cat) continue;
                if (order.indexOf(cat) < order.indexOf(worstForRoute)) {
                    worstForRoute = cat;
                }
            }

            if (!bestCat || order.indexOf(worstForRoute) > order.indexOf(bestCat)) {
                bestCat = worstForRoute;
                bestDay = { date: day, worstCat: worstForRoute };
            }
            if (bestCat === 'VFR') break; // can't do better
        }
        return bestDay;
    }

    _isSameDay(a, b) {
        return a.getUTCFullYear() === b.getUTCFullYear() &&
               a.getUTCMonth()    === b.getUTCMonth()    &&
               a.getUTCDate()     === b.getUTCDate();
    }

    _dayLabel(date, short = false) {
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const day  = days[date.getUTCDay()];
        const num  = date.getUTCDate();
        return short ? `${day}\n${num}` : `${day} ${date.getUTCMonth() + 1}/${num}`;
    }

    _cell(text, className) {
        const el = document.createElement('div');
        el.className = className || '';
        el.textContent = text;
        return el;
    }

    // ── METAR / TAF fetch ─────────────────────────────────────────────────────

    async _getRouteCoords() {
        if (this._routeCoords) return this._routeCoords;
        const plan = this._flightPlan;
        const coords = [];

        // Use coords already on the flight plan waypoints first — plan normalization
        // resolves lat/lon for all waypoints, so this avoids any DB access entirely.
        if (this._flightPlan?.waypoints) {
            for (const wp of this._flightPlan.waypoints) {
                if (wp.lat && wp.lon) {
                    if (wp.icao && coords.find(c => c.icao === wp.icao)) continue;
                    coords.push({ icao: wp.icao || '', lat: wp.lat, lon: wp.lon });
                }
            }
        }

        // Fallback: look up coordinates from NASR DB (only needed for bare ICAO plans)
        if (!coords.length) {
            for (const icao of this._getStationList()) {
                try {
                    const apt = await this._db.getAirport(icao);
                    if (apt?.lat && apt?.lon) coords.push({ icao, lat: apt.lat, lon: apt.lon });
                } catch (_) {}
            }
        }

        // Ensure the destination is always in the route line so corridor filter
        // doesn't exclude it when it's absent from plan.waypoints.
        const dest = this._flightPlan?.flight_plan?.destination || this._flightPlan?.destination;
        if (dest && !coords.find(c => c.icao === dest)) {
            try {
                const apt = await this._db.getAirport(dest);
                if (apt?.lat && apt?.lon) coords.push({ icao: dest, lat: apt.lat, lon: apt.lon });
            } catch (_) {}
        }

        // An older route's lookup finishing late does not replace the new route's.
        if (this._flightPlan === plan) this._routeCoords = coords;
        return coords;
    }

    async _getCorridorAirports(radiusNm = 20) {
        const coords = await this._getRouteCoords();
        if (!coords.length) return [];
        const seen = new Set();
        const airports = [];
        for (const c of coords) {
            try {
                // Race against a 4s timeout to guard against IDB-blocked state
                const nearby = await Promise.race([
                    this._db.getAirportsNear(c.lat, c.lon, radiusNm),
                    new Promise(resolve => setTimeout(() => resolve([]), 4000)),
                ]);
                for (const apt of (nearby || [])) {
                    const icao = apt.icao;    // keyPath in NASR DB is 'icao'
                    if (!icao || seen.has(icao)) continue;
                    seen.add(icao);
                    airports.push({ icao, lat: apt.lat, lon: apt.lon });
                }
            } catch (_) {}
        }
        return airports;
    }

    async _getRouteBbox(bufferDeg = 0.15) {
        const coords = await this._getRouteCoords();
        if (!coords.length) return null;
        const lats = coords.map(c => c.lat);
        const lons = coords.map(c => c.lon);
        // AWC answers a bbox with 7+ decimals with HTTP 400 (the proxy makes it a 502
        // with no CORS header: "Failed to fetch", no METARs or TAFs). Round outward to
        // 4 decimals (~11 m) so the box only grows.
        const down = (v) => Math.floor(v * 1e4) / 1e4, up = (v) => Math.ceil(v * 1e4) / 1e4;
        return {
            s: down(Math.min(...lats) - bufferDeg),
            n: up(Math.max(...lats) + bufferDeg),
            w: down(Math.min(...lons) - bufferDeg),
            e: up(Math.max(...lons) + bufferDeg),
        };
    }

    async _fetchMetarTaf() {
        const stations = this._getStationList();
        if (!stations.length) return;

        this._metarData = null; this._tafData = null; this._tafFetchFailed = false;
        this._metarPartialFail = false; this._tafPartialFail = false;
        this._renderMetarSection();

        try {
            // Bbox covers all METAR stations in the route corridor without requiring
            // NASR DB or knowing which airports are METAR reporters.
            const bbox = await this._getRouteBbox(this._corridorMi / 69);

            let metarPromise, tafPromise;
            if (bbox) {
                metarPromise = this._fetchMetarsByBbox(bbox);
                tafPromise   = this._fetchTafsByBbox(bbox);
            } else {
                // No route coords — fall back to by-ID, skipping navaid fixes
                const ids = stations.filter(id => /^K[A-Z]{3}$/.test(id));
                metarPromise = ids.length ? this._fetchMetarsForIds(ids) : Promise.resolve({});
                tafPromise   = ids.length ? this._fetchTafsStructured(ids) : Promise.resolve({});
            }

            const [metarRes, tafRes] = await Promise.allSettled([metarPromise, tafPromise]);
            // A rejected METAR fetch means AWC/the proxy was unreachable — this must
            // surface as an explicit error, not collapse into "0 stations found".
            if (metarRes.status === 'rejected') throw metarRes.reason;
            const metars = metarRes.value;
            this._tafFetchFailed = tafRes.status === 'rejected';
            this._tafData = this._tafFetchFailed ? {} : tafRes.value;

            // Trim to stations within 30nm of any route waypoint so bbox doesn't
            // flood the panel with off-route airports.
            const coords = this._routeCoords || [];
            if (coords.length) {
                for (const icao of Object.keys(metars)) {
                    const m = metars[icao];
                    if (m?.lat && m?.lon && this._distToNearestCoord(m.lat, m.lon, coords) > this._corridorMi)
                        delete metars[icao];
                }
            }
            this._metarData = metars;
            this._metarFetchedAt = Date.now();
        } catch (err) {
            console.error('METAR/TAF fetch failed:', err);
            this._metarData = { _error: true };
        }

        this._renderAgeGroup();
        this._renderMetarSection();
    }

    async _fetchMetarsForIds(ids) {
        if (!ids.length) return {};
        const base = Settings.workerBase || 'https://www.flywhere.app/api';
        const batches = [];
        for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
        const out = {};
        let anyOk = false;
        let anyFailed = false;
        let lastErr = null;
        for (const batch of batches) {
            const url = `${base}/weather?type=metar&ids=${batch.join(',')}&format=json&hours=2`;
            try {
                const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
                if (!resp.ok) throw new Error(`METAR ids failed: ${resp.status}`);
                const items = await resp.json();
                anyOk = true;
                for (const item of (Array.isArray(items) ? items : [])) {
                    const icao = item.icaoId || item.station_id;
                    if (!icao || out[icao]) continue;
                    out[icao] = {
                        raw: item.rawOb || '',
                        decoded: WeatherClient.decodeMetar(item),
                        reportTime: item.reportTime,
                        lat: item.lat,
                        lon: item.lon,
                    };
                }
            } catch (err) { lastErr = err; anyFailed = true; }
        }
        // Every batch failed (e.g. AWC/proxy unreachable) — surface it rather than
        // silently returning an empty result indistinguishable from "no stations".
        if (!anyOk && lastErr) throw lastErr;
        // Some batches ok, some failed: the missing stations would otherwise render
        // identically to "no METAR reported" with no signal anything went wrong.
        this._metarPartialFail = anyOk && anyFailed;
        return out;
    }

    async _fetchMetarsByBbox(bbox) {
        const base = Settings.workerBase || 'https://www.flywhere.app/api';
        const url = `${base}/weather?type=metar&bbox=${bbox.s},${bbox.w},${bbox.n},${bbox.e}&format=json&hours=2`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!resp.ok) throw new Error(`METAR bbox failed: ${resp.status}`);
        const items = await resp.json();
        const out = {};
        for (const item of (Array.isArray(items) ? items : [])) {
            const icao = item.icaoId || item.station_id;
            if (!icao) continue;
            if (!out[icao] || new Date(item.reportTime) > new Date(out[icao].reportTime)) {
                out[icao] = { raw: item.rawOb || '', decoded: WeatherClient.decodeMetar(item), reportTime: item.reportTime, lat: item.lat, lon: item.lon };
            }
        }
        return out;
    }

    async _fetchTafsByBbox(bbox) {
        const base = Settings.workerBase || 'https://www.flywhere.app/api';
        const url = `${base}/weather?type=taf&bbox=${bbox.s},${bbox.w},${bbox.n},${bbox.e}&format=json`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!resp.ok) throw new Error(`TAF bbox failed: ${resp.status}`);
        // 204, no body: no TAF airport in the box -- no TAFs, not a failure.
        if (resp.status === 204) return {};
        const items = await resp.json();
        const out = {};
        for (const item of (Array.isArray(items) ? items : [])) {
            const icao = item.icaoId;
            if (!icao) continue;
            out[icao] = {
                raw: item.rawTAF || '',
                issued: item.issueTime || null,
                valid_from: item.validTimeFrom || null,
                valid_to: item.validTimeTo || null,
                fcsts: item.fcsts || [],
            };
        }
        return out;
    }

    async _fetchMetarsById(ids) {
        const base = Settings.workerBase || 'https://www.flywhere.app/api';
        const url = `${base}/weather?type=metar&ids=${ids.join(',')}&format=json&hours=2`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!resp.ok) throw new Error(`METAR ids failed: ${resp.status}`);
        const items = await resp.json();
        const out = {};
        for (const item of (Array.isArray(items) ? items : [])) {
            const icao = item.icaoId || item.station_id;
            if (!icao || out[icao]) continue;
            out[icao] = { raw: item.rawOb || '', decoded: WeatherClient.decodeMetar(item), reportTime: item.reportTime, lat: item.lat, lon: item.lon };
        }
        return out;
    }

    async _fetchTafsStructured(ids) {
        if (!ids.length) return {};
        const base = Settings.workerBase || 'https://www.flywhere.app/api';
        const batches = [];
        for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
        const outcomes = await Promise.all(batches.map(async batch => {
            const url = `${base}/weather?type=taf&ids=${batch.join(',')}&format=json`;
            try {
                const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
                if (!resp.ok) throw new Error(`TAF ids failed: ${resp.status}`);
                const items = await resp.json();
                const out = {};
                for (const item of (Array.isArray(items) ? items : [])) {
                    const icao = item.icaoId;
                    if (!icao) continue;
                    out[icao] = {
                        raw: item.rawTAF || '',
                        issued: item.issueTime || null,
                        valid_from: item.validTimeFrom || null,
                        valid_to: item.validTimeTo || null,
                        fcsts: item.fcsts || [],
                    };
                }
                return { ok: true, out };
            } catch (err) { return { ok: false, err }; }
        }));
        // Every batch failed (e.g. AWC/proxy unreachable) — surface it rather than
        // silently returning an empty result indistinguishable from "no TAFs issued".
        if (outcomes.every(o => !o.ok)) throw outcomes[0].err;
        // Some batches ok, some failed: the missing stations would otherwise render
        // identically to "no TAF issued" with no signal anything went wrong.
        this._tafPartialFail = outcomes.some(o => o.ok) && outcomes.some(o => !o.ok);
        return Object.assign({}, ...outcomes.map(o => o.out || {}));
    }

    // ── Station card rendering ────────────────────────────────────────────────

    _buildStationCard(icao, metar, isOnRoute) {
        const d = metar.decoded || {};
        const cat = (d.flight_category || 'unknown').toLowerCase();
        const obsTime = metar.reportTime
            ? new Date(metar.reportTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' L'
            : '—';

        const card = document.createElement('div');
        card.className = 'wx-station-card';

        let proxLabel;
        if (isOnRoute) {
            const stations = this._getStationList();
            const idx = stations.indexOf(icao);
            if (idx === 0) proxLabel = 'DEPARTURE';
            else if (idx === stations.length - 1) proxLabel = 'DEST';
            else proxLabel = 'EN ROUTE';
        } else {
            proxLabel = this._distLabelToRoute(metar.lat, metar.lon);
        }

        const hasTaf = !!(this._tafData?.[icao]?.fcsts?.length);
        const hasMos = !!(this._mosData?.stations?.[icao]?.periods?.length);

        card.innerHTML = `
            <div class="wx-card-hdr">
                <span class="wx-card-icao">${icao}</span>
                <span class="wx-card-prox${proxLabel === 'DEPARTURE' ? ' departure' : proxLabel === 'DEST' ? ' dest' : isOnRoute ? ' on-route' : ''}">${proxLabel}</span>
                <span class="wx-card-obs">${obsTime}</span>
                <span class="wx-card-cat ${cat}">${d.flight_category || '—'}</span>
                ${hasTaf ? '<span class="wx-pill wx-pill-taf" data-action="taf-pill">TAF</span>' : ''}
                ${hasMos ? '<span class="wx-pill wx-pill-mos" data-action="mos-pill">MOS</span>' : ''}
                <span class="wx-card-chevron">›</span>
            </div>
            <div class="wx-card-body"></div>
            ${hasTaf ? `<div class="wx-taf-panel${this._tafPillOpen.has(icao) ? ' open' : ''}"></div>` : ''}
            ${hasMos ? `<div class="wx-mos-panel${this._mosPillOpen.has(icao) ? ' open' : ''}"></div>` : ''}
        `;

        const hdr = card.querySelector('.wx-card-hdr');
        const body = card.querySelector('.wx-card-body');

        if (isOnRoute) {
            hdr.querySelector('.wx-card-chevron').classList.add('open');
            body.classList.add('open');
            this._populateStationCardBody(body, icao, metar);
        }

        hdr.addEventListener('click', () => {
            const chevron = hdr.querySelector('.wx-card-chevron');
            chevron.classList.toggle('open');
            body.classList.toggle('open');
            if (body.classList.contains('open') && !body.innerHTML.trim()) {
                this._populateStationCardBody(body, icao, metar);
            }
        });

        // TAF pill toggle
        const tafPill = card.querySelector('[data-action="taf-pill"]');
        const tafPanel = card.querySelector('.wx-taf-panel');
        if (tafPill && tafPanel) {
            tafPill.addEventListener('click', (e) => e.stopPropagation());
            wireTap(tafPill, () => {
                const open = tafPanel.classList.toggle('open');
                if (open) {
                    this._tafPillOpen.add(icao);
                    if (!tafPanel.innerHTML.trim()) this._populateTafPanel(tafPanel, icao);
                } else {
                    this._tafPillOpen.delete(icao);
                }
            });
            // Restore open state across re-renders
            if (tafPanel.classList.contains('open') && !tafPanel.innerHTML.trim()) {
                this._populateTafPanel(tafPanel, icao);
            }
        }

        // MOS pill toggle
        const mosPill = card.querySelector('[data-action="mos-pill"]');
        const mosPanel = card.querySelector('.wx-mos-panel');
        if (mosPill && mosPanel) {
            mosPill.addEventListener('click', (e) => e.stopPropagation());
            wireTap(mosPill, () => {
                const open = mosPanel.classList.toggle('open');
                if (open) {
                    this._mosPillOpen.add(icao);
                    if (!mosPanel.innerHTML.trim()) this._populateMosPanel(mosPanel, icao);
                } else {
                    this._mosPillOpen.delete(icao);
                }
            });
            // Restore open state across re-renders
            if (mosPanel.classList.contains('open') && !mosPanel.innerHTML.trim()) {
                this._populateMosPanel(mosPanel, icao);
            }
        }

        return card;
    }

    _populateTafPanel(panel, icao) {
        const taf = this._tafData?.[icao];
        if (!taf?.fcsts?.length) { panel.innerHTML = '<div class="wx-taf-no">No TAF periods available.</div>'; return; }
        const issued = taf.issued
            ? new Date(taf.issued).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' L'
            : '—';
        const vFrom = taf.valid_from
            ? new Date(taf.valid_from * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
            : '—';
        const vTo = taf.valid_to
            ? new Date(taf.valid_to * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
            : '—';
        let html = `<div class="wx-taf-issued">TAF · Issued ${issued} · Valid ${vFrom} → ${vTo}</div>`;
        for (const f of taf.fcsts) html += this._buildTafRow(f);
        panel.innerHTML = html;
    }

    _populateMosPanel(panel, icao) {
        const sd = this._mosData?.stations?.[icao];
        if (!sd?.periods?.length) { panel.innerHTML = '<div class="wx-taf-no">No MOS data.</div>'; return; }
        const now = new Date();
        const future = sd.periods.filter(p => p.valid_time && new Date(p.valid_time) >= now);
        if (!future.length) { panel.innerHTML = '<div class="wx-taf-no">No upcoming MOS periods.</div>'; return; }

        // Compact grid: one row per period.
        // Columns: Time | Cat | Wind | Ceil | Vis | P% | ⛈% | Mix | T/D
        let html = `<div class="wx-mos-pg">
            <div class="wx-mos-pg-hdr">
                <span>Time</span><span>Cat</span><span>Wind</span>
                <span>Ceil</span><span>Vis</span>
                <span title="Prob. precip">P%</span>
                <span title="Thunderstorm prob">⛈%</span>
                <span title="Mixing height">Mix</span>
                <span>T/D</span>
            </div>`;

        let lastDate = null;
        for (const p of future) {
            const vt = new Date(p.valid_time);

            const localDate = `${vt.getFullYear()}/${vt.getMonth()}/${vt.getDate()}`;
            if (lastDate !== null && localDate !== lastDate) {
                const dayStr = vt.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
                html += `<div class="wx-mos-pg-day">${dayStr}</div>`;
            }
            lastDate = localDate;

            const timeStr = vt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) + 'L';
            const cat = p.flight_cat || '—';
            const catClass = WxBriefing._catClass(p.flight_cat);
            const cig = p.cig_label ?? (p.cld === 'BK' ? 'BKN' : p.cld === 'OV' ? 'OVC' : 'CLR');
            const vis = p.vis_label || '—';

            const wdStr = p.wdr != null ? String(Math.round(p.wdr / 10) * 10).padStart(3, '0') : null;
            let wind = '—';
            if (wdStr != null && p.wsp != null) {
                wind = (p.wgst && p.wgst > p.wsp)
                    ? `${wdStr}/${p.wsp}G${p.wgst}`
                    : `${wdStr}/${p.wsp}`;
            }

            const pop   = p.pop != null ? `${p.pop}` : '—';
            const tp    = p.tp6 ?? p.tp12;
            const tstm  = tp != null ? `${tp}` : '—';
            const mixHt = p.mix_ht != null ? `${(p.mix_ht / 1000).toFixed(1)}k` : '—';
            const tmp   = p.tmp != null ? `${p.tmp}` : '—';
            const dpt   = p.dpt != null ? `/${p.dpt}` : '';

            const popClass = (p.pop != null && p.pop >= 50) ? ' wx-val-caution' : '';
            const tpClass  = (tp != null && tp >= 40) ? ' wx-val-danger' : ((tp != null && tp >= 20) ? ' wx-val-caution' : '');
            const mexClass = p.reliable === false ? ' wx-mos-pg-mex' : '';

            const esc = (v) => this._escHtml(String(v ?? ''));   // MOS values arrive over the network
            html += `
                <div class="wx-mos-pg-row${mexClass}">
                    <span class="wx-mos-pg-time">${timeStr}</span>
                    <span class="wx-mos-pg-cat wx-cat-${esc(catClass)}">${esc(cat)}</span>
                    <span>${esc(wind)}</span>
                    <span>${esc(cig)}</span>
                    <span>${esc(vis)}</span>
                    <span class="${popClass}">${esc(pop)}</span>
                    <span class="${tpClass}">${esc(tstm)}</span>
                    <span>${esc(mixHt)}</span>
                    <span class="wx-mos-pg-td">${esc(tmp)}${esc(dpt)}</span>
                </div>`;
        }
        html += '</div>';
        panel.innerHTML = html;
    }

    _populateStationCardBody(body, icao, metar) {
        const d = metar.decoded || {};
        const windDir = d.wind_variable ? 'VRB' : (d.wind_dir != null ? `${String(d.wind_dir).padStart(3, '0')}°` : null);
        const wind = windDir != null
            ? `${windDir} / ${d.wind_speed ?? '—'}kt${d.wind_gust ? ` G${d.wind_gust}` : ''}`
            : 'Calm';
        const vis  = d.visibility != null ? `${d.visibility} SM` : '—';
        const ceil = d.ceiling != null
            ? `${d.sky_condition?.find(s => s.base === d.ceiling)?.cover || 'BKN'} ${d.ceiling}ft`
            : 'CLR';
        const ceilClass = d.ceiling != null && d.ceiling < 1000 ? 'bad' : (d.ceiling != null && d.ceiling <= 3000 ? 'warn' : '');
        const visClass  = d.visibility != null && d.visibility < 3 ? 'bad' : (d.visibility != null && d.visibility <= 5 ? 'warn' : '');
        const temp = (d.temperature != null && d.dewpoint != null)
            ? `${d.temperature}° / ${d.dewpoint}°` : '—';
        const alt  = d.altimeter != null
            ? (d.altimeter > 500 ? (d.altimeter / 33.8639).toFixed(2) : d.altimeter.toFixed(2))
            : '—';

        let bodyHtml = `
            <div class="wx-metar-raw">${this._escHtml(metar.raw || '—')}</div>
            <div class="wx-decoded-grid">
                <div class="wx-decoded-cell"><div class="wx-decoded-lbl">Wind</div><div class="wx-decoded-val">${this._escHtml(String(wind))}</div></div>
                <div class="wx-decoded-cell"><div class="wx-decoded-lbl">Visibility</div><div class="wx-decoded-val ${visClass}">${this._escHtml(String(vis))}</div></div>
                <div class="wx-decoded-cell"><div class="wx-decoded-lbl">Ceiling</div><div class="wx-decoded-val ${ceilClass}">${this._escHtml(String(ceil))}</div></div>
                <div class="wx-decoded-cell"><div class="wx-decoded-lbl">Temp / Dew</div><div class="wx-decoded-val">${this._escHtml(String(temp))}</div></div>
                <div class="wx-decoded-cell"><div class="wx-decoded-lbl">Altimeter</div><div class="wx-decoded-val">${this._escHtml(String(alt))}"</div></div>
                <div class="wx-decoded-cell"><div class="wx-decoded-lbl">Observed</div><div class="wx-decoded-val" style="font-size:11px">${metar.reportTime ? new Date(metar.reportTime).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}) + ' L' : '—'}</div></div>
            </div>
        `;

        const hasTafPill = !!(this._tafData?.[icao]?.fcsts?.length);
        if (!hasTafPill) {
            const taf = this._tafData?.[icao];
            if (taf) {
                bodyHtml += `<div class="wx-taf-no">TAF: no structured forecast periods</div>`;
            } else {
                bodyHtml += `<div class="wx-taf-no">No TAF available</div>`;
            }
        }

        body.innerHTML = bodyHtml;
    }

    _tafPeriodCat(fcst) {
        const clouds = fcst.clouds || [];
        const ceilLayer = clouds.find(c => c.cover === 'BKN' || c.cover === 'OVC' || c.cover === 'VV');
        const ceiling = ceilLayer ? ceilLayer.base : (fcst.vertVis != null ? fcst.vertVis : null);
        const rawVis = fcst.visib;
        const vis = (typeof rawVis === 'string' && rawVis.includes('+'))
            ? parseFloat(rawVis) : (rawVis != null ? parseFloat(rawVis) : null);
        return WeatherClient.getFlightCategory(ceiling, vis);
    }

    _buildTafRow(f) {
        const tf = new Date(f.timeFrom * 1000);
        const tt = new Date(f.timeTo   * 1000);
        // Compact 24h time — omit ":00" for whole hours so "Mon 10–14L" fits on one line.
        const fmtHH = (d) => {
            const h = String(d.getHours()).padStart(2, '0');
            const m = d.getMinutes();
            return m ? `${h}:${String(m).padStart(2, '0')}` : h;
        };
        const timeStr = `${tf.toLocaleDateString([], {weekday:'short'})} ${fmtHH(tf)}–${fmtHH(tt)}L`;

        // Period change type — distinguishes FM (change at time), BECMG (transition),
        // TEMPO (intermittent), PROB30/40 (probability). Empty = initial period.
        let change = '';
        let changeKind = '';
        if (f.fcstChange === 'PROB' && f.probability) {
            change = `PROB${f.probability}`;
            changeKind = 'prob';
        } else if (f.fcstChange) {
            change = f.fcstChange;
            const kind = String(f.fcstChange).toLowerCase();
            changeKind = ['fm', 'becmg', 'tempo', 'prob'].includes(kind) ? kind : '';   // class names the CSS defines
        }

        const cat = this._tafPeriodCat(f);
        const catClass = cat.toLowerCase();

        // Vertical visibility (VVxxx) replaces the cloud layer when ceiling is indefinite.
        const clouds = f.clouds || [];
        const ceilLayer = clouds.find(c => c.cover === 'BKN' || c.cover === 'OVC');
        let ceilStr;
        if (f.vertVis != null) {
            ceilStr = `VV${String(Math.round(f.vertVis / 100)).padStart(3, '0')}`;
        } else if (ceilLayer) {
            ceilStr = `${ceilLayer.cover}${String(Math.round(ceilLayer.base / 100)).padStart(3, '0')}`;
        } else if (clouds[0]?.cover === 'SKC' || clouds[0]?.cover === 'CLR') {
            ceilStr = 'SKC';
        } else if (clouds[0]) {
            ceilStr = `${clouds[0].cover}${String(Math.round(clouds[0].base / 100)).padStart(3, '0')}`;
        } else {
            ceilStr = '—';
        }

        const windStr = (f.wdir != null && f.wspd != null)
            ? `${String(f.wdir).padStart(3, '0')}/${f.wspd}${f.wgst ? 'G' + f.wgst : ''}kt`
            : '—';
        const visStr = f.visib != null ? `${f.visib}SM` : '—';
        const wxStr = f.wxString || '';
        const shearStr = (f.wshearHgt != null && f.wshearDir != null && f.wshearSpd != null)
            ? `WS${String(Math.round(f.wshearHgt / 100)).padStart(3, '0')}/${String(f.wshearDir).padStart(3, '0')}${f.wshearSpd}kt`
            : '';

        const extras = [wxStr, shearStr].filter(Boolean).join(' · ');

        return `
            <div class="wx-taf-row${changeKind ? ' wx-taf-' + changeKind : ''}">
                <span class="wx-taf-when">${change ? `<span class="wx-taf-change">${this._escHtml(change)}</span> ` : ''}${this._escHtml(timeStr)}</span>
                <span class="wx-taf-cat wx-cat-${catClass}">${cat}</span>
                <span class="wx-taf-wind">${this._escHtml(windStr)}</span>
                <span class="wx-taf-ceil">${this._escHtml(ceilStr)}</span>
                <span class="wx-taf-vis">${this._escHtml(visStr)}</span>
                <span class="wx-taf-extras">${this._escHtml(extras)}</span>
            </div>`;
    }

    // ── Distance helpers ──────────────────────────────────────────────────────

    /**
     * Distance in nautical miles from (lat, lon) to the nearest point on the
     * route line — perpendicular distance to the closest segment between
     * consecutive waypoints, not just to the nearest waypoint. The latter is
     * what the prior implementation did, which made stations in the middle of
     * a long route (e.g. KIAD on a KLKR→KMHT leg) appear hundreds of NM away
     * and get trimmed out, so only stations near the endpoints showed.
     */
    _distToNearestCoord(lat, lon, coords) {
        if (lat == null || lon == null || !coords.length) return 9999;
        const cosLat = Math.cos(lat * Math.PI / 180);
        const px = lon * cosLat, py = lat;
        if (coords.length === 1) {
            const c = coords[0];
            return Math.hypot(py - c.lat, px - c.lon * cosLat) * 60;
        }
        let min = Infinity;
        for (let i = 0; i < coords.length - 1; i++) {
            const a = coords[i], b = coords[i + 1];
            const ax = a.lon * cosLat, ay = a.lat;
            const bx = b.lon * cosLat, by = b.lat;
            const dx = bx - ax, dy = by - ay;
            const lenSq = dx * dx + dy * dy;
            let d;
            if (lenSq === 0) {
                d = Math.hypot(px - ax, py - ay);
            } else {
                let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
                t = Math.max(0, Math.min(1, t));
                const cx = ax + t * dx, cy = ay + t * dy;
                d = Math.hypot(px - cx, py - cy);
            }
            if (d < min) min = d;
        }
        return min * 60;
    }

    _distLabelToRoute(lat, lon) {
        const coords = this._routeCoords || [];
        if (!lat || !lon || !coords.length) return '—';
        const nm = Math.round(this._distToNearestCoord(lat, lon, coords));
        return `${nm} NM`;
    }

    // ── AIRMET fetch & helpers ────────────────────────────────────────────────

    async _fetchAirmets() {
        this._airmets = null;
        this._airmetFetchError = null;
        this._renderAirmetSection();
        try {
            const client = new WeatherClient(this._db);
            const { airmets } = await client.fetchAndCacheAdvisories();
            for (const adv of (airmets || [])) {
                adv.states = this._statesForPoints(adv.points || []);
            }
            this._airmets = airmets;
            this._airmetFetchedAt = Date.now();
        } catch (err) {
            console.error('AIRMET fetch failed:', err);
            this._airmets = [];
            this._airmetFetchError = err.message || 'G-AIRMETs unavailable';
        }
        this._renderAgeGroup();
        this._renderAirmetSection();
        this._renderPlanningSection();
    }

    _filterAdvisoriesForRoute(advisories) {
        const bufferDeg = this._corridorMi / 69;
        const coords = this._routeCoords || [];
        if (!coords.length || !advisories?.length) return advisories || [];

        const routeLats = coords.map(c => c.lat);
        const routeLons = coords.map(c => c.lon);
        const bbox = {
            s: Math.min(...routeLats) - bufferDeg,
            n: Math.max(...routeLats) + bufferDeg,
            w: Math.min(...routeLons) - bufferDeg,
            e: Math.max(...routeLons) + bufferDeg,
        };

        return advisories.filter(adv => {
            const pts = adv.points || [];
            if (!pts.length) return true;
            const advLats = pts.map(p => p[0]);
            const advLons = pts.map(p => p[1]);
            if (Math.max(...advLats) < bbox.s || Math.min(...advLats) > bbox.n) return false;
            if (Math.max(...advLons) < bbox.w || Math.min(...advLons) > bbox.e) return false;
            for (const c of coords) {
                if (GeoUtils.pointInPolygon(c.lat, c.lon, pts)) return true;
            }
            return false;
        });
    }

    _statesForPoints(points) {
        if (!points.length) return [];
        const lats = points.map(p => p[0]);
        const lons = points.map(p => p[1]);
        const cLat = lats.reduce((s, v) => s + v, 0) / lats.length;
        const cLon = lons.reduce((s, v) => s + v, 0) / lons.length;
        // Sample centroid + midpoints toward bbox edges to catch multi-state advisories
        const samples = [
            [cLat, cLon],
            [(Math.min(...lats) + cLat) / 2, cLon],
            [(Math.max(...lats) + cLat) / 2, cLon],
            [cLat, (Math.min(...lons) + cLon) / 2],
            [cLat, (Math.max(...lons) + cLon) / 2],
        ];
        // [abbr, minLat, maxLat, minLon, maxLon]
        const STATES = [
            ['AL',30.1,35.0,-88.5,-84.9],['AR',33.0,36.5,-94.6,-89.6],
            ['AZ',31.3,37.0,-114.8,-109.0],['CA',32.5,42.0,-124.5,-114.1],
            ['CO',37.0,41.0,-109.1,-102.0],['CT',41.0,42.1,-73.7,-71.8],
            ['DE',38.4,39.8,-75.8,-75.0],['FL',24.4,31.0,-87.6,-80.0],
            ['GA',30.3,35.0,-85.6,-80.8],['IA',40.4,43.5,-96.6,-90.1],
            ['ID',42.0,49.0,-117.2,-111.0],['IL',36.9,42.5,-91.5,-87.0],
            ['IN',37.8,41.8,-88.1,-84.8],['KS',37.0,40.0,-102.1,-94.6],
            ['KY',36.5,39.1,-89.6,-81.9],['LA',29.0,33.0,-94.0,-89.0],
            ['MA',41.2,42.9,-73.5,-69.9],['MD',37.9,39.7,-79.5,-75.0],
            ['ME',43.1,47.5,-71.1,-67.0],['MI',41.7,47.5,-90.4,-82.4],
            ['MN',43.5,49.4,-97.2,-89.5],['MO',36.0,40.6,-95.8,-89.1],
            ['MS',30.2,35.0,-91.7,-88.1],['MT',44.4,49.0,-116.0,-104.0],
            ['NC',33.8,36.6,-84.3,-75.5],['ND',45.9,49.0,-104.1,-96.6],
            ['NE',40.0,43.0,-104.1,-95.3],['NH',42.7,45.3,-72.6,-70.6],
            ['NJ',38.9,41.4,-75.6,-73.9],['NM',31.3,37.0,-109.1,-103.0],
            ['NV',35.0,42.0,-120.0,-114.0],['NY',40.5,45.0,-79.8,-71.9],
            ['OH',38.4,42.3,-84.8,-80.5],['OK',33.6,37.0,-103.0,-94.4],
            ['OR',42.0,46.2,-124.6,-116.5],['PA',39.7,42.3,-80.5,-74.7],
            ['RI',41.1,42.0,-71.9,-71.1],['SC',32.0,35.2,-83.4,-78.6],
            ['SD',42.5,45.9,-104.1,-96.4],['TN',35.0,36.7,-90.3,-81.6],
            ['TX',25.8,36.5,-106.6,-93.5],['UT',37.0,42.0,-114.1,-109.0],
            ['VA',36.5,39.5,-83.7,-75.2],['VT',42.7,45.0,-73.4,-71.5],
            ['WA',45.5,49.0,-124.8,-116.9],['WI',42.5,47.1,-92.9,-86.2],
            ['WV',37.2,40.6,-82.6,-77.7],['WY',41.0,45.0,-111.1,-104.1],
        ];
        const found = new Set();
        for (const [sLat, sLon] of samples) {
            for (const [abbr, s, n, w, e] of STATES) {
                if (sLat >= s && sLat <= n && sLon >= w && sLon <= e) found.add(abbr);
            }
        }
        return [...found].sort();
    }

    _buildRhsHeader(title, badgeClass, badgeText) {
        const hdr = document.createElement('div');
        hdr.className = 'wx-rhs-hdr';
        const badge = badgeClass
            ? `<span class="wx-rhs-badge ${badgeClass}">${badgeText}</span>`
            : `<span class="wx-rhs-badge">${badgeText}</span>`;
        hdr.innerHTML = `
            <span class="wx-rhs-title">${title}</span>
            ${badge}
            <span class="wx-rhs-chevron open">›</span>
        `;
        hdr.addEventListener('click', () => {
            const chevron = hdr.querySelector('.wx-rhs-chevron');
            chevron.classList.toggle('open');
            const body = hdr.nextElementSibling;
            if (body) body.classList.toggle('open');
        });
        return hdr;
    }

    _extractAviationSection(text) {
        if (!text) return text;
        // Find .AVIATION section header (case-insensitive)
        const match = text.match(/\.AVIATION\b[^\n]*/i);
        if (!match) return text;
        const start = text.indexOf(match[0]);
        // Find end: next section header starting with . on its own line, or end of text
        const rest = text.slice(start + match[0].length);
        const nextSection = rest.match(/\n\.[A-Z]{2}/);
        const end = nextSection ? rest.indexOf(nextSection[0]) : rest.length;
        return (match[0] + rest.slice(0, end)).trim();
    }

    _buildAdvCard(typeLabel, typeClass, hazard, meta, text, validHtml = '', expanded = false) {
        const card = document.createElement('div');
        card.className = 'wx-adv-card';
        card.innerHTML = `
            <div class="wx-adv-hdr">
                <span class="wx-adv-type ${typeClass}">${typeLabel}</span>
                <div class="wx-adv-info">
                    <div class="wx-adv-hazard">${this._escHtml(hazard)}</div>
                    <div class="wx-adv-meta">${this._escHtml(meta)}</div>
                </div>
                <span class="wx-adv-chevron${expanded ? ' open' : ''}">›</span>
            </div>
            <div class="wx-adv-body${expanded ? ' open' : ''}">
                <div class="wx-adv-text">${this._escHtml(text)}</div>
                ${validHtml ? `<div class="wx-adv-valid">${validHtml}</div>` : ''}
            </div>
        `;
        card.querySelector('.wx-adv-hdr').addEventListener('click', () => {
            const chevron = card.querySelector('.wx-adv-chevron');
            chevron.classList.toggle('open');
            card.querySelector('.wx-adv-body').classList.toggle('open');
        });
        return card;
    }

    _buildNotamCard(notam) {
        const TYPE_CLASS = {
            TFR: 'rwy', RESTR: 'restr', RWY: 'rwy', FISB: 'fisb', GPS: 'gps',
            APCH: 'apch', MEA: 'mea', NAVAID: 'rwy', TWY: 'twy', AD: 'ad',
            OBST: 'obst', SVC: 'svc', MOA: 'moa', WARN: 'warn', ATCAA: 'atcaa',
            UAS: 'uas', LASER: 'laser', SUA: 'sua',
        };
        const typeClass = TYPE_CLASS[notam.type] || 'sua';
        const label = notam.airport ? `${notam.airport} · ${notam.summary}` : notam.summary;
        const validStr = notam.validTo
            ? `Valid to <b>${new Date(notam.validTo).toLocaleDateString([],
                { weekday:'short', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' })} L</b>`
            : '';
        const card = this._buildAdvCard(notam.type, typeClass, label, notam.airport || '', notam.raw, validStr);
        if (notam.geo) {
            const pill = document.createElement('button');
            pill.className = 'wx-notam-map-pill';
            pill.textContent = '▶ Map';
            const { lat, lon } = notam.geo;
            const zoom = (['RWY','NAVAID','APCH'].includes(notam.type)) ? 12 : 9;
            wireTap(pill, () => {
                document.dispatchEvent(new CustomEvent('notam:goto', { detail: { lat, lon, zoom } }));
            });
            card.querySelector('.wx-adv-hdr').insertBefore(pill, card.querySelector('.wx-adv-chevron'));
        }
        return card;
    }

    _renderNotamList(container) {
        container.innerHTML = '';
        if (this._notams === null || this._enrouteNotams === null) {
            container.insertAdjacentHTML('beforeend', '<div class="wx-section-loading">Fetching NOTAMs…</div>');
            return;
        }
        const query = this._notamSearch.trim().toLowerCase();
        const all = this._sortedNotams();
        const visible = query
            ? all.filter(n => (n.airport + ' ' + n.raw + ' ' + n.summary).toLowerCase().includes(query))
            : all;

        const mainItems = visible.filter(n => this._notamTier(n) < 3);
        const lights    = visible.filter(n => this._notamTier(n) === 3);

        if (!mainItems.length && !lights.length) {
            container.insertAdjacentHTML('beforeend',
                `<div class="wx-section-empty">${query ? 'No NOTAMs match your search.' : this._notamsDownloading ? 'Downloading NOTAMs…' : 'No active NOTAMs.'}</div>`);
            return;
        }

        const TIER_LABELS = ['CRITICAL', 'ROUTE', 'AREA'];
        let lastTier = -1;
        for (const notam of mainItems) {
            const tier = this._notamTier(notam);
            if (tier !== lastTier) {
                const hdr = document.createElement('div');
                hdr.className = `wx-notam-tier-hdr wx-notam-tier-${tier}`;
                hdr.textContent = TIER_LABELS[tier];
                container.appendChild(hdr);
                lastTier = tier;
            }
            container.appendChild(this._buildNotamCard(notam));
        }

        if (lights.length) {
            const toggle = document.createElement('div');
            toggle.className = 'wx-notam-lights-toggle';
            toggle.innerHTML = `<span>${lights.length} obstacle light outage${lights.length !== 1 ? 's' : ''}</span>`
                + `<span>${this._lightsExpanded ? '▼' : '▶'}</span>`;
            const lightsBody = document.createElement('div');
            lightsBody.style.display = this._lightsExpanded ? 'block' : 'none';
            for (const n of lights) lightsBody.appendChild(this._buildNotamCard(n));
            wireTap(toggle, () => {
                this._lightsExpanded = !this._lightsExpanded;
                lightsBody.style.display = this._lightsExpanded ? 'block' : 'none';
                toggle.querySelector('span:last-child').textContent = this._lightsExpanded ? '▼' : '▶';
            });
            container.appendChild(toggle);
            container.appendChild(lightsBody);
        }
    }

    /** Text for HTML content AND quoted attributes: & < > " ' all escaped. */
    _escHtml(str) {
        return String(str || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    // ── NOTAM fetch & helpers ─────────────────────────────────────────────────

    // ── NOTAM cache: per station / ARTCC, for when there is no internet ────
    // (in flight) and for stations a refresh did not get. v2: { v, bins:
    // { KLKR: { at, notams } } }. Was one blob for the last answer: shown for
    // another route after a failed refresh, and a partial answer replaced it.
    static NOTAM_CACHE_KEY = 'flytab_notam_cache';
    static ENROUTE_NOTAM_CACHE_KEY = 'flytab_enroute_notam_cache';
    static NOTAM_CACHE_MAX_AGE_MS = 7 * 24 * 3600e3;
    // Both caches together stay well inside localStorage's ~5 MB, which also
    // holds flight plans, fuel history and settings (review 2026-10-19).
    static NOTAM_CACHE_MAX_CHARS = 700000;

    _readNotamCache(key) {
        try {
            const c = JSON.parse(localStorage.getItem(key) || 'null');
            if (c?.v === 2 && c.bins && typeof c.bins === 'object') return c;
        } catch (_) {}
        return { v: 2, bins: {} };
    }

    _writeNotamCache(key, cache) {
        const now = Date.now();
        let bins = Object.entries(cache.bins)
            .filter(([, b]) => b && now - b.at < WxBriefing.NOTAM_CACHE_MAX_AGE_MS && now - b.at >= -3600e3)
            .sort((x, y) => y[1].at - x[1].at).slice(0, 150);
        // Newest first; the oldest bins go until it fits the budget and the store.
        for (;;) {
            const json = JSON.stringify({ v: 2, bins: Object.fromEntries(bins) });
            if (json.length <= WxBriefing.NOTAM_CACHE_MAX_CHARS || bins.length <= 1) {
                try { localStorage.setItem(key, json); return; } catch (_) { if (bins.length <= 1) return; }
            }
            bins = bins.slice(0, Math.max(1, Math.floor(bins.length * 0.75)));
        }
    }

    static _notamNotExpired(n, now) {
        const t = Date.parse(n?.validTo);
        return !Number.isFinite(t) || t > now;
    }

    _tfrShapesOf(notams) {
        // One shape per area: a TFR is often several (Charlotte / Rock Hill VIP,
        // 2026-10-29: a 30 and a 10 nm ring around each of two points).
        return notams
            .filter(n => n.type === 'TFR')
            .flatMap(n => this._parseTfrGeometries(n.raw).map((geo, i) => ({
                key: i ? `${n.raw}#${i}` : n.raw,
                raw: n.raw, summary: n.summary, validFrom: n.validFrom, validTo: n.validTo, ...geo,
            })));
    }

    /**
     * What to show per bin: this refresh's NOTAMs where it got them, else the
     * last downloaded (unexpired, under 7 days) with their time, else nothing
     * (missing). A NOTAM in two bins (ZZZ holds others' too) is shown once.
     */
    static _mergeNotamBins(keys, cache, fetched, now) {
        const shown = [], stale = [], missing = [], seen = new Set();
        const add = (list) => { for (const n of list) { if (!n || typeof n !== 'object') continue; const k = `${n.airport}|${n.raw}`; if (!seen.has(k)) { seen.add(k); shown.push(n); } } };
        for (const k of keys) {
            const b = cache.bins[k];
            const list = Array.isArray(b?.notams) ? b.notams : [];
            if (fetched.has(k) && b) { add(list); continue; }
            if (b && now - b.at < WxBriefing.NOTAM_CACHE_MAX_AGE_MS) {
                add(list.filter(n => WxBriefing._notamNotExpired(n, now)));
                stale.push({ station: k, at: b.at });
            } else missing.push(k);
        }
        return { shown, stale: stale.length ? stale : null, missing: missing.length ? missing : null };
    }

    _sortAirportNotams(list, stations) {
        const order = ['RWY', 'NAVAID', 'OBST', 'TWY', 'AD', 'SVC', 'OBST_LGT'];
        return list.sort((a, b) => {
            const ai = order.indexOf(a.type);
            const bi = order.indexOf(b.type);
            if (ai !== bi) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
            const aRoute = stations.indexOf(a.airport);
            const bRoute = stations.indexOf(b.airport);
            if (aRoute !== bRoute) return aRoute - bRoute;
            return 0;
        });
    }

    static _sortEnrouteNotams(list) {
        const PRIORITY = { TFR: 0, RESTR: 1, MOA: 2, WARN: 3, ATCAA: 4, UAS: 5, LASER: 6 };
        return list.sort((a, b) => {
            const ap = PRIORITY[a.type] ?? 9;
            const bp = PRIORITY[b.type] ?? 9;
            return ap !== bp ? ap - bp : String(a.airport).localeCompare(String(b.airport));
        });
    }

    /**
     * Nothing of this list on screen: its saved NOTAMs (and their map TFRs)
     * while the download runs (review 2026-10-19: a divert's saved en-route
     * TFRs waited for the download, up to 30 s offline). True if any.
     */
    _showSavedWhileDownloading(kind, keys) {
        const enr = kind === 'enr';
        if (enr ? (this._enrouteNotamStale || this._enrouteNotams?.length) : (this._notamStale || this._notams?.length)) return false;
        const cache = this._readNotamCache(enr ? WxBriefing.ENROUTE_NOTAM_CACHE_KEY : WxBriefing.NOTAM_CACHE_KEY);
        const { shown, stale, missing } = WxBriefing._mergeNotamBins(keys, cache, new Set(), Date.now());
        if (!stale) return false;
        // With the stations never downloaded, at once (2026-10-19).
        if (enr) { this._enrouteNotams = WxBriefing._sortEnrouteNotams(shown); this._enrouteNotamStale = stale; this._enrouteNotamMissing = missing; }
        else { this._notams = this._sortAirportNotams(shown, keys); this._notamStale = stale; this._notamMissing = missing; }
        document.dispatchEvent(new CustomEvent(enr ? 'notam:tfrs' : 'notam:tfrs-apt', { detail: { shapes: this._tfrShapesOf(shown), replace: true } }));
        return true;
    }

    /**
     * The FAA's location id for a station: KC91 -> C91. FlyTab's K in front of an id
     * with a digit is its own (NASR bundle), not an ICAO code, and the FAA has no NOTAMs under it.
     */
    static _notamLocation(st) { return /^K(?=.*\d)[A-Z0-9]{3}$/.test(st) ? st.slice(1) : st; }

    /**
     * One NOTAM's identity, to show it once. The number alone is not one: numbers
     * run per issuing office, so two airports' 12/045 are different NOTAMs (the
     * second was dropped until v13.84).
     */
    static _notamKey(n) {
        return n.number ? [n.accountId || '', n.location || '', n.number].join('|').toUpperCase() : (n.id || n.text || '');
    }

    /** The route's stations, once each (a round trip lists the departure twice). */
    _notamStations() { return [...new Set(this._getStationList())]; }

    /** "KZJX" -> "ZJX": the request uses K-prefixed ARTCC ids, the NOTAMs' location does not. */
    static _enrouteBin(loc) {
        const s = String(loc || '').toUpperCase();
        return /^KZ[A-Z]{2}$/.test(s) ? s.slice(1) : s;
    }

    async _enrouteRequest() {
        const bbox = await this._getRouteBbox(0);
        if (!bbox) return null;
        // Pick the 2 nearest ARTCCs to the route center + national ZZZ
        const artccs = this._nearestArtccs((bbox.n + bbox.s) / 2, (bbox.e + bbox.w) / 2, 2);
        const requested = [...artccs, 'ZZZ'];
        return { requested, bins: requested.map(WxBriefing._enrouteBin) };
    }

    /**
     * The saved NOTAMs for this route, shown and sent to the map without a
     * download: at startup (an in-flight restart had no NOTAM TFRs until WX
     * Briefing was opened) and for a newly loaded route (review 2026-10-19).
     */
    async _restoreSavedNotams() {
        const now = Date.now();
        const stations = this._notamStations();
        if (stations.length && !this._notamBusy) {
            const { shown, stale, missing } = WxBriefing._mergeNotamBins(stations, this._readNotamCache(WxBriefing.NOTAM_CACHE_KEY), new Set(), now);
            if (stale) {
                this._notams = this._sortAirportNotams(shown, stations);
                this._notamStale = stale; this._notamMissing = missing; this._notamFetchError = null;
                document.dispatchEvent(new CustomEvent('notam:tfrs-apt', { detail: { shapes: this._tfrShapesOf(shown), replace: true } }));
            }
        }
        const eGen = this._enrouteGen;
        const req = await this._enrouteRequest().catch(() => null);
        if (req && !this._enrouteBusy && eGen === this._enrouteGen) {
            const { shown, stale, missing } = WxBriefing._mergeNotamBins(req.bins, this._readNotamCache(WxBriefing.ENROUTE_NOTAM_CACHE_KEY), new Set(), now);
            if (stale) {
                this._enrouteNotams = WxBriefing._sortEnrouteNotams(shown);
                this._enrouteNotamStale = stale; this._enrouteNotamMissing = missing; this._enrouteNotamFetchError = null;
                document.dispatchEvent(new CustomEvent('notam:tfrs', { detail: { shapes: this._tfrShapesOf(shown), replace: true } }));
            }
        }
        if (this.visible) this._renderNotamSection();
    }

    async _fetchNotams() {
        const gen = this._notamGen = (this._notamGen || 0) + 1;      // a newer fetch wins (route changed, ↻ twice)
        const stations = this._notamStations();
        if (!stations.length) {
            this._notamBusy = false;
            this._notams = [];
            this._notamFetchError = null; this._notamStale = this._notamMissing = null;
            document.dispatchEvent(new CustomEvent('notam:tfrs-apt', { detail: { shapes: [], replace: true } }));
            this._renderNotamSection();
            return;
        }
        // The saved NOTAMs stay on screen while it refreshes (in flight the
        // refresh can take the 30 s timeout to fail).
        this._notamBusy = true;
        // Its saved NOTAMs on screen while it downloads; else an empty list
        // marked busy ("Fetching…" / "Downloading airport NOTAMs…", never a
        // green NONE). A null placeholder hid the other list's answer.
        if (!this._showSavedWhileDownloading('apt', stations) && !this._notams) this._notams = [];
        this._renderNotamSection();

        let fetched = new Set(), notams = [], err = null;
        try {
            const base = CockpitConfig.notamBase || Settings.workerBase || 'https://www.flywhere.app/api';
            const url  = `${base}/notams?location=${stations.map(WxBriefing._notamLocation).join(',')}`;
            const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
            if (!resp.ok) {
                let errMsg = `NOTAM fetch failed (${resp.status})`;
                try { const d = await resp.json(); if (d.error) errMsg = d.error; } catch (_) {}
                throw new Error(errMsg);
            }
            const data = await resp.json();
            // The NOTAM proxy (tools/notam-proxy.py) lists stations the FAA did
            // not answer for. (flywhere's route does not: there a station that
            // failed reads as having none -- the tablet uses the proxy.)
            const failed = new Set((Array.isArray(data.failed) ? data.failed : []).map(x => String(x).toUpperCase()));
            fetched = new Set(stations.filter(st => !failed.has(WxBriefing._notamLocation(st))));
            if (!fetched.size) throw new Error(`NOTAMs not fetched for ${stations.join(', ')}`);
            const features = data.features || [];

            const wpGeoMap = new Map();
            for (const wp of this._flightPlan?.waypoints || []) {
                const key = (wp.icao || wp.id || '').toUpperCase();
                if (key && wp.lat != null && wp.lon != null)
                    wpGeoMap.set(key, { lat: wp.lat, lon: wp.lon });
            }
            // A NOTAM whose location is none of the stations goes with the
            // first station that was fetched (not one that failed: lost).
            const fallback = stations.find(st => fetched.has(st));
            const seen = new Set();
            for (const feature of features) {
                const n = feature.properties?.coreNOTAMData?.notam || {};
                const key = WxBriefing._notamKey(n);
                if (seen.has(key)) continue;
                seen.add(key);
                // n.location is the 3-letter FAA id (e.g. LKR); map back to ICAO
                const nLoc = (n.location || '').toUpperCase();
                const loc = stations.find(s => s === nLoc || s === 'K' + nLoc) || fallback;
                notams.push(this._parseNotam(feature, loc, wpGeoMap));
            }
        } catch (e) {
            console.error('NOTAM fetch failed:', e);
            err = e; fetched = new Set();
        }
        if (gen !== this._notamGen) return;                          // a newer fetch is running or done
        this._notamBusy = false;

        const now = Date.now();
        const cache = this._readNotamCache(WxBriefing.NOTAM_CACHE_KEY);   // read now: no lost update
        if (fetched.size) {
            for (const st of fetched) cache.bins[st] = { at: now, notams: notams.filter(n => n.airport === st) };
            this._writeNotamCache(WxBriefing.NOTAM_CACHE_KEY, cache);
            // Complete: fresh for 15 min. Partial: asked again at the next open.
            if (fetched.size === stations.length) this._notamFetchedAt = now;
        }
        this._notamFetchError = err ? err.message : null;

        const { shown, stale, missing } = WxBriefing._mergeNotamBins(stations, cache, fetched, now);
        this._notams = this._sortAirportNotams(shown, stations);
        this._notamStale = stale;
        this._notamMissing = missing;

        // The map's airport TFRs: these (fresh or saved). Nothing at all to go
        // on (offline, nothing saved): left as they are.
        if (fetched.size || stale) {
            document.dispatchEvent(new CustomEvent('notam:tfrs-apt', { detail: { shapes: this._tfrShapesOf(shown), replace: true } }));
        }

        this._renderAgeGroup();
        this._renderNotamSection();
    }

    async _fetchEnrouteNotams() {
        const gen = this._enrouteGen = (this._enrouteGen || 0) + 1;
        this._enrouteBusy = true;           // before the route lookup: not "NONE" while it runs
        if (!this._enrouteNotams) this._enrouteNotams = [];
        let req;
        try {
            req = await this._enrouteRequest();
        } catch (e) {
            // A failed route lookup: an error, the busy line cleared, the map's
            // TFRs left (2026-10-19; "no route" below clears them).
            if (gen !== this._enrouteGen) return;
            this._enrouteBusy = false;
            this._enrouteNotamFetchError = e?.message || String(e);
            this._renderNotamSection();
            return;
        }
        if (gen !== this._enrouteGen) return;
        if (!req) {
            this._enrouteBusy = false;
            this._enrouteNotams = [];
            this._enrouteNotamFetchError = null; this._enrouteNotamStale = this._enrouteNotamMissing = null;
            document.dispatchEvent(new CustomEvent('notam:tfrs', { detail: { shapes: [], replace: true } }));
            this._renderNotamSection();
            return;
        }
        const { requested, bins } = req;
        this._showSavedWhileDownloading('enr', bins);
        this._renderNotamSection();

        let fetched = new Set(), notams = [], err = null;
        try {
            const base = CockpitConfig.notamBase || Settings.workerBase || 'https://www.flywhere.app/api';
            const resp = await fetch(`${base}/notams?location=${requested.join(',')}`, { signal: AbortSignal.timeout(30000) });
            if (!resp.ok) {
                let errMsg = `En-route NOTAM fetch failed (${resp.status})`;
                try { const d = await resp.json(); if (d.error) errMsg = d.error; } catch (_) {}
                throw new Error(errMsg);
            }
            const data = await resp.json();
            const failed = new Set((Array.isArray(data.failed) ? data.failed : []).map(WxBriefing._enrouteBin));
            fetched = new Set(bins.filter(b => !failed.has(b)));
            if (!fetched.size) throw new Error(`En-route NOTAMs not fetched for ${requested.join(', ')}`);
            const features = data.features || [];

            const seen = new Set();
            for (const feature of features) {
                const n = feature.properties?.coreNOTAMData?.notam || {};
                const key = WxBriefing._notamKey(n);
                if (seen.has(key)) continue;
                seen.add(key);

                // Skip cancellations — they remove a restriction, not add one
                if (n.type === 'C' || /\bNOTAMC\b/.test(n.text || '')) continue;

                // n.text is the plain prose field; simpleText can include ICAO-format headers
                const translations = feature.properties?.coreNOTAMData?.notamTranslation || [];
                const localFmt = translations.find(t => t.type === 'LOCAL_FORMAT');
                const raw = n.text || localFmt?.simpleText || '';

                if (!this._isEnrouteRelevant(raw)) continue;

                const enrType = this._classifyEnrouteNotam(raw);
                const geo = enrType === 'TFR'
                    ? (this._parseTfrGeometry(raw)?.center ?? null)
                    : this._parseCoordFromText(raw);

                notams.push({
                    airport: n.location || '',
                    type: enrType,
                    summary: this._summarizeEnrouteNotam(raw),
                    raw,
                    validFrom: n.effectiveStart || null,
                    validTo:   n.effectiveEnd   || null,
                    isEnroute: true,
                    geo,
                });
            }
        } catch (e) {
            console.error('En-route NOTAM fetch failed:', e);
            err = e; fetched = new Set();
        }
        if (gen !== this._enrouteGen) return;
        this._enrouteBusy = false;

        const now = Date.now();
        const cache = this._readNotamCache(WxBriefing.ENROUTE_NOTAM_CACHE_KEY);
        if (fetched.size) {
            // Each NOTAM in its location's bin; one from a location not asked
            // for (the national ZZZ query returns others') in ZZZ's -- or the
            // first fetched bin if ZZZ was not.
            const spare = fetched.has('ZZZ') ? 'ZZZ' : [...fetched][0];
            const binOf = (n) => { const b = WxBriefing._enrouteBin(n.airport); return fetched.has(b) ? b : spare; };
            for (const b of fetched) cache.bins[b] = { at: now, notams: notams.filter(n => binOf(n) === b) };
            this._writeNotamCache(WxBriefing.ENROUTE_NOTAM_CACHE_KEY, cache);
            if (fetched.size === bins.length) this._enrouteNotamFetchedAt = now;
        }
        this._enrouteNotamFetchError = err ? err.message : null;

        const { shown, stale, missing } = WxBriefing._mergeNotamBins(bins, cache, fetched, now);
        this._enrouteNotams = WxBriefing._sortEnrouteNotams(shown);
        this._enrouteNotamStale = stale;
        this._enrouteNotamMissing = missing;

        // The map's en-route TFRs: these (fresh or saved). A failed refresh
        // with nothing saved leaves them: it cleared every NOTAM TFR on the
        // map -- in flight, opening WX Briefing wiped them (2026-10-19).
        if (fetched.size || stale) {
            document.dispatchEvent(new CustomEvent('notam:tfrs', { detail: { shapes: this._tfrShapesOf(shown), replace: true } }));
        }

        this._renderNotamSection();
    }

    _nearestArtccs(lat, lon, count = 2) {
        const table = [
            { id: 'KZAB', lat: 34.0, lon: -106.5 }, { id: 'KZAU', lat: 41.8, lon: -88.3  },
            { id: 'KZBW', lat: 42.8, lon: -71.7  }, { id: 'KZDC', lat: 38.9, lon: -77.5  },
            { id: 'KZDV', lat: 39.9, lon: -104.7 }, { id: 'KZFW', lat: 32.8, lon: -97.2  },
            { id: 'KZHU', lat: 30.1, lon: -95.4  }, { id: 'KZID', lat: 39.7, lon: -86.3  },
            { id: 'KZJX', lat: 30.5, lon: -82.2  }, { id: 'KZKC', lat: 38.9, lon: -94.7  },
            { id: 'KZLA', lat: 34.0, lon: -117.0 }, { id: 'KZLC', lat: 40.8, lon: -111.9 },
            { id: 'KZMA', lat: 25.8, lon: -80.3  }, { id: 'KZME', lat: 32.3, lon: -90.1  },
            { id: 'KZMP', lat: 44.9, lon: -93.2  }, { id: 'KZNY', lat: 40.6, lon: -73.8  },
            { id: 'KZOA', lat: 37.6, lon: -121.9 }, { id: 'KZOB', lat: 41.1, lon: -82.0  },
            { id: 'KZSE', lat: 47.5, lon: -122.3 }, { id: 'KZTL', lat: 33.6, lon: -84.6  },
        ];
        const cosLat = Math.cos(lat * Math.PI / 180);
        return table
            .map(a => ({ id: a.id, d: (a.lat - lat) ** 2 + ((a.lon - lon) * cosLat) ** 2 }))
            .sort((a, b) => a.d - b.d)
            .slice(0, count)
            .map(a => a.id);
    }

    /**
     * Every area of a TFR NOTAM: "WI AN AREA DEFINED AS 30NM RADIUS OF
     * 351247N0805705W ..." (a circle) or "... AS 334903N0791434W TO ... TO
     * POINT OF ORIGIN" (a polygon), coordinates with or without seconds. Each
     * area is its own shape -- the text holds several; joining their
     * coordinates drew Charlotte / Rock Hill's four rings as one line.
     * Text without that phrase: the old single-shape parse.
     */
    _parseTfrGeometries(raw) {
        const text = String(raw || '');
        const parts = text.split(/\bWI(?:THIN)?\s+AN\s+AREA\s+DEFINED\s+AS\b/i).slice(1);
        if (!parts.length) {
            const one = this._parseTfrGeometryText(text);
            return one ? [one] : [];
        }
        const coordRe = /(?<!\d)(\d{4}(?:\d{2})?)([NS])\s*\/?\s*(\d{5}(?:\d{2})?)([EW])/gi;
        const toDeg = (d, isLon) => {
            const dd = isLon ? 3 : 2;
            const deg = parseInt(d.slice(0, dd), 10), min = parseInt(d.slice(dd, dd + 2), 10);
            const sec = d.length > dd + 2 ? parseInt(d.slice(dd + 2, dd + 4), 10) : 0;
            return deg + min / 60 + sec / 3600;
        };
        const coordOf = (m) => {
            let lat = toDeg(m[1], false), lon = toDeg(m[3], true);
            if (m[2].toUpperCase() === 'S') lat = -lat;
            if (m[4].toUpperCase() === 'W') lon = -lon;
            return (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) ? [lat, lon] : null;
        };
        const out = [];
        for (const part of parts) {
            // The area's own definition: up to the altitudes/times that follow it
            const def = part.split(/\b(?:SFC|SURFACE|FL\d{3}|\d{3,5}\s*FT|EFFECTIVE|STNR|EXCEPT)\b/i)[0];
            const circle = def.match(/^\s*(\d+(?:\.\d+)?)\s*NM\s+RADIUS\s+OF\s+/i);
            coordRe.lastIndex = 0;
            const coords = [];
            let m;
            while ((m = coordRe.exec(def)) !== null) { const c = coordOf(m); if (c) coords.push(c); }
            if (circle && coords.length) {
                const [lat, lon] = coords[0];
                out.push({ lat, lon, radiusNm: parseFloat(circle[1]), center: { lat, lon } });
            } else if (coords.length >= 3) {
                const clat = coords.reduce((a, p) => a + p[0], 0) / coords.length;
                const clon = coords.reduce((a, p) => a + p[1], 0) / coords.length;
                out.push({ points: coords, center: { lat: clat, lon: clon } });
            }
        }
        if (out.length) return out;
        // Wording the per-area reading doesn't know: the whole-text reading, as
        // before (review 2026-10-29: it returned nothing, a regression).
        const one = this._parseTfrGeometryText(text);
        return one ? [one] : [];
    }

    _parseTfrGeometry(raw) {
        if (/\bWI(?:THIN)?\s+AN\s+AREA\s+DEFINED\s+AS\b/i.test(String(raw || ''))) {
            const all = this._parseTfrGeometries(raw);
            if (all.length) return all[0];
        }
        return this._parseTfrGeometryText(raw);
    }

    /** The whole text as one shape (the reading before per-area parsing). */
    _parseTfrGeometryText(raw) {
        const pts = [];

        const pat1 = /(\d{2})(\d{2})(N|S)\s*\/?(\d{2,3})(\d{2})(W|E)/gi;
        let m;
        while ((m = pat1.exec(raw)) !== null) {
            let lat = parseInt(m[1], 10) + parseInt(m[2], 10) / 60;
            if (m[3].toUpperCase() === 'S') lat = -lat;
            let lon = parseInt(m[4], 10) + parseInt(m[5], 10) / 60;
            if (m[6].toUpperCase() === 'W') lon = -lon;
            pts.push([lat, lon]);
        }

        if (!pts.length) {
            const pat2 = /(\d{2})(\d{2})(\d{2})(N|S)\s*\/?(\d{2,3})(\d{2})(\d{2})(W|E)/gi;
            while ((m = pat2.exec(raw)) !== null) {
                let lat = parseInt(m[1], 10) + parseInt(m[2], 10) / 60 + parseInt(m[3], 10) / 3600;
                if (m[4].toUpperCase() === 'S') lat = -lat;
                let lon = parseInt(m[5], 10) + parseInt(m[6], 10) / 60 + parseInt(m[7], 10) / 3600;
                if (m[8].toUpperCase() === 'W') lon = -lon;
                pts.push([lat, lon]);
            }
        }

        if (pts.length >= 3) {
            const clat = pts.reduce((s, p) => s + p[0], 0) / pts.length;
            const clon = pts.reduce((s, p) => s + p[1], 0) / pts.length;
            return { points: pts, center: { lat: clat, lon: clon } };
        }

        const circlePats = [
            /WITHIN\s+A\s+(\d+(?:\.\d+)?)\s*NM\s+RADIUS\s+OF\s+(\d{2})(\d{2})(N|S)\s*[\/]?\s*(\d{2,3})(\d{2})(W|E)/i,
            /WITHIN\s+(\d+(?:\.\d+)?)\s*NM\s+(?:RADIUS\s+)?OF\s+(\d{2})(\d{2})(N|S)\s*[\/]?\s*(\d{2,3})(\d{2})(W|E)/i,
            /(\d+(?:\.\d+)?)-NM\s+RADIUS.*?(\d{2})(\d{2})(N|S)\s*[\/]?\s*(\d{2,3})(\d{2})(W|E)/i,
            /(\d+(?:\.\d+)?)\s*NM\s+RADIUS\s+OF\s+(\d{2})(\d{2})(N|S)\s*[\/]?\s*(\d{2,3})(\d{2})(W|E)/i,
        ];
        for (const pat of circlePats) {
            const c = raw.match(pat);
            if (c) {
                const radiusNm = parseFloat(c[1]);
                let lat = parseInt(c[2], 10) + parseInt(c[3], 10) / 60;
                const latDir = c[4];
                let lon = parseInt(c[5], 10) + parseInt(c[6], 10) / 60;
                const lonDir = c[7];
                if (latDir.toUpperCase() === 'S') lat = -lat;
                if (lonDir.toUpperCase() === 'W') lon = -lon;
                return { lat, lon, radiusNm, center: { lat, lon } };
            }
        }

        return null;
    }

    _parseCoordFromText(raw) {
        const m = (raw || '').match(/(\d{2})(\d{2})(N|S)\s*\/?(\d{2,3})(\d{2})(W|E)/i);
        if (!m) return null;
        let lat = parseInt(m[1], 10) + parseInt(m[2], 10) / 60;
        if (m[3].toUpperCase() === 'S') lat = -lat;
        let lon = parseInt(m[4], 10) + parseInt(m[5], 10) / 60;
        if (m[6].toUpperCase() === 'W') lon = -lon;
        return { lat, lon };
    }

    _isEnrouteRelevant(raw) {
        const r = raw.toUpperCase();
        return /\bTFR\b|TEMPORARY FLIGHT RESTRICTION/.test(r) ||
               /\bUAS\b|\bDRONE\b/.test(r) ||
               /\bLASER\b/.test(r) ||
               / P-\d+|\bPROHIBITED AREA\b/.test(r) ||
               / R-\d+|\bRESTRICTED AREA\b/.test(r) ||
               /\bMOA\b/.test(r) ||
               /\bWARNING AREA\b| W-\d+/.test(r) ||
               /\bATCAA\b/.test(r) ||
               /\bFIS-?B\b|\bNBCAP\b/.test(r) ||
               /\bGPS\s+(INTERFERENCE|UNRELIABLE|UNREL|OUTAGE)\b/.test(r) ||
               /\bMEA\b|\bMOCA\b|\bMINIMUM EN.?ROUTE\b/.test(r);
    }

    _classifyEnrouteNotam(raw) {
        const r = raw.toUpperCase();
        if (/\bTFR\b|TEMPORARY FLIGHT RESTRICTION/.test(r)) return 'TFR';
        if (/ P-\d+|\bPROHIBITED AREA\b/.test(r)) return 'RESTR';
        if (/ R-\d+|\bRESTRICTED AREA\b/.test(r)) return 'RESTR';
        if (/\bMOA\b/.test(r)) return 'MOA';
        if (/\bWARNING AREA\b| W-\d+/.test(r)) return 'WARN';
        if (/\bATCAA\b/.test(r)) return 'ATCAA';
        if (/\bUAS\b|\bDRONE\b/.test(r)) return 'UAS';
        if (/\bLASER\b/.test(r)) return 'LASER';
        if (/\bFIS-?B\b|\bNBCAP\b/.test(r)) return 'FISB';
        if (/\bGPS\s+(INTERFERENCE|UNRELIABLE|UNREL|OUTAGE)\b/.test(r)) return 'GPS';
        if (/\bMEA\b|\bMOCA\b|\bMINIMUM EN.?ROUTE\b/.test(r)) return 'MEA';
        return 'SUA';
    }

    _summarizeEnrouteNotam(raw) {
        // Strip leading "XX.." state prefix (e.g. "GA..AIRSPACE" → "AIRSPACE")
        return (raw || '').trim()
            .replace(/^[A-Z]{2}\.\./i, '')
            .replace(/\s+/g, ' ')
            .slice(0, 120);
    }

    _parseNotam(feature, airport, wpGeoMap = new Map()) {
        const n = feature.properties?.coreNOTAMData?.notam || {};
        const translations = feature.properties?.coreNOTAMData?.notamTranslation || [];
        const localFmt = translations.find(t => t.type === 'LOCAL_FORMAT');
        const raw = localFmt?.simpleText || localFmt?.domestic_message || n.text || '';
        const type = this._classifyByQcode(n.selectionCode) || this._classifyNotam(raw);
        const summary = this._summarizeNotam(raw);
        const geo = wpGeoMap.get(airport.toUpperCase()) ?? null;
        return { airport, type, summary, raw, validFrom: n.effectiveStart || null, validTo: n.effectiveEnd || null, geo };
    }

    _classifyByQcode(q) {
        if (!q) return null;
        q = q.toUpperCase();
        if (q.startsWith('QMR')) return 'RWY';
        if (q.startsWith('QPI') || q.startsWith('QIL') || q.startsWith('QIC') || q.startsWith('QAL'))
            return 'APCH';
        if (q.startsWith('QNV')) return 'NAVAID';
        if (q.startsWith('QOL')) return 'OBST_LGT';
        if (q.startsWith('QOB')) return 'OBST';
        if (q.startsWith('QTW')) return 'TWY';
        if (q.startsWith('QFA') || q.startsWith('QAP')) return 'AD';
        return null;
    }

    _classifyNotam(raw) {
        const r = raw.toUpperCase();
        if (/\bTFR\b|TEMPORARY FLIGHT RESTRICTION/.test(r)) return 'TFR';
        if (/\bRWY\b/.test(r)) return 'RWY';
        if (/\bMDA\b|\bDA\s+\d{3}|\bDECISION ALTITUDE\b|\bMINIMUMS\b|\bINSTRUMENT APPROACH\b|\bILS CAT\b/.test(r))
            return 'APCH';
        if (/\bNAVAID\b|\bILS\b|\bVOR\b|\bNDB\b|\bLOC\b|\bPAPI\b|\bVASI\b/.test(r)) return 'NAVAID';
        if (/\bOBST\b|CRANE|TOWER|ANTENNA/.test(r)) return 'OBST';
        if (/\bTWY\b/.test(r)) return 'TWY';
        if (/\bAD\b|\bAPRON\b|\bRAMP\b/.test(r)) return 'AD';
        return 'SVC';
    }

    _summarizeNotam(raw) {
        // First line is "!TYPE NUM ICAO SUBJECT AIRPORT_NAME, STATE." — skip it
        const lines = raw.trim().split('\n').map(l => l.trim()).filter(Boolean);
        const content = lines.length > 1 ? lines.slice(1).join(' ') : lines[0] || '';
        return content.slice(0, 120);
    }

    // ── Planning Summary section ──────────────────────────────────────────────

    _buildPlanningNarrative(stations, day) {
        if (!this._mosData) return null;

        const dep  = stations[0];
        const dest = stations[stations.length - 1];
        const mids = stations.slice(1, -1).slice(0, 2);
        const key  = [dep, ...mids, dest];

        const fmtH = d => d.toLocaleTimeString([], { hour: 'numeric', hour12: true });
        const fmtDay = d => {
            const now = new Date();
            if (this._isSameDay(d, now)) return 'Today';
            const tomorrow = new Date(now); tomorrow.setUTCDate(now.getUTCDate() + 1);
            if (this._isSameDay(d, tomorrow)) return 'Tomorrow';
            return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
        };

        const rows = [];
        let latestClearTime = null;

        for (const icao of key) {
            const sd = this._mosData.stations?.[icao];
            if (!sd) { rows.push({ icao, text: 'No MOS data', ok: null }); continue; }

            const worst = this._worstCatForDay(sd, day);
            if (!worst) { rows.push({ icao, text: 'No forecast', ok: null }); continue; }

            if (worst === 'VFR') {
                rows.push({ icao, text: 'VFR all day', ok: true });
            } else {
                const note  = this._buildMosSummaryNote(icao, day);
                const clear = this._findFirstVfrTime(icao, day);
                if (clear && (!latestClearTime || clear > latestClearTime)) latestClearTime = clear;
                const suffix = clear ? ` Clears ${fmtH(clear)}.` : ' No clear period.';
                const ok = worst === 'MVFR' ? 'warn' : false;
                rows.push({ icao, text: (note || worst) + suffix, ok });
            }
        }

        const warnings = [];
        if (this._airmets?.length) {
            const filtered = this._filterAdvisoriesForRoute(this._airmets);
            if (filtered.length) warnings.push(`${filtered.length} AIRMET${filtered.length > 1 ? 's' : ''} on route`);
        }

        const allVfr = rows.every(r => r.ok === true);
        let rec;
        if (allVfr) {
            rec = `${fmtDay(day)}: Route looks clear. Depart at your convenience.`;
        } else if (latestClearTime) {
            rec = `${fmtDay(day)}: Plan departure after ${fmtH(latestClearTime)} for VFR along the full route.`;
        } else {
            rec = `${fmtDay(day)}: IMC forecast along the route. Consider filing IFR or alternate date.`;
        }

        return { rows, warnings, rec, dayLabel: fmtDay(day) };
    }

    _renderPlanningSection() {
        const sec = this._section('wx-planning-section');
        if (!sec) return;

        const stations = this._getStationList();
        if (!stations.length) { sec.innerHTML = ''; return; }

        const dep  = stations[0];
        const dest = stations[stations.length - 1];
        const mid  = stations.slice(1, -1);

        const hdr = document.createElement('div');
        hdr.className = 'wx-rhs-hdr wx-planning-hdr';
        hdr.innerHTML = `
            <span class="wx-rhs-title wx-planning-title">PLANNING SUMMARY</span>
            <span class="wx-rhs-chevron open">›</span>
        `;
        const body = document.createElement('div');
        body.className = 'wx-rhs-body open';
        hdr.addEventListener('click', () => {
            hdr.querySelector('.wx-rhs-chevron')?.classList.toggle('open');
            body.classList.toggle('open');
        });

        const inner = document.createElement('div');
        inner.className = 'wx-planning-body';

        let routeStr = `${dep} → ${dest}`;
        if (mid.length) routeStr += ` via ${mid.join(', ')}`;
        let html = `<div class="wx-planning-route">${routeStr}</div>`;

        // Use best flying day if MOS available, else today
        const today = new Date(); today.setUTCHours(0, 0, 0, 0);
        const bestDay = this._mosData ? this._findBestDay(stations) : null;
        const targetDay = bestDay ? bestDay.date : today;

        const narrative = this._buildPlanningNarrative(stations, targetDay);

        if (narrative) {
            for (const row of narrative.rows) {
                const isOk   = row.ok === true;
                const isWarn = row.ok === 'warn';
                const isBad  = row.ok === false;
                const icon   = isOk ? '✅' : (isWarn ? '⚠' : (isBad ? '🚫' : ''));
                const cls    = isOk ? 'wx-planning-leg ok' : isWarn ? 'wx-planning-leg warn' : isBad ? 'wx-planning-leg bad' : 'wx-planning-leg';
                html += `<div class="${cls}">
                    <span class="wx-planning-icao">${row.icao}</span>
                    <span class="wx-planning-text">${icon ? icon + ' ' : ''}${this._escHtml(row.text)}</span>
                </div>`;
            }

            if (narrative.warnings.length) {
                html += `<div class="wx-planning-warn">⚠ ${narrative.warnings.join(' · ')}</div>`;
            }

            html += `<div class="wx-planning-rec">${this._escHtml(narrative.rec)}</div>`;
        } else {
            // MOS not yet loaded — show badge grid as fallback
            const now = new Date();
            const tomorrow = new Date(now); tomorrow.setUTCDate(now.getUTCDate() + 1);
            const fmtCat = cat => cat
                ? `<span class="wx-cat-badge wx-cat-${WxBriefing._catClass(cat)}">&nbsp;${this._escHtml(cat)}&nbsp;</span>`
                : '<span style="color:#888">—</span>';
            for (const icao of [dep, ...mid.slice(0, 2), dest]) {
                const sd = this._mosData?.stations?.[icao];
                if (!sd) continue;
                const todayCat = this._worstCatForDay(sd, now);
                const tmrwCat  = this._worstCatForDay(sd, tomorrow);
                if (!todayCat && !tmrwCat) continue;
                html += `<div class="wx-planning-row">
                    <b>${icao}</b> &nbsp;
                    Today: ${fmtCat(todayCat)} &nbsp;
                    Tomorrow: ${fmtCat(tmrwCat)}
                </div>`;
            }
            html += `<div class="wx-planning-row" style="color:#888;font-style:italic">Fetching forecast…</div>`;
        }

        inner.innerHTML = html;
        body.appendChild(inner);
        sec.innerHTML = '';
        sec.appendChild(hdr);
        sec.appendChild(body);
    }

    // ── AFD fetch ─────────────────────────────────────────────────────────────

    async _fetchAfds() {
        this._afds = null;
        this._renderAfdSection();
        try {
            const coords = await this._getRouteCoords();
            const keyCoords = coords;

            // Map cwa → { cwa: 'KXXX', name: 'Office Name NWS', airports: [] }
            const officeMap = new Map();
            for (const c of keyCoords) {
                try {
                    const ptResp = await fetch(`https://api.weather.gov/points/${c.lat.toFixed(4)},${c.lon.toFixed(4)}`,
                        { signal: AbortSignal.timeout(8000) });
                    if (!ptResp.ok) continue;
                    const pt = await ptResp.json();
                    const cwa = pt?.properties?.cwa;
                    if (!cwa) continue;
                    if (!officeMap.has(cwa)) {
                        // Fetch actual NWS office name (e.g. "Greenville-Spartanburg NWS")
                        let officeName = cwa;
                        try {
                            const offResp = await fetch(`https://api.weather.gov/offices/${cwa}`,
                                { signal: AbortSignal.timeout(6000) });
                            if (offResp.ok) {
                                const offData = await offResp.json();
                                // "National Weather Service Greenville-Spartanburg SC" → "Greenville-Spartanburg"
                                officeName = (offData.name || '')
                                    .replace(/^National Weather Service\s*/i, '')
                                    .replace(/\s+[A-Z]{2}$/, '');
                            }
                        } catch (_) {}
                        officeMap.set(cwa, {
                            cwa: `K${cwa}`,
                            name: officeName ? `${officeName} NWS` : cwa,
                            airports: [],
                        });
                    }
                    if (c.icao) officeMap.get(cwa).airports.push(c.icao);
                } catch (_) {}
            }

            if (!officeMap.size) throw new Error('No NWS offices found for route');

            const afds = [];
            for (const ep of officeMap.values()) {
                const displayName = ep.name +
                    (ep.airports.length ? ` — covers ${ep.airports.join('/')}` : '');
                try {
                    const pResp = await fetch(`https://api.weather.gov/products?type=AFD&office=${ep.cwa}&limit=1`,
                        { signal: AbortSignal.timeout(8000) });
                    if (!pResp.ok) continue;
                    const pData = await pResp.json();
                    const items = pData['@graph'] || [];
                    if (!items.length) continue;
                    const item = items[0];
                    const tResp = await fetch(item['@id'], { signal: AbortSignal.timeout(8000) });
                    if (!tResp.ok) continue;
                    const tData = await tResp.json();
                    afds.push({
                        office: ep.cwa,
                        name: displayName,
                        issued: item.issuanceTime || null,
                        text: tData.productText || item.productText || '',
                    });
                } catch (_) {}
            }

            this._afds = afds;
            this._afdFetchedAt = Date.now();
            try {
                localStorage.setItem('flytab_afd_cache', JSON.stringify({ fetched_at: Date.now(), data: afds }));
            } catch (_) {}
        } catch (err) {
            console.error('AFD fetch failed:', err);
            try {
                const raw = localStorage.getItem('flytab_afd_cache');
                if (raw) {
                    const cache = JSON.parse(raw);
                    if (Date.now() - cache.fetched_at < 4 * 3600000) {
                        this._afds = cache.data || [];
                    } else { this._afds = []; }
                } else { this._afds = []; }
            } catch (_) { this._afds = []; }
        }
        this._renderAfdSection();
    }
}
