// Turn observed points into sector polygons.
//
// Each (facility, sector, band) is a cloud of positions where ATC actually
// reported that sector controlling a flight. A concave hull around the cloud
// approximates the sector's used airspace. This is observational, not
// authoritative: it maps where traffic flew, not the legal boundary.
//
// Sectors combine and decombine; each sector ID gets its own shape regardless.
//
// Usage:  node buildSectorMap.js [--min-points N] [--out data/sectors.geojson]
import { DatabaseSync } from 'node:sqlite';
import * as turf from '@turf/turf';
import path from 'path';
import fs from 'fs';

const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const MIN_POINTS = parseInt(argOf('--min-points', '25'), 10);
const OUT = argOf('--out', path.join('data', 'sectors.geojson'));
const DB_PATH = process.env.OBSERVATORY_DB || path.join('data', 'observatory.db');

if (!fs.existsSync(DB_PATH)) {
    console.error(`No observatory at ${DB_PATH}. Run the backend to collect first.`);
    process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
const groups = db.prepare(`
    SELECT facility, sector, band, COUNT(*) n
    FROM observation
    WHERE band IS NOT NULL
    GROUP BY facility, sector, band
    ORDER BY facility, sector, band
`).all();

const ptsStmt = db.prepare(
    'SELECT lon, lat FROM observation WHERE facility=? AND sector=? AND band=?'
);

const features = [];
let tooFew = 0, failed = 0;

for (const g of groups) {
    if (g.n < MIN_POINTS) { tooFew++; continue; }
    const rows = ptsStmt.all(g.facility, g.sector, g.band);
    // de-duplicate: repeated reports from a parked/slow target skew the hull
    const seen = new Set(), pts = [];
    for (const r of rows) {
        const k = r.lon.toFixed(3) + ',' + r.lat.toFixed(3);
        if (seen.has(k)) continue;
        seen.add(k); pts.push(turf.point([r.lon, r.lat]));
    }
    if (pts.length < 4) { tooFew++; continue; }
    const fc = turf.featureCollection(pts);
    let shape = null;
    // Try progressively looser hulls; fall back to convex if concave fails.
    for (const maxEdge of [1.5, 3, 6]) {
        try { shape = turf.concave(fc, { maxEdge, units: 'degrees' }); } catch (e) { shape = null; }
        if (shape) break;
    }
    if (!shape) { try { shape = turf.convex(fc); } catch (e) { shape = null; } }
    if (!shape) { failed++; continue; }

    shape.properties = {
        id: `${g.facility}-${g.sector}-${g.band}`,
        facility: g.facility,
        sector: g.sector,
        band: g.band,
        points: g.n,
        unique: pts.length,
        source: 'observed'
    };
    features.push(shape);
}

const out = { type: 'FeatureCollection', features };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out));

const total = db.prepare('SELECT COUNT(*) n FROM observation').get().n;
console.log(`observations      : ${total}`);
console.log(`(facility,sector,band) groups: ${groups.length}`);
console.log(`polygons written  : ${features.length}`);
console.log(`skipped <${MIN_POINTS} pts   : ${tooFew}`);
console.log(`hull failed       : ${failed}`);
console.log(`-> ${OUT}`);
db.close();
