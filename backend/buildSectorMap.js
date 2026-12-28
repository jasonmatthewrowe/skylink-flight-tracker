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
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const MIN_POINTS = parseInt(argOf('--min-points', '25'), 10);
// Resolved against this module rather than the process's working directory:
// 'data' only resolved correctly when the command happened to be launched
// from backend/. Identical to the old path in that case, correct elsewhere.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
const OUT = argOf('--out', process.env.SECTORS_GEOJSON || path.join(DATA_DIR, 'sectors.geojson'));
const DB_PATH = process.env.OBSERVATORY_DB || path.join(DATA_DIR, 'observatory.db');

if (!fs.existsSync(DB_PATH)) {
    console.error(`No observatory at ${DB_PATH}. Run the backend to collect first.`);
    process.exit(1);
}

const db = new DatabaseSync(DB_PATH);

// Prefer the sector_cell aggregate. Raw observations are a short rolling
// window (the full history is 7 GB/day), so building from them would only ever
// see the last day or two. The aggregate is the lasting record: points are
// already de-duplicated onto a 0.1-degree grid, which reproduces these hulls
// to 97.5% shape overlap and 1.1% area error.
const hasCells = db.prepare(
    "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='sector_cell'").get().n > 0
    && db.prepare('SELECT COUNT(*) n FROM sector_cell').get().n > 0;

const gridRow = hasCells ? db.prepare("SELECT v FROM meta WHERE k='grid'").get() : null;
const GRID = Number(gridRow?.v || process.env.OBSERVATORY_GRID || 20);

const groups = hasCells
    ? db.prepare(`
        SELECT facility, sector, band, SUM(n) n, COUNT(*) cells
        FROM sector_cell
        GROUP BY facility, sector, band
        ORDER BY facility, sector, band`).all()
    : db.prepare(`
        SELECT facility, sector, band, COUNT(*) n, COUNT(*) cells
        FROM observation
        WHERE band IS NOT NULL
        GROUP BY facility, sector, band
        ORDER BY facility, sector, band`).all();

const ptsStmt = hasCells
    ? db.prepare(`SELECT lo / ${GRID}.0 AS lon, la / ${GRID}.0 AS lat
                    FROM sector_cell WHERE facility=? AND sector=? AND band=?`)
    : db.prepare('SELECT lon, lat FROM observation WHERE facility=? AND sector=? AND band=?');

console.log(`source            : ${hasCells ? `sector_cell aggregate (grid ${GRID})` : 'raw observations'}`);

const features = [];
let tooFew = 0, failed = 0;

for (const g of groups) {
    if (g.n < MIN_POINTS) { tooFew++; continue; }
    const rows = ptsStmt.all(g.facility, g.sector, g.band);
    // Aggregate rows are already one per grid cell. For raw rows, de-duplicate:
    // repeated reports from a parked or slow target skew the hull.
    let pts;
    if (hasCells) {
        pts = rows.map(r => turf.point([r.lon, r.lat]));
    } else {
        const seen = new Set();
        pts = [];
        for (const r of rows) {
            const k = r.lon.toFixed(3) + ',' + r.lat.toFixed(3);
            if (seen.has(k)) continue;
            seen.add(k); pts.push(turf.point([r.lon, r.lat]));
        }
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

const total = hasCells
    ? db.prepare('SELECT SUM(n) n FROM sector_cell').get().n
    : db.prepare('SELECT COUNT(*) n FROM observation').get().n;
console.log(`observations      : ${Number(total).toLocaleString()}`);
console.log(`(facility,sector,band) groups: ${groups.length}`);
console.log(`polygons written  : ${features.length}`);
console.log(`skipped <${MIN_POINTS} pts   : ${tooFew}`);
console.log(`hull failed       : ${failed}`);
console.log(`-> ${OUT}`);
db.close();
