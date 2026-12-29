/**
 * FlyTab — radio call wording: tower, ground, approach / flight following.
 *
 * Pure logic, no DOM and no network (usable in flight). The panel is
 * cockpit/radio-call-view.js.
 *
 * Wording follows the FAA AIM chapter 4:
 *  - 4-2-3  who you call, who you are, where you are, what you want
 *  - 4-2-4  "Experimental" on the first call only; full call sign until ATC shortens it
 *  - 4-2-8  figures: separate digits, "niner", "point"
 *  - 4-2-9  altitudes: "two thousand five hundred", "flight level one niner zero"
 *  - 4-3-18 taxi request: call sign, location, VFR/IFR, first intended landing
 *  - 4-1-18 approach: position, altitude, destination, request
 *
 * FACILITY NAMES ARE NOT IN THE NASR BUNDLE. controlling_freq.facility_name is the
 * airport's name plus a suffix ("CHARLOTTE/DOUGLAS INTL APP"), which nobody says on
 * the radio. RadioCalls derives a name (city, or the airport's name when several
 * towered airports share the city), always marked verified:false until the pilot
 * saves one (RadioNames).
 */
const RadioSpeech = {
    DIGITS: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'niner'],
    LETTERS: {
        A: 'Alfa', B: 'Bravo', C: 'Charlie', D: 'Delta', E: 'Echo', F: 'Foxtrot', G: 'Golf', H: 'Hotel',
        I: 'India', J: 'Juliett', K: 'Kilo', L: 'Lima', M: 'Mike', N: 'November', O: 'Oscar', P: 'Papa',
        Q: 'Quebec', R: 'Romeo', S: 'Sierra', T: 'Tango', U: 'Uniform', V: 'Victor', W: 'Whiskey',
        X: 'X-ray', Y: 'Yankee', Z: 'Zulu',
    },

    /** "194JT" -> "one niner four Juliett Tango" */
    spell(s) {
        return [...String(s ?? '').toUpperCase()]
            .map((c) => (/\d/.test(c) ? RadioSpeech.DIGITS[+c] : RadioSpeech.LETTERS[c]))
            .filter(Boolean).join(' ');
    },

    /** Type name: letters stay together, digits are spoken. "RV9" -> "RV niner" */
    typeName(s) {
        return (String(s ?? '').match(/[A-Za-z]+|\d/g) || [])
            .map((p) => (/\d/.test(p) ? RadioSpeech.DIGITS[+p] : p)).join(' ');
    },

    /** Feet, rounded to 100. 2480 -> { words: 'two thousand five hundred', short: '2,500' }; null if unusable */
    altitude(ft) {
        if (!Number.isFinite(ft)) return null;
        const a = Math.round(ft / 100) * 100;
        if (a <= 0) return null;
        if (a >= 18000) {
            const fl = String(a / 100);
            return { words: `flight level ${RadioSpeech.spell(fl)}`, short: `FL${fl}` };
        }
        const th = Math.floor(a / 1000), hu = (a % 1000) / 100;
        const words = [th ? `${RadioSpeech.spell(th)} thousand` : '', hu ? `${RadioSpeech.DIGITS[hu]} hundred` : '']
            .filter(Boolean).join(' ');
        return { words, short: a.toLocaleString('en-US') };
    },

    /** "02" -> "two"; "18L" -> "one eight left" (US: no leading zero) */
    runway(id) {
        const m = /^0?(\d{1,2})([LRC]?)$/.exec(String(id ?? '').toUpperCase());
        if (!m) return null;
        const side = { L: ' left', R: ' right', C: ' center' }[m[2]] || '';
        return { words: RadioSpeech.spell(m[1]) + side, short: m[1] + m[2] };
    },
};

/** Facility names the pilot has corrected or confirmed, on this tablet. */
class RadioNames {
    static KEY = 'flytab_radio_names';

    static _all() {
        try {
            const o = JSON.parse(localStorage.getItem(RadioNames.KEY) || '{}');
            return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
        } catch { return {}; }
    }

    static get(key) {
        const v = RadioNames._all()[key];
        return typeof v === 'string' && v ? v : null;
    }

    /** Empty name -> back to the derived one. Returns false when it could not be stored. */
    static set(key, name) {
        const all = RadioNames._all();
        const n = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
        if (n) all[key] = n; else delete all[key];
        try { localStorage.setItem(RadioNames.KEY, JSON.stringify(all)); return true; } catch { return false; }
    }
}

const RadioCalls = {
    TYPES: [
        { id: 'gnd_taxi', label: 'Ground — taxi out', who: 'gnd', first: true, slots: ['loc', 'atis', 'dir'] },
        { id: 'twr_ready', label: 'Tower — ready for departure', who: 'twr', first: true, slots: ['rwy', 'dir'] },
        { id: 'twr_inbound', label: 'Tower — inbound', who: 'twr', first: true, slots: ['atis', 'intent'] },
        { id: 'gnd_clear', label: 'Ground — clear of runway', who: 'gnd', first: false, slots: ['rwy', 'twy', 'park'] },
        { id: 'app_ff', label: 'Approach — flight following', who: 'app', first: true, slots: [] },
        { id: 'app_inbound', label: 'Approach — inbound to land', who: 'app', first: true, slots: ['atis'] },
        { id: 'app_checkin', label: 'Approach — check in after handoff', who: 'app', first: true, slots: ['target'] },
        { id: 'app_cancel', label: 'Approach — cancel flight following', who: 'app', first: false, slots: [] },
    ],
    INTENTS: ['full stop', 'touch and go', 'the option', 'low approach'],
    DIRS: ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'],
    LOCATIONS: ['the ramp', 'the terminal ramp', 'the FBO', 'the hangars', 'the fuel pumps'],

    GROUND_MAX_KT: 35,
    AT_AIRPORT_NM: 2,
    TOWER_CALL_NM: 15,        // AIM 4-3-2: about 15 miles out
    APPROACH_CALL_NM: 25,     // AIM 4-1-18
    APP_SEARCH_NM: 60,

    type(id) { return RadioCalls.TYPES.find((t) => t.id === id) || null; },

    // ---------- geometry ----------
    distNm(lat1, lon1, lat2, lon2) {
        const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
        return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
    },

    trueBearing(lat1, lon1, lat2, lon2) {
        const r = Math.PI / 180, dLon = (lon2 - lon1) * r;
        const y = Math.sin(dLon) * Math.cos(lat2 * r);
        const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos(dLon);
        return (Math.atan2(y, x) / r + 360) % 360;
    },

    /** The aircraft seen from the airport: { nm, mag (0-360, magnetic), dir } */
    relativeTo(apt, pos) {
        const t = RadioCalls.trueBearing(apt.lat, apt.lon, pos.lat, pos.lon);
        const decl = typeof MagVar !== 'undefined' ? MagVar.declination(apt.lat, apt.lon) : 0;
        const mag = (t - decl + 360) % 360;
        return { nm: RadioCalls.distNm(apt.lat, apt.lon, pos.lat, pos.lon), mag, dir: RadioCalls.DIRS[Math.round(mag / 45) % 8] };
    },

    // ---------- facilities ----------
    freqs(apt, type) { return (apt?.frequencies || []).filter((f) => f.type === type && f.freq); },
    isTowered(apt) { return !!apt?.tower && RadioCalls.freqs(apt, 'twr').length > 0; },

    /** Runway ends a fixed-wing pilot can be given, "02", "18L"; no helipads or water lanes. */
    runwayEnds(apt) {
        const out = [];
        for (const r of apt?.runways || []) {
            for (const e of String(r.id || '').split('/')) if (/^\d{1,2}[LRC]?$/.test(e) && !out.includes(e)) out.push(e);
        }
        return out;
    },

    _cleanName(n) {
        return String(n || '')
            .replace(/\(.*?\)/g, ' ').split('/')[0]
            .replace(/\b(Intl|Rgnl|Muni|Metro|Fld|County|Airport)\b/gi, ' ')
            .replace(/\bExec\b/gi, 'Executive')
            .replace(/\s+/g, ' ').trim();
    },

    _city(apt) { return String(apt?.city || '').replace(/\(.*?\)/g, ' ').split('/')[0].replace(/\s+/g, ' ').trim(); },

    /** Base name for tower and ground at apt: { name, verified, key }. near = airports around it. */
    towerName(apt, near = []) {
        const key = `${apt.icao}:twr`;
        const saved = RadioNames.get(key);
        if (saved) return { name: saved, verified: true, key };
        const shared = near.some((a) => a.icao !== apt.icao && RadioCalls.isTowered(a) && a.city === apt.city && a.state === apt.state);
        const name = (shared && RadioCalls._cleanName(apt.name)) || RadioCalls._city(apt) || RadioCalls._cleanName(apt.name) || apt.icao;
        return { name, verified: false, key };
    },

    /** "On Fss Freq, Ctc Charlotte Apch" -> "Charlotte"; null for a Center or nothing usable */
    approachFromCd(cd) {
        const m = /(?:^|\bCtc\s+)([A-Za-z .'-]+?)\s+Apch\b/i.exec(String(cd || ''));
        return m ? m[1].trim() : null;
    },

    /**
     * The approach control to call from pos: { apt, name, key, verified } or null.
     * apt is the airport that publishes the frequencies. The closest airport's published
     * clearance-delivery contact names the facility that works that area; else the
     * closest airport with approach frequencies. near = [{ apt, nm }] sorted by nm.
     */
    approachFor(near, prefer = null) {
        const has = near.filter((n) => RadioCalls.freqs(n.apt, 'app').length && n.nm <= RadioCalls.APP_SEARCH_NM);
        if (!has.length) return null;
        let pick = prefer && RadioCalls.freqs(prefer, 'app').length ? { apt: prefer } : null;
        if (!pick) {
            const local = near.find((n) => n.nm <= 15 && RadioCalls.approachFromCd(n.apt.cd_facility));
            const cd = local && RadioCalls.approachFromCd(local.apt.cd_facility).toLowerCase();
            pick = (cd && has.find((n) => RadioCalls._city(n.apt).toLowerCase() === cd)) || has[0];
        }
        const key = `${pick.apt.icao}:app`;
        const saved = RadioNames.get(key);
        return { apt: pick.apt, key, name: saved || RadioCalls._city(pick.apt) || pick.apt.icao, verified: !!saved };
    },

    /**
     * NASR sector text -> { from, to, lo, hi } or null when it is anything other than a
     * degree range and / or an altitude band ("WEST", "RWY 18/36", "ON OR NORTH OF V12").
     * Never guessed: null means every frequency is shown.
     */
    parseSector(text) {
        let s = String(text || '').toUpperCase().replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
        if (!s) return null;
        const out = { from: null, to: null, lo: -Infinity, hi: Infinity };
        const deg = /^(\d{3})-(\d{3})(?= |$)/.exec(s);
        if (deg && +deg[1] <= 360 && +deg[2] <= 360) { out.from = +deg[1]; out.to = +deg[2]; s = s.slice(7).trim(); }
        if (!s) return out;
        let m;
        if ((m = /^(\d{3,5})(?: FT)? & BLW$/.exec(s)) || (m = /^BLW (\d{3,5})(?: FT)?$/.exec(s)) || (m = /^SFC TO (\d{3,5}) FT$/.exec(s))) out.hi = +m[1];
        else if ((m = /^ABV (\d{3,5})(?: FT)?$/.exec(s)) || (m = /^(\d{3,5})(?: FT)? & ABV$/.exec(s))) out.lo = +m[1];
        else if ((m = /^(\d{4,5})-(\d{4,5}) FT$/.exec(s))) { out.lo = +m[1]; out.hi = +m[2]; }
        else return null;
        return out;
    },

    /** Frequencies of one type; `pick` only when the published sectors leave exactly one. rel/altFt may be null. */
    frequencyFor(apt, type, rel, altFt) {
        const seen = new Set();
        const all = RadioCalls.freqs(apt, type).filter((f) => {
            const k = `${Number(f.freq)}|${f.sector || ''}`;
            if (seen.has(k)) return false;
            seen.add(k); return true;
        });
        if (all.length === 1 && !all[0].sector) return { pick: all[0], all };
        if (!rel || !Number.isFinite(altFt)) return { pick: null, all };
        const sectored = all.filter((f) => f.sector).map((f) => ({ f, s: RadioCalls.parseSector(f.sector) }));
        if (!sectored.length || sectored.some((x) => !x.s)) return { pick: null, all };
        const b = Math.round(rel.mag) % 360 || 360;
        const hit = sectored.filter(({ s }) => {
            const inDeg = s.from === null || (s.from <= s.to ? b >= s.from && b <= s.to : b >= s.from || b <= s.to);
            return inDeg && altFt >= s.lo && altFt <= s.hi;
        });
        return { pick: hit.length === 1 ? hit[0].f : null, all };
    },

    // ---------- what to call next ----------
    /**
     * s: { onGround, landed, phase, here (airport on the ground), target (towered airport ahead), targetNm }
     * -> call id
     */
    suggest(s) {
        if (s.onGround) {
            if (!RadioCalls.isTowered(s.here)) return 'app_ff';
            if (s.landed) return 'gnd_clear';
            return s.phase === 'runup' || s.phase === 'takeoff' ? 'twr_ready' : 'gnd_taxi';
        }
        if (s.target) {
            const hasApp = RadioCalls.freqs(s.target, 'app').length > 0;
            if (hasApp && s.targetNm <= RadioCalls.APPROACH_CALL_NM && s.targetNm > 8) return 'app_inbound';
            if (s.targetNm <= RadioCalls.TOWER_CALL_NM) return 'twr_inbound';
        }
        return 'app_ff';
    },

    /** Position-derived state for suggest() and build(). near = [{ apt, nm }] sorted; dest = airport or null. */
    situate({ pos, near, dest, groundSpeed, course, altFt, landed, phase }) {
        const first = near[0] || null;
        const onGround = !!first && first.nm <= RadioCalls.AT_AIRPORT_NM
            && Number.isFinite(groundSpeed) && groundSpeed < RadioCalls.GROUND_MAX_KT
            && !(Number.isFinite(altFt) && Number.isFinite(first.apt.elev_ft) && altFt - first.apt.elev_ft > 500);
        const here = onGround ? first.apt : null;
        let target = null, targetNm = null;
        if (!onGround && pos) {
            if (dest && RadioCalls.isTowered(dest)) {
                const nm = RadioCalls.distNm(pos.lat, pos.lon, dest.lat, dest.lon);
                if (nm <= RadioCalls.APPROACH_CALL_NM) { target = dest; targetNm = nm; }
            } else if (!dest) {
                // No route: the closest towered airport the aircraft is flying toward.
                const t = near.find((n) => RadioCalls.isTowered(n.apt) && n.nm <= RadioCalls.TOWER_CALL_NM
                    && Number.isFinite(course)
                    && Math.abs(((RadioCalls.trueBearing(pos.lat, pos.lon, n.apt.lat, n.apt.lon) - course + 540) % 360) - 180) <= 45);
                if (t) { target = t.apt; targetNm = t.nm; }
            }
        }
        return { pos, near, dest, onGround, here, target, targetNm, altFt, landed: !!landed, phase };
    },

    // ---------- wording ----------
    /** cfg: { tail, type, sayExperimental, sayNovember } */
    callsign(cfg, first) {
        const reg = String(cfg.tail || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^N(?=\d)/, '');
        const exp = first && cfg.sayExperimental ? 'Experimental ' : '';
        const nov = cfg.sayNovember || !cfg.type;
        const type = cfg.type ? String(cfg.type).trim() : '';
        return {
            words: `${exp}${type ? RadioSpeech.typeName(type) + ' ' : ''}${nov ? 'November ' : ''}${RadioSpeech.spell(reg)}`.trim(),
            short: `${exp}${type ? type + ' ' : ''}${nov ? 'N' : ''}${reg}`.trim(),
        };
    },

    _place(apt) {
        const city = RadioCalls._city(apt) || apt.icao;
        return { words: `${city}, ${RadioSpeech.spell(apt.icao)}`, short: `${city}, ${apt.icao}` };
    },

    /** Airport to give a position from: the closest with a K identifier and a 3,000 ft runway. */
    _landmark(near) {
        return near.find((n) => /^K[A-Z0-9]{3}$/.test(n.apt.icao || '') && (n.apt.longest_rwy_ft || 0) >= 3000)?.apt || null;
    },

    _miles(nm) {
        const n = Math.max(1, Math.round(nm));
        const u = n === 1 ? 'mile' : 'miles';
        return { words: `${RadioSpeech.spell(n)} ${u}`, short: `${n} ${u}` };
    },

    /**
     * -> null when there is no facility for this call here, else
     * { id, title, apt, facility: { name, suffix, key, verified }, freq: { pick, all },
     *   steps: [{ label, parts: [{ words, short, missing? }] }], notes: [] }
     * v: pilot's choices { loc, atis, dir, rwy, twy, park, intent, target }.
     */
    build(id, st, v, cfg) {
        const def = RadioCalls.type(id);
        if (!def) return null;
        const txt = (words, short = words) => ({ words, short });
        const miss = (label) => ({ words: `[${label}]`, short: `[${label}]`, missing: true });
        const join = (a, b, sep = ' ') => ({ words: `${a.words}${sep}${b.words}`, short: `${a.short}${sep}${b.short}`, ...(a.missing || b.missing ? { missing: true } : {}) });
        const allNear = st.near.map((n) => n.apt);
        const towered = st.here && RadioCalls.isTowered(st.here) ? st.here
            : st.target || (st.dest && RadioCalls.isTowered(st.dest) ? st.dest : null)
            || st.near.find((n) => RadioCalls.isTowered(n.apt))?.apt || null;

        let apt, facility;
        if (def.who === 'app') {
            const prefer = id === 'app_inbound' ? (st.target || st.dest) : null;
            const a = RadioCalls.approachFor(st.near, prefer);
            if (!a) return null;
            apt = a.apt;
            facility = { name: a.name, suffix: 'Approach', key: a.key, verified: a.verified };
        } else {
            if (!towered) return null;
            apt = towered;
            const n = RadioCalls.towerName(apt, allNear);
            facility = { name: n.name, suffix: def.who === 'gnd' ? 'Ground' : 'Tower', key: n.key, verified: n.verified };
        }

        const rel = st.pos ? RadioCalls.relativeTo(apt, st.pos) : null;
        const freq = RadioCalls.frequencyFor(apt, def.who, rel, st.altFt);
        const to = txt(`${facility.name} ${facility.suffix}`);
        const me = RadioCalls.callsign(cfg, def.first);
        const meLater = RadioCalls.callsign(cfg, false);
        const alt = RadioSpeech.altitude(st.altFt) || miss('altitude');
        const atis = v.atis ? txt(`information ${RadioSpeech.LETTERS[v.atis]}`) : miss('ATIS');
        const spoken = RadioSpeech.runway(v.rwy);
        const rwy = spoken ? join(txt('runway'), spoken) : miss('runway');
        const dest = st.dest && st.dest.icao !== st.here?.icao ? st.dest : null;
        const vfr = dest ? join(txt('VFR to'), RadioCalls._place(dest)) : null;
        const depart = v.dir ? txt(`${v.dir}bound`) : null;
        const notes = [];
        const steps = [];

        // Position: over the call's airport for a tower, over the closest airport for approach.
        const position = () => {
            const ref = def.who === 'app' ? RadioCalls._landmark(st.near) : apt;
            if (!st.pos || !ref) return miss('position');
            const r = RadioCalls.relativeTo(ref, st.pos);
            const over = r.nm < 1;
            const place = RadioCalls._place(ref);
            if (def.who !== 'app') return over ? txt('over the field') : join(RadioCalls._miles(r.nm), txt(r.dir));
            return over ? join(txt('over'), place) : join(join(RadioCalls._miles(r.nm), txt(`${r.dir} of`)), place);
        };

        switch (id) {
            case 'gnd_taxi':
                steps.push({ label: 'SAY', parts: [to, me, txt(`at ${v.loc || RadioCalls.LOCATIONS[0]}`), atis,
                    vfr || (depart ? join(txt('VFR'), depart) : miss('destination or direction')),
                    ...(vfr && depart ? [txt(`${v.dir}bound departure`)] : []), txt('request taxi')] });
                notes.push('Read back the runway and every hold-short instruction with your call sign.');
                break;
            case 'twr_ready':
                steps.push({ label: 'SAY', parts: [to, me, join(txt('holding short'), rwy), txt('ready for departure'),
                    ...(depart ? [txt(`${v.dir}bound`)] : [])] });
                break;
            case 'twr_inbound':
                steps.push({ label: 'SAY', parts: [to, me, position(), alt, txt(`inbound ${v.intent === 'full stop' || !v.intent ? 'for a full stop' : v.intent === 'the option' ? 'for the option' : `for a ${v.intent}`}`), atis] });
                break;
            case 'gnd_clear':
                steps.push({ label: 'SAY', parts: [to, me, join(txt('clear of'), rwy),
                    ...(v.twy ? [txt(`at ${RadioSpeech.LETTERS[v.twy]}`, `at ${v.twy}`)] : [miss('taxiway')]),
                    txt(`request taxi to ${v.park || RadioCalls.LOCATIONS[0]}`)] });
                notes.push('Stay with Tower until told to contact Ground.');
                break;
            case 'app_ff':
                steps.push({ label: 'FIRST CALL', parts: [to, me, txt('VFR request')] });
                steps.push({ label: 'WHEN THEY ANSWER', parts: [meLater, position(), st.onGround ? txt('on the ground') : alt,
                    vfr || miss('destination'), txt('request flight following')] });
                break;
            case 'app_inbound':
                steps.push({ label: 'SAY', parts: [to, me, position(), alt,
                    st.target || dest ? join(txt('inbound to land at'), RadioCalls._place(st.target || dest)) : miss('destination'), atis] });
                break;
            case 'app_checkin': {
                const tgt = RadioSpeech.altitude(v.target);
                const now = Number.isFinite(st.altFt) ? st.altFt : null;
                const level = !tgt || (now !== null && Math.abs(now - v.target) < 150);
                steps.push({ label: 'SAY', parts: [to, me, level ? join(txt('level'), alt)
                    : join(alt, join(txt(now !== null && v.target < now ? 'descending' : 'climbing'), tgt))] });
                break;
            }
            case 'app_cancel':
                steps.push({ label: 'SAY', parts: [to, me, txt('cancel flight following')] });
                notes.push('Stay on the frequency until they release you, then squawk 1200.');
                break;
        }
        if (def.who === 'app' && !st.onGround) notes.push('Flight following is not a clearance into Class B: wait for "cleared into the Class Bravo".');
        if (def.who === 'twr' && RadioCalls.freqs(apt, 'ctaf').length) notes.push('When the tower is closed this field uses CTAF: self-announce instead.');
        return { id, title: def.label, apt, facility, freq, steps, notes };
    },

    /** mode 'words' | 'short' */
    text(step, mode = 'words') { return step.parts.map((p) => p[mode]).join(', ') + '.'; },
};

if (typeof window !== 'undefined') { window.RadioSpeech = RadioSpeech; window.RadioNames = RadioNames; window.RadioCalls = RadioCalls; }
