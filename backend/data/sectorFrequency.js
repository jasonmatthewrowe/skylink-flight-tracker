// Candidate frequencies for an observed sector.
//
// NASR publishes frequencies per RCAG transmitter site and altitude stratum,
// never per sector number. So there is no exact "Sector 76 -> 124.8" lookup to
// be had from public FAA data. What we can do is narrow honestly: take the
// sector's observed position and altitude band, and return the frequencies of
// the nearest sites in that center whose stratum matches.
//
// These are CANDIDATES, ranked by distance. Treat them as a shortlist to try
// on LiveATC, not as the controlling frequency.
import fs from 'fs';
import path from 'path';

let TABLE = null;
function load() {
    if (TABLE) return TABLE;
    const p = path.join('data', 'artccFrequencies.json');
    TABLE = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];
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
 * @param {string} center  ARTCC code, e.g. "ZAU"
 * @param {number} lat     a position inside the sector (e.g. polygon centroid)
 * @param {number} lon
 * @param {string} band    LOW | HIGH | SUPER
 * @param {number} limit
 * @returns {Array} candidates, nearest first, each with a LiveATC search link
 */
export function candidateFrequencies(center, lat, lon, band, limit = 5) {
    const strata = BAND_STRATA[band] || [];
    const rows = load().filter(r =>
        r.center === center && r.lat != null && strata.includes(r.stratum) && !EXCLUDED(r.freq));
    const seen = new Set();
    return rows
        .map(r => ({ ...r, distanceNm: Math.round(nm(lat, lon, r.lat, r.lon)) }))
        .sort((a, b) => a.distanceNm - b.distanceNm)
        .filter(r => { if (seen.has(r.freq)) return false; seen.add(r.freq); return true; })
        .slice(0, limit)
        .map(r => ({
            freq: r.freq,
            site: r.site,
            stratum: r.stratum,
            distanceNm: r.distanceNm,
            // A link, not a fetch. LiveATC is never accessed by this app.
            liveAtcSearch: `https://www.liveatc.net/search/f.php?freq=${r.freq}`
        }));
}
