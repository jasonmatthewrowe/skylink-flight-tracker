// Sector observatory: durable, queryable record of what SWIM reported where.
//
// Every track message carries position, altitude and the controlling sector in
// the same payload, so each one is a labelled sample:
//     (lat, lon, altitude) -> (facility, sector)
// Accumulate enough and sector boundaries fall out of the point cloud.
//
// Sectors combine and decombine through the day; each sector ID is stored
// separately regardless. The set of sectors active in a facility within a time
// window is itself the configuration, recoverable later from `ts`.
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import fs from 'fs';

const DB_PATH = process.env.OBSERVATORY_DB || path.join('data', 'observatory.db');

// Sectors stratify vertically, so a point only means something with its band.
export const BANDS = [
    { name: 'LOW',   min: 0,     max: 24000 },
    { name: 'HIGH',  min: 24000, max: 34000 },
    { name: 'SUPER', min: 34000, max: 99999 }
];
export function bandFor(alt) {
    if (alt == null || !isFinite(alt)) return null;
    for (const b of BANDS) if (alt >= b.min && alt < b.max) return b.name;
    return null;
}

let db = null, insertStmt = null, written = 0, skipped = 0;

export function openObservatory() {
    if (db) return db;
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode = WAL');   // collector writes while queries read
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec(`
        CREATE TABLE IF NOT EXISTS observation (
            id        INTEGER PRIMARY KEY,
            ts        INTEGER NOT NULL,   -- epoch ms, from the message if present
            callsign  TEXT    NOT NULL,
            lat       REAL    NOT NULL,
            lon       REAL    NOT NULL,
            altitude  REAL,               -- feet
            band      TEXT,               -- LOW | HIGH | SUPER
            facility  TEXT    NOT NULL,   -- ZAU, ZMP, PCT, ...
            sector    TEXT    NOT NULL    -- 76, 1E, ... kept distinct always
        );
        CREATE INDEX IF NOT EXISTS ix_obs_sector ON observation(facility, sector, band);
        CREATE INDEX IF NOT EXISTS ix_obs_ts     ON observation(ts);
        CREATE INDEX IF NOT EXISTS ix_obs_cs     ON observation(callsign, ts);
    `);
    insertStmt = db.prepare(
        'INSERT INTO observation (ts,callsign,lat,lon,altitude,band,facility,sector) VALUES (?,?,?,?,?,?,?,?)'
    );
    return db;
}

export function recordObservation(o) {
    if (!db) openObservatory();
    // A point without position cannot contribute to a shape.
    if (o.lat == null || o.lon == null || !o.facility || !o.sector) { skipped++; return false; }
    if (Math.abs(o.lat) > 90 || Math.abs(o.lon) > 180) { skipped++; return false; }
    try {
        insertStmt.run(o.ts || Date.now(), o.callsign || '?', o.lat, o.lon,
                       o.altitude ?? null, bandFor(o.altitude), o.facility, o.sector);
        written++;
        return true;
    } catch (e) { skipped++; return false; }
}

export function observatoryStats() {
    if (!db) return { written, skipped };
    const row = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT facility||sector) sectors, MIN(ts) a, MAX(ts) b FROM observation').get();
    return { written, skipped, rows: row.n, distinctSectors: row.sectors, firstTs: row.a, lastTs: row.b };
}

export function closeObservatory() { if (db) { db.close(); db = null; } }
