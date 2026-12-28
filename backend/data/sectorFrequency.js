// Candidate frequencies for an observed sector.
//
// NASR publishes frequencies per RCAG transmitter site and altitude stratum,
// never per sector number. So there is no exact "Sector 76 -> 124.8" lookup to
// be had from public FAA data. What we can do is narrow honestly.
//
// Two signals, strongest first:
//
//   1. CONTAINMENT - the transmitter sits inside the sector's own observed
//      polygon. 84% of centre sectors contain at least one same-centre
//      transmitter, and a site inside the airspace is a far better bet than
//      one merely close to its middle.
//   2. DISTANCE - nearest to the sector centroid, used to rank within the
//      contained set and as the fallback for the other 16%.
//
// These are still CANDIDATES. Treat them as a shortlist to try on LiveATC,
// not as the controlling frequency.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getPolygon, getCentroid, containsPoint } from './sectorGeometry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let TABLE = null;
function load() {
    if (TABLE) return TABLE;
    // Resolved against this module, not the process's working directory. The
    // NASR table ships with the code and never moves to the data volume, so a
    // cwd-relative path silently yielded an empty table (and so no candidate
    // frequencies at all) for anything launched from outside backend/.
    const p = path.join(__dirname, 'artccFrequencies.json');
    TABLE = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
    if (!TABLE.length) console.warn(`[Frequencies] No NASR table at ${p} - candidates unavailable`);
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
function rankCandidates(center, lat, lon, band, limit, polygon) {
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
            distanceNm: r.distanceNm,
            insideSector: r.insideSector,
            basis: r.insideSector ? 'inside-sector' : 'nearest',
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
    return rankCandidates(facility, lat, lon, band, limit, polygon);
}
