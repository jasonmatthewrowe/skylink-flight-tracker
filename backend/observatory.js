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
//
// STORAGE MODEL
// -------------
// Storing every raw observation costs ~7 GB/day (1.2M rows/hour), which is
// 2.5 TB/year - fine for a laptop run over an afternoon, impossible for a
// server running continuously. So raw observations are a rolling window, and
// the lasting record lives in two aggregate tables that CONVERGE rather than
// grow:
//
//   sector_cell  one row per (facility, sector, band, 0.1-degree cell).
//                0.1 degrees is ~11 km; snapping to it reproduces the sector
//                hulls with 97.5% shape overlap and 1.1% area error while
//                cutting ~20,000 points per sector to ~800. Bounded at about
//                530k rows once every sector's footprint has been seen.
//
//   handoff_edge one row per (from, to, band), with a reversal counter so the
//                alias detection in buildHandoffGraph still works without the
//                raw sequences. Bounded in the low tens of thousands.
//
// Both are upserted from an in-memory buffer flushed on a timer, so sustained
// ingest is a few hundred upserts every few seconds rather than ~340 inserts
// a second.
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Resolved against this module rather than the process's working directory:
// 'data' only resolved correctly when the command happened to be launched
// from backend/. Identical to the old path in that case, correct elsewhere.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
const DB_PATH = process.env.OBSERVATORY_DB || path.join(DATA_DIR, 'observatory.db');

// Hours of raw observations to keep. 0 keeps none - the aggregates are the
// record, and raw rows are only useful for ad-hoc queries and re-deriving.
const RAW_RETENTION_HOURS = process.env.OBSERVATORY_RAW_RETENTION_HOURS != null
    ? Number(process.env.OBSERVATORY_RAW_RETENTION_HOURS)
    : 48;

// Grid resolution for sector_cell, as cells per degree. 20 = 0.05 degrees,
// about 5.5 km. Recorded in meta on first use, since mixing resolutions in one
// table degrades the hulls.
//
// Measured against hulls built from full-resolution points:
//     0.10 deg  91.1% median shape overlap (66.9% on sectors under 5,000 km2)
//     0.05 deg  93.3%                      (80.3%)   <- default
//     0.02 deg  96.7%                      (89.3%)
// Storage at convergence is ~21 MB / ~84 MB / ~500 MB respectively, so the
// default trades 2.4x the rows of a 0.1 deg grid for a large gain on small
// sectors. Raise it for sharper boundaries; the cost is build time, not disk.
const GRID = Number(process.env.OBSERVATORY_GRID || 20);

const FLUSH_MS = Number(process.env.OBSERVATORY_FLUSH_MS || 5000);
const HANDOFF_MAX_GAP_MS = 1_800_000;
const REVERSAL_WINDOW_MS = 120_000;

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

let db = null;
let insertRaw = null, upsertCell = null, upsertEdge = null, bumpReversal = null;
let written = 0, skipped = 0, cellWrites = 0, edgeWrites = 0;

// Buffered aggregates, flushed on a timer.
const cellBuf = new Map();   // "fac|sec|band|la|lo" -> {n, lastTs}
const edgeBuf = new Map();   // "from|to|band"       -> {n, rev, lastTs}
// Per-callsign recent sectors, for detecting handoffs and immediate reversals.
const lastSeen = new Map();  // callsign -> {k, ts, band, prevK, prevTs}
let flushTimer = null;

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

        -- Converging spatial aggregate. One row per sector footprint cell.
        CREATE TABLE IF NOT EXISTS sector_cell (
            facility  TEXT    NOT NULL,
            sector    TEXT    NOT NULL,
            band      TEXT    NOT NULL,
            la        INTEGER NOT NULL,   -- round(lat * GRID)
            lo        INTEGER NOT NULL,   -- round(lon * GRID)
            n         INTEGER NOT NULL DEFAULT 0,
            first_ts  INTEGER,
            last_ts   INTEGER,
            PRIMARY KEY (facility, sector, band, la, lo)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_cell_sector ON sector_cell(facility, sector, band);

        -- Converging handoff aggregate. 'rev' counts immediate reversals, which
        -- is how two labels for one physical sector are told from neighbours.
        CREATE TABLE IF NOT EXISTS handoff_edge (
            from_sector TEXT    NOT NULL,
            to_sector   TEXT    NOT NULL,
            band        TEXT    NOT NULL,
            n           INTEGER NOT NULL DEFAULT 0,
            rev         INTEGER NOT NULL DEFAULT 0,
            last_ts     INTEGER,
            PRIMARY KEY (from_sector, to_sector, band)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_edge_from ON handoff_edge(from_sector);

        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);

    const grid = db.prepare('SELECT v FROM meta WHERE k = ?').get('grid');
    if (!grid) db.prepare('INSERT INTO meta (k,v) VALUES (?,?)').run('grid', String(GRID));
    else if (Number(grid.v) !== GRID) {
        console.warn(`[Observatory] DB was built at grid ${grid.v}, now running ${GRID}. ` +
                     `Mixed resolutions degrade hulls - rebuild or keep the old value.`);
    }

    insertRaw = db.prepare(
        'INSERT INTO observation (ts,callsign,lat,lon,altitude,band,facility,sector) VALUES (?,?,?,?,?,?,?,?)'
    );
    upsertCell = db.prepare(`
        INSERT INTO sector_cell (facility,sector,band,la,lo,n,first_ts,last_ts)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(facility,sector,band,la,lo)
        DO UPDATE SET n = n + excluded.n, last_ts = excluded.last_ts`);
    upsertEdge = db.prepare(`
        INSERT INTO handoff_edge (from_sector,to_sector,band,n,rev,last_ts)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT(from_sector,to_sector,band)
        DO UPDATE SET n = n + excluded.n, rev = rev + excluded.rev, last_ts = excluded.last_ts`);
    bumpReversal = db.prepare(
        'UPDATE handoff_edge SET rev = rev + 1 WHERE from_sector=? AND to_sector=? AND band=?');

    if (!flushTimer) {
        flushTimer = setInterval(flushBuffers, FLUSH_MS);
        flushTimer.unref?.();
    }
    return db;
}

/** Write buffered aggregates. Safe to call at any time; cheap when idle. */
export function flushBuffers() {
    if (!db || (cellBuf.size === 0 && edgeBuf.size === 0)) return;
    const cells = [...cellBuf]; cellBuf.clear();
    const edges = [...edgeBuf]; edgeBuf.clear();
    try {
        db.exec('BEGIN');
        for (const [k, v] of cells) {
            const [facility, sector, band, la, lo] = k.split('|');
            upsertCell.run(facility, sector, band, Number(la), Number(lo), v.n, v.lastTs, v.lastTs);
            cellWrites++;
        }
        for (const [k, v] of edges) {
            const [from, to, band] = k.split('|');
            upsertEdge.run(from, to, band, v.n, v.rev, v.lastTs);
            edgeWrites++;
        }
        db.exec('COMMIT');
    } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        console.warn(`[Observatory] flush failed: ${e.message}`);
    }
}

export function recordObservation(o) {
    if (!db) openObservatory();
    // A point without position cannot contribute to a shape.
    if (o.lat == null || o.lon == null || !o.facility || !o.sector) { skipped++; return false; }
    if (Math.abs(o.lat) > 90 || Math.abs(o.lon) > 180) { skipped++; return false; }

    const ts = o.ts || Date.now();
    const band = bandFor(o.altitude);

    if (RAW_RETENTION_HOURS > 0) {
        try {
            insertRaw.run(ts, o.callsign || '?', o.lat, o.lon,
                          o.altitude ?? null, band, o.facility, o.sector);
        } catch { /* raw is best-effort; the aggregates are the record */ }
    }

    // --- spatial aggregate
    if (band) {
        const la = Math.round(o.lat * GRID), lo = Math.round(o.lon * GRID);
        const ck = `${o.facility}|${o.sector}|${band}|${la}|${lo}`;
        const c = cellBuf.get(ck);
        if (c) { c.n++; c.lastTs = ts; } else cellBuf.set(ck, { n: 1, lastTs: ts });
    }

    // --- handoff aggregate
    const key = `${o.facility}/${o.sector}`;
    const cs = o.callsign || '?';
    const seen = lastSeen.get(cs);
    if (!seen) {
        lastSeen.set(cs, { k: key, ts, band, prevK: null, prevTs: 0 });
    } else if (seen.k !== key) {
        if (ts - seen.ts <= HANDOFF_MAX_GAP_MS) {
            const ek = `${seen.k}|${key}|${seen.band || 'UNKNOWN'}`;
            const e = edgeBuf.get(ek);
            if (e) { e.n++; e.lastTs = ts; } else edgeBuf.set(ek, { n: 1, rev: 0, lastTs: ts });

            // A->B->A inside the reversal window means A and B are very likely
            // two labels for one sector, not neighbours.
            //
            // Counted ONCE per event, on the lexicographically canonical
            // direction, so rev/n stays a true proportion bounded by 1. Marking
            // both directions double-counts and lets the rate reach ~2.0, which
            // drags genuine neighbours above any sane threshold.
            if (seen.prevK === key && ts - seen.ts < REVERSAL_WINDOW_MS) {
                const [lo_, hi_] = seen.k < key ? [seen.k, key] : [key, seen.k];
                markReversal(lo_, hi_, seen.band);
            }
        }
        lastSeen.set(cs, { k: key, ts, band, prevK: seen.k, prevTs: seen.ts });
    } else {
        seen.ts = ts; seen.band = band;
    }

    written++;
    return true;
}

function markReversal(from, to, band) {
    const ek = `${from}|${to}|${band || 'UNKNOWN'}`;
    const e = edgeBuf.get(ek);
    if (e) { e.rev++; return; }
    // Not in this buffer window - apply straight to the row if it exists.
    try { bumpReversal.run(from, to, band || 'UNKNOWN'); } catch {}
}

/**
 * Drop raw observations outside the retention window, and forget callsigns we
 * have not seen in a while so `lastSeen` cannot grow without bound.
 * Returns the number of raw rows deleted.
 */
export function pruneObservations(retentionHours = RAW_RETENTION_HOURS) {
    if (!db) openObservatory();
    flushBuffers();

    const cutoffSeen = Date.now() - HANDOFF_MAX_GAP_MS;
    for (const [cs, v] of lastSeen) if (v.ts < cutoffSeen) lastSeen.delete(cs);

    if (retentionHours == null || retentionHours < 0) return 0;
    const cutoff = Date.now() - retentionHours * 3600_000;
    let deleted = 0;
    try {
        const before = db.prepare('SELECT COUNT(*) n FROM observation').get().n;
        db.prepare('DELETE FROM observation WHERE ts < ?').run(cutoff);
        const after = db.prepare('SELECT COUNT(*) n FROM observation').get().n;
        deleted = before - after;
    } catch (e) {
        console.warn(`[Observatory] prune failed: ${e.message}`);
    }
    return deleted;
}

/** Reclaim free pages after a large prune. Blocking - run it off-peak. */
export function compactDatabase() {
    if (!db) return false;
    try { db.exec('VACUUM'); return true; }
    catch (e) { console.warn(`[Observatory] vacuum failed: ${e.message}`); return false; }
}

export function observatoryStats() {
    if (!db) return { written, skipped };
    const obs = db.prepare('SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM observation').get();
    const cells = db.prepare('SELECT COUNT(*) n, SUM(n) samples FROM sector_cell').get();
    const edges = db.prepare('SELECT COUNT(*) n, SUM(n) handoffs FROM handoff_edge').get();
    let bytes = 0;
    for (const suffix of ['', '-wal', '-shm']) {
        try { bytes += fs.statSync(DB_PATH + suffix).size; } catch {}
    }
    return {
        written, skipped, cellWrites, edgeWrites,
        rawRows: obs.n, firstTs: obs.a, lastTs: obs.b,
        cells: cells.n, cellSamples: cells.samples,
        edges: edges.n, handoffs: edges.handoffs,
        trackedCallsigns: lastSeen.size,
        bytes, megabytes: Number((bytes / 1e6).toFixed(1)),
        retentionHours: RAW_RETENTION_HOURS, grid: GRID
    };
}

export function closeObservatory() {
    if (!db) return;
    flushBuffers();
    if (flushTimer) { clearInterval(flushTimer); flushTimer = null; }
    db.close();
    db = null;
}
