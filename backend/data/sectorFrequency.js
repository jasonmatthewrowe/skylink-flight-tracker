// Candidate frequencies for an observed sector.
//
// NASR publishes frequencies per RCAG transmitter site and altitude stratum,
// never per sector number. So there is no exact "Sector 76 -> 124.8" lookup to
// be had from public FAA data. What we can do is narrow honestly.
//
// Two signals rank candidates, strongest first:
//
//   1. CONTAINMENT - the transmitter sits inside the sector's own observed
//      polygon. 82% of US centre sector-bands contain at least one same-centre
//      transmitter, and a site inside the airspace is a far better bet than
//      one merely close to its middle.
//   2. DISTANCE - nearest to the sector centroid, used to rank within the
//      contained set and as the fallback for the other 18%.
//
// Three sources are tried in order, best evidence first. See
// candidateFrequenciesForSector() for the whole decision:
//
//   1. The facility's OWN ARTCC transmitters, from NASR AFF.
//   2. APPROACH/DEPARTURE frequencies, from NASR TWR - low altitude only,
//      since that is the only altitude approach control works.
//   3. The OVERLYING CENTRE, a last resort for a terminal sector that neither
//      of the above reaches, and never for a foreign ARTCC.
//
// These are still CANDIDATES. Treat them as a shortlist to try on LiveATC,
// not as the controlling frequency.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPolygon, getCentroid, containsPoint, overlyingCenter } from './sectorGeometry.js';
import { getTraconFrequency } from './faaFrequencies.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Where to read the two NASR tables from.
//
// They are committed beside this module so a bare clone works offline, but in
// the container they are refreshed on a 28-day schedule by maintenance.js, and
// a refresh cannot write here: /app/data is root-owned while the process runs
// as PUID/PGID, so a write next to the code fails silently (the same bug that
// moved flightCache.json onto the volume). The refresh therefore writes to the
// data volume, and the volume's copy wins when it exists.
//
// Falling back to __dirname is not just for dev. A container whose entrypoint
// has not seeded the volume yet, or one started with no volume at all, still
// has the baked copy and still serves frequencies.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || __dirname;

/** The live path for a table: the volume's copy if present, else the baked one. */
function tablePath(name) {
    const onVolume = path.join(DATA_DIR, name);
    if (fs.existsSync(onVolume)) return onVolume;
    return path.join(__dirname, name);
}

/**
 * Read a table, or warn and serve none.
 *
 * A table that will not parse used to throw out of here and so out of every
 * frequency lookup, taking /api/handoffs down with it. A missing table has
 * always degraded to an empty list instead, and a damaged one is the same
 * situation - no candidates, which the caller already handles - so it is
 * treated the same way. The scheduled refresh repairs it on its next run.
 */
function readTable(name, hint) {
    const p = tablePath(name);
    let rows = [];
    try {
        if (fs.existsSync(p)) rows = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        console.warn(`[Frequencies] ${p} is unreadable (${e.message}) - candidates unavailable`);
        return [];
    }
    if (!Array.isArray(rows)) {
        console.warn(`[Frequencies] ${p} is not an array of frequency rows - candidates unavailable`);
        return [];
    }
    if (!rows.length) console.warn(`[Frequencies] No frequencies at ${p} - run: node ${hint}`);
    return rows;
}

let TERMINAL = null;
/**
 * NASR terminal (approach/departure) frequencies, built by
 * buildTerminalFrequencies.js from the TWR file. AFF covers ARTCCs only, so
 * without this every TRACON and approach control has no frequency of its own.
 */
function loadTerminal() {
    if (TERMINAL) return TERMINAL;
    TERMINAL = readTable('terminalFrequencies.json', 'buildTerminalFrequencies.js');
    return TERMINAL;
}

/**
 * Approach/departure candidates for a terminal sector.
 *
 * Ranked by position before identity, deliberately. The facility code SWIM
 * reports is not NASR's: SWIM says "ATL" where NASR says "A80", and SWIM reuses
 * "ABA" for sectors near both Mobile AL and Abilene TX. Asking which
 * transmitters lie inside this sector's observed polygon answers both without a
 * hand-maintained code map - the ATL polygon contains A80, and each ABA sector
 * finds its own local approach control. The code match is kept as a second tier
 * for sectors that sit next to their airport rather than over it.
 *
 * LOW band only. Every row here is an approach or departure frequency, so a
 * candidate in the HIGH (24-34k) or SUPER (>=34k) band is wrong by
 * construction - an aircraft at FL350 is not on approach control. Without this
 * gate, 25 observed polygons took an approach frequency as their top candidate,
 * among them Burlington VT approach for a SUPER-band sector over the Montreal
 * FIR. An unknown band yields nothing here, matching rankCandidates(), whose
 * BAND_STRATA lookup has no entry for one either.
 */
function rankTerminal(facility, lat, lon, band, limit, polygon) {
    if (band !== 'LOW') return [];

    const scored = [];
    for (const r of loadTerminal()) {
        if (EXCLUDED(r.freq)) continue;
        const insideSector = polygon ? containsPoint(polygon, r.lon, r.lat) : false;
        const sameFacility = r.facility === facility;
        if (!insideSector && !sameFacility) continue;
        scored.push({
            ...r,
            insideSector,
            sameFacility,
            distanceNm: lat != null && lon != null ? Math.round(nm(lat, lon, r.lat, r.lon)) : null
        });
    }

    scored.sort((a, b) => {
        if (a.insideSector !== b.insideSector) return a.insideSector ? -1 : 1;
        if (a.sameFacility !== b.sameFacility) return a.sameFacility ? -1 : 1;
        if (a.distanceNm == null) return 1;
        if (b.distanceNm == null) return -1;
        return a.distanceNm - b.distanceNm;
    });

    const seen = new Set();
    return scored
        .filter(r => { if (seen.has(r.freq)) return false; seen.add(r.freq); return true; })
        .slice(0, limit)
        .map(r => ({
            freq: r.freq,
            site: r.apt || r.facility,
            // `stratum` means an altitude stratum on every candidate, as it
            // does for ARTCC rows; the TWR service type gets its own key rather
            // than overloading it. Gated to LOW above, so this is accurate.
            stratum: 'LOW',
            use: r.use,
            center: r.facility,
            distanceNm: r.distanceNm,
            insideSector: r.insideSector,
            basis: r.insideSector ? 'terminal-inside-sector' : 'terminal-facility',
            liveAtcSearch: `https://www.liveatc.net/search/f.php?freq=${r.freq}`
        }));
}

let TABLE = null;
function load() {
    if (TABLE) return TABLE;
    // Resolved against this module or the data volume, never the process's
    // working directory: a cwd-relative path silently yielded an empty table
    // (and so no candidate frequencies at all) for anything launched from
    // outside backend/.
    TABLE = readTable('artccFrequencies.json', 'buildFaaFrequencies.js');
    return TABLE;
}

// Our observation bands vs NASR's strata
const BAND_STRATA = {
    LOW:   ['LOW', 'LOW/HIGH'],
    HIGH:  ['HIGH', 'LOW/HIGH'],
    SUPER: ['HIGH', 'ULTRA-HIGH', 'LOW/HIGH']
};

// 121.5 is the international VHF emergency/guard frequency. Every RCAG
// transmits it, so it is always "nearest" and is never the controlling
// sector frequency. 121.6-121.9 are ground control, not enroute.
const EXCLUDED = f => f === 121.5 || (f >= 121.6 && f <= 121.9);

function nm(aLat, aLon, bLat, bLon) {
    const R = 3440.065, t = Math.PI / 180;
    const dLat = (bLat - aLat) * t, dLon = (bLon - aLon) * t;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * t) * Math.cos(bLat * t) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Rank and shape candidates. `polygon` is optional; when given, transmitters
 * inside it are promoted above everything outside regardless of distance.
 */
function rankCandidates(center, lat, lon, band, limit, polygon, overlying = false) {
    const strata = BAND_STRATA[band] || [];
    const rows = load().filter(r =>
        r.center === center && r.lat != null && strata.includes(r.stratum) && !EXCLUDED(r.freq));

    const scored = rows.map(r => ({
        ...r,
        distanceNm: lat != null && lon != null ? Math.round(nm(lat, lon, r.lat, r.lon)) : null,
        insideSector: polygon ? containsPoint(polygon, r.lon, r.lat) : false
    }));

    // Containment first, then distance. A contained site with no centroid to
    // measure from still outranks an uncontained one.
    scored.sort((a, b) => {
        if (a.insideSector !== b.insideSector) return a.insideSector ? -1 : 1;
        if (a.distanceNm == null) return 1;
        if (b.distanceNm == null) return -1;
        return a.distanceNm - b.distanceNm;
    });

    const seen = new Set();
    return scored
        .filter(r => { if (seen.has(r.freq)) return false; seen.add(r.freq); return true; })
        .slice(0, limit)
        .map(r => ({
            freq: r.freq,
            site: r.site,
            stratum: r.stratum,
            // Which centre the transmitter belongs to. Always reported, because
            // an overlying-centre candidate must not read as the terminal
            // facility's own frequency.
            center: r.center,
            distanceNm: r.distanceNm,
            insideSector: r.insideSector,
            basis: overlying
                ? (r.insideSector ? 'overlying-center-inside-sector' : 'overlying-center-nearest')
                : (r.insideSector ? 'inside-sector' : 'nearest'),
            // A link, not a fetch. LiveATC is never accessed by this app.
            liveAtcSearch: `https://www.liveatc.net/search/f.php?freq=${r.freq}`
        }));
}

/**
 * Positional lookup, for when no sector polygon is known.
 *
 * @param {string} center  ARTCC code, e.g. "ZAU"
 * @param {number} lat     a position inside the sector
 * @param {number} lon
 * @param {string} band    LOW | HIGH | SUPER
 * @param {number} limit
 * @returns {Array} candidates, nearest first, each with a LiveATC search link
 */
export function candidateFrequencies(center, lat, lon, band, limit = 5) {
    return rankCandidates(center, lat, lon, band, limit, null);
}

/**
 * Sector-aware lookup. Prefers transmitters physically inside the sector's
 * observed polygon, which is a much stronger signal than proximity to its
 * centroid - the nearest site to a centroid is frequently in the sector next
 * door. Falls back to pure distance where the sector has no polygon, or
 * contains no transmitter of its own.
 *
 * @param {string} facility ARTCC code, e.g. "ZAU"
 * @param {string} sector   sector id, e.g. "76"
 * @param {string} band     LOW | HIGH | SUPER
 * @param {number} limit
 * @param {object} [fallback] {lat, lon} used when the sector has no polygon
 */
export function candidateFrequenciesForSector(facility, sector, band, limit = 5, fallback = {}) {
    const polygon = getPolygon(facility, sector, band);
    const centroid = getCentroid(facility, sector, band);
    const lat = centroid ? centroid[1] : fallback.lat;
    const lon = centroid ? centroid[0] : fallback.lon;

    const own = rankCandidates(facility, lat, lon, band, limit, polygon);
    if (own.length) return own;

    // A terminal facility's own approach/departure frequencies, from NASR TWR.
    const terminal = rankTerminal(facility, lat, lon, band, limit, polygon);
    if (terminal.length) return terminal;

    // NASR's AFF data is ARTCC-only, so every terminal facility (PCT, N90, SCT,
    // and the ~150 approach controls named after their airport) matches nothing
    // and gets an empty list - 310 of 1,741 observed polygons, measured. The
    // overlying centre covers the same airspace at the same altitude, so its
    // transmitters inside this polygon are a real shortlist to try, as long as
    // nothing pretends they are the terminal controller's own frequency: the
    // basis says `overlying-center-*` and `center` names the ARTCC.
    //
    // Terminal facilities only. A foreign ARTCC (ZYZ Toronto, ZUL Montreal,
    // ZQM, ZVR, ZWG, ZEG) also matches nothing, but its sectors overlap US
    // centre airspace along the border, so this would hand back Cleveland
    // Centre for a sector over Ontario - an answer that looks right and is not.
    // NAV CANADA frequencies are not in NASR, so the honest result there is an
    // empty list.
    if (/^Z[A-Z]{2}$/.test(facility)) return own;

    const over = overlyingCenter(lon, lat, band);
    if (!over || over === facility) return own;
    return rankCandidates(over, lat, lon, band, limit, polygon, true);
}

/**
 * Drop the cached tables so the next lookup re-reads them from disk.
 *
 * Called after maintenance.js swaps in a freshly built table, mirroring
 * sectorGeometry.reload(): a collector is expected to run for months, and a
 * 28-day refresh that only took effect on the next restart would mostly never
 * take effect at all.
 *
 * @returns {object} the row counts now being served, as frequencyTables()
 */
/**
 * Approach and departure frequencies for one AIRPORT, from NASR TWR.
 *
 * The sector lookups above are keyed by the controlling facility (R90, C90).
 * This one is keyed by the airport a flight is going to or coming from, which
 * is what /api/track knows about a route and what the terminal panel shows.
 *
 * NASR's TWR file is the approach-control file: it carries APCH and DEP but
 * essentially no tower - 13 local-control records in the whole cycle, against
 * 4,594 approach/departure ones. So tower is not derivable here and is left to
 * the caller, which falls back to its curated table. Returning null for tower
 * is honest; inventing one is not.
 *
 * Primary (/P) is preferred over secondary (/S), then the lowest frequency, so
 * a repeated call gives the same answer rather than whichever row sorted first.
 *
 * @param {string} code  airport identifier, ICAO or local ("KOMA" or "OMA")
 * @returns {{approach: string|null, departure: string|null, facility: string,
 *            lat: number, lon: number, source: string}|null}
 */
export function airportTerminalFrequencies(code) {
    if (!code) return null;
    const want = String(code).toUpperCase();

    // NASR keys airports by FAA local identifier, not ICAO: KOMA is stored as
    // OMA and PANC as ANC. But the table also holds genuine four-character
    // local IDs (0MD3, 13PA, ...), so the prefix is not stripped blindly - the
    // code is tried as given first, and only then without its K or P. That
    // ordering matters for any real four-character ID beginning with one.
    const table = loadTerminal();
    let rows = table.filter(r => r.apt === want);
    if (!rows.length && /^[KP][A-Z]{3}$/.test(want)) {
        rows = table.filter(r => r.apt === want.slice(1));
    }
    if (!rows.length) return null;

    const pick = (re) => {
        const hits = rows.filter(r => re.test(String(r.use || '').toUpperCase()));
        if (!hits.length) return null;
        // Primary before secondary, then lowest frequency: deterministic.
        hits.sort((a, b) => {
            const p = (r) => (/\/P\b/.test(String(r.use).toUpperCase()) ? 0 : 1);
            return p(a) - p(b) || a.freq - b.freq;
        });
        return hits[0];
    };

    const apch = pick(/\bAPCH\b/);
    const dep  = pick(/\bDEP\b/);
    if (!apch && !dep) return null;

    const any = apch || dep;
    return {
        approach: apch ? apch.freq.toFixed(3) : null,
        departure: dep ? dep.freq.toFixed(3) : null,
        tower: null,                 // not in NASR TWR; see above
        facility: any.facility,
        lat: any.lat,
        lon: any.lon,
        source: 'NASR TWR'
    };
}

/** Great-circle distance in nautical miles. */
function distanceNm(lat1, lon1, lat2, lon2) {
    const R = 3440.065;                       // Earth radius, nautical miles
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2
            + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Terminal frequencies for both ends of a route, and which end the aircraft is
 * actually at.
 *
 * NASR first, the curated table second. The curated table is 67 airports
 * entered by hand and it disagrees with the FAA on 77 fields across the 43 it
 * shares with NASR - some of those are a different valid approach sector
 * rather than an error, but NASR is the published source and covers 1,815
 * airports. It had also keyed Omaha as "KOMAHA" instead of "KOMA", so a flight
 * landing there resolved to nothing and the UI showed only its departure
 * airport, with no sign anything was missing.
 *
 * NASR carries no tower frequency, so that field still comes from the curated
 * table and is simply absent for airports outside it. Absent is honest.
 *
 * `relevant` is left null when the two ends cannot be compared, so the caller
 * shows both rather than guessing - defaulting to the origin is precisely how
 * a landing aircraft came to be captioned with its departure frequencies.
 *
 * @returns {{origin: object|null, destination: object|null,
 *            relevant: 'origin'|'destination'|null}}
 */
export function routeTerminalFrequencies({ origin, destination, lat, lon } = {}) {
    const side = (code) => {
        if (!code) return null;
        const nasr = airportTerminalFrequencies(code);
        const curated = getTraconFrequency('K' + code) || getTraconFrequency(code);
        if (!nasr && !curated) return null;
        return {
            approach:  nasr?.approach  ?? curated?.approach  ?? null,
            departure: nasr?.departure ?? curated?.departure ?? null,
            tower:     curated?.tower ?? null,
            name:      curated?.name ?? null,
            facility:  nasr?.facility ?? null,
            // Provenance per field, not per airport. Approach and departure
            // come from NASR where it has them; tower never does, so it is
            // always the curated value - and that table is demonstrably
            // fallible, since it is the one that misspelled KOMA and differs
            // from NASR on 77 fields. Labelling the whole side "NASR TWR"
            // would dress an unverified tower frequency as FAA-published.
            source: {
                approach:  nasr?.approach  ? 'NASR TWR' : curated?.approach  ? 'curated' : null,
                departure: nasr?.departure ? 'NASR TWR' : curated?.departure ? 'curated' : null,
                tower:     curated?.tower ? 'curated' : null
            },
            distanceNm: nasr && lat != null && lon != null
                ? Math.round(distanceNm(lat, lon, nasr.lat, nasr.lon))
                : null
        };
    };

    const o = side(origin);
    const d = side(destination);

    let relevant = null;
    if (o && !d) relevant = 'origin';
    else if (d && !o) relevant = 'destination';
    else if (o?.distanceNm != null && d?.distanceNm != null) {
        relevant = d.distanceNm <= o.distanceNm ? 'destination' : 'origin';
    }

    return { origin: o, destination: d, relevant };
}

export function reloadFrequencyTables() {
    TABLE = null;
    TERMINAL = null;
    return frequencyTables();
}

/**
 * What is currently being served, for /api/health: which copy of each table
 * won (the volume's or the baked one) and how many rows it holds. A zero row
 * count is the symptom to look for — it means candidates are unavailable.
 */
export function frequencyTables() {
    return {
        artcc:    { path: tablePath('artccFrequencies.json'),    rows: load().length },
        terminal: { path: tablePath('terminalFrequencies.json'), rows: loadTerminal().length }
    };
}
