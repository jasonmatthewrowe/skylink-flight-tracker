/**
 * backfillAggregates.js — populate sector_cell and handoff_edge from the raw
 * observations already collected.
 *
 * The observatory used to keep every raw observation. That costs ~7 GB/day, so
 * the lasting record is now two converging aggregate tables written on ingest.
 * This replays the existing raw rows through the same logic so switching does
 * not throw away what has already been collected.
 *
 * Safe to re-run only on empty aggregates: it ADDS counts, so running it twice
 * over the same rows double-counts. It refuses if the aggregates are non-empty
 * unless you pass --force.
 *
 *   node backfillAggregates.js [--force] [--grid 10]
 */

import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HANDOFF_MAX_GAP_MS = 1_800_000;
const REVERSAL_WINDOW_MS = 120_000;
const PAGE = 200_000;

function parseArgs(argv) {
    const o = {
        force: false,
        grid: Number(process.env.OBSERVATORY_GRID || 20),
        db: process.env.OBSERVATORY_DB || path.join('data', 'observatory.db')
    };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--force') o.force = true;
        else if (argv[i] === '--grid') o.grid = Number(argv[++i]);
        else if (argv[i] === '--db') o.db = argv[++i];
    }
    return o;
}

function bandFor(alt) {
    if (alt == null || !isFinite(alt)) return null;
    if (alt < 24000) return 'LOW';
    if (alt < 34000) return 'HIGH';
    return 'SUPER';
}

function ensureSchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS sector_cell (
            facility TEXT NOT NULL, sector TEXT NOT NULL, band TEXT NOT NULL,
            la INTEGER NOT NULL, lo INTEGER NOT NULL, n INTEGER NOT NULL DEFAULT 0,
            first_ts INTEGER, last_ts INTEGER,
            PRIMARY KEY (facility, sector, band, la, lo)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_cell_sector ON sector_cell(facility, sector, band);
        CREATE TABLE IF NOT EXISTS handoff_edge (
            from_sector TEXT NOT NULL, to_sector TEXT NOT NULL, band TEXT NOT NULL,
            n INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0, last_ts INTEGER,
            PRIMARY KEY (from_sector, to_sector, band)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_edge_from ON handoff_edge(from_sector);
        CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    `);
}

function main() {
    const args = parseArgs(process.argv);
    const db = new DatabaseSync(path.resolve(__dirname, args.db));
    db.exec('PRAGMA journal_mode = WAL');
    ensureSchema(db);

    const existing = db.prepare(
        'SELECT (SELECT COUNT(*) FROM sector_cell) c, (SELECT COUNT(*) FROM handoff_edge) e').get();
    if ((existing.c > 0 || existing.e > 0) && !args.force) {
        console.error(`Aggregates are not empty (${existing.c} cells, ${existing.e} edges).`);
        console.error('Backfilling again would double-count. Clear them first, or pass --force.');
        process.exit(1);
    }

    const total = db.prepare('SELECT COUNT(*) n FROM observation').get().n;
    console.log(`raw observations : ${total.toLocaleString()}`);
    console.log(`grid             : ${args.grid} (${(1 / args.grid).toFixed(2)} degrees)`);
    if (total === 0) { console.log('Nothing to backfill.'); db.close(); return; }

    const cells = new Map();
    const edges = new Map();
    const last = new Map();
    let done = 0;

    const bumpEdge = (from, to, band, n, rev, ts) => {
        const k = `${from}|${to}|${band || 'UNKNOWN'}`;
        const e = edges.get(k);
        if (e) { e.n += n; e.rev += rev; if (ts > e.lastTs) e.lastTs = ts; }
        else edges.set(k, { n, rev, lastTs: ts });
    };

    function processRow(r) {
        const band = r.band || bandFor(r.altitude);
        if (band && r.lat != null && r.lon != null) {
            const la = Math.round(r.lat * args.grid), lo = Math.round(r.lon * args.grid);
            const k = `${r.facility}|${r.sector}|${band}|${la}|${lo}`;
            const c = cells.get(k);
            if (c) {
                c.n++;
                if (r.ts > c.lastTs) c.lastTs = r.ts;
                if (r.ts < c.firstTs) c.firstTs = r.ts;
            } else cells.set(k, { n: 1, firstTs: r.ts, lastTs: r.ts });
        }

        const key = `${r.facility}/${r.sector}`;
        const seen = last.get(r.callsign);
        if (!seen) {
            last.set(r.callsign, { k: key, ts: r.ts, band, prevK: null });
        } else if (seen.k !== key) {
            if (r.ts - seen.ts <= HANDOFF_MAX_GAP_MS) {
                bumpEdge(seen.k, key, seen.band, 1, 0, r.ts);
                // A->B->A inside the reversal window means A and B are very
                // likely two labels for one sector, not neighbours. Counted
                // once per event on the canonical direction, so rev/n stays a
                // true proportion (see observatory.js for why).
                if (seen.prevK === key && r.ts - seen.ts < REVERSAL_WINDOW_MS) {
                    const lo_ = seen.k < key ? seen.k : key;
                    const hi_ = seen.k < key ? key : seen.k;
                    bumpEdge(lo_, hi_, seen.band, 0, 1, r.ts);
                }
            }
            last.set(r.callsign, { k: key, ts: r.ts, band, prevK: seen.k });
        } else {
            seen.ts = r.ts;
            seen.band = band;
        }

        if (++done % 1000000 === 0) {
            console.log(`  ...${done.toLocaleString()} / ${total.toLocaleString()}`);
        }
    }

    // Keyset pagination ordered by (callsign, ts), so handoff sequences stay
    // contiguous across page boundaries.
    //
    // Not iterate(): node:sqlite throws "statement has been finalized" partway
    // through a large iteration (fine at 5 rows, fails well before 100k). Not
    // all() over the whole table either: 5M+ row objects is over a GB of heap.
    const pageStmt = db.prepare(`
        SELECT callsign, ts, lat, lon, altitude, band, facility, sector
          FROM observation
         WHERE (callsign > ?) OR (callsign = ? AND ts > ?)
         ORDER BY callsign, ts
         LIMIT ${PAGE}`);

    let lastCs = '', lastTs = -1;
    for (;;) {
        const page = pageStmt.all(lastCs, lastCs, lastTs);
        if (page.length === 0) break;
        for (const r of page) processRow(r);
        const tail = page[page.length - 1];
        lastCs = tail.callsign;
        lastTs = tail.ts;
        if (page.length < PAGE) break;
    }

    console.log(`rows processed   : ${done.toLocaleString()}`);
    console.log(`distinct cells   : ${cells.size.toLocaleString()}`);
    console.log(`distinct edges   : ${edges.size.toLocaleString()}`);
    console.log('writing...');

    const upCell = db.prepare(`INSERT INTO sector_cell (facility,sector,band,la,lo,n,first_ts,last_ts)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(facility,sector,band,la,lo)
        DO UPDATE SET n = n + excluded.n, last_ts = excluded.last_ts`);
    const upEdge = db.prepare(`INSERT INTO handoff_edge (from_sector,to_sector,band,n,rev,last_ts)
        VALUES (?,?,?,?,?,?) ON CONFLICT(from_sector,to_sector,band)
        DO UPDATE SET n = n + excluded.n, rev = rev + excluded.rev, last_ts = excluded.last_ts`);
    const upMeta = db.prepare(
        'INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');

    db.exec('BEGIN');
    for (const [k, v] of cells) {
        const [facility, sector, band, la, lo] = k.split('|');
        upCell.run(facility, sector, band, Number(la), Number(lo), v.n, v.firstTs, v.lastTs);
    }
    for (const [k, v] of edges) {
        const [from, to, band] = k.split('|');
        upEdge.run(from, to, band, v.n, v.rev, v.lastTs);
    }
    upMeta.run('grid', String(args.grid));
    upMeta.run('backfilled_at', new Date().toISOString());
    db.exec('COMMIT');

    const after = db.prepare(`SELECT
        (SELECT COUNT(*) FROM sector_cell) c, (SELECT SUM(n) FROM sector_cell) cs,
        (SELECT COUNT(*) FROM handoff_edge) e, (SELECT SUM(n) FROM handoff_edge) es`).get();
    console.log('');
    console.log(`sector_cell  : ${after.c.toLocaleString()} rows, ${after.cs.toLocaleString()} samples`);
    console.log(`handoff_edge : ${after.e.toLocaleString()} rows, ${after.es.toLocaleString()} handoffs`);
    db.close();
}

main();
