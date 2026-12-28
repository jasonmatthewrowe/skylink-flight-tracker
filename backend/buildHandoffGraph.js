/**
 * buildHandoffGraph.js
 *
 * Derives a sector-to-sector handoff adjacency graph and writes it to
 * data/handoffs.json.
 *
 * Reads the handoff_edge aggregate, which the collector maintains on ingest:
 * one row per (from, to, band) with a transition count and a count of
 * immediate reversals. Raw observations are only a short rolling window (the
 * full history would be ~7 GB/day), so the aggregate is the lasting record.
 *
 * An edge is one observed handoff: a flight seen under one (facility, sector)
 * and then under another, within MAX_HANDOFF_GAP_MS.
 *
 * ALIAS DETECTION
 * ---------------
 * Some physical sectors are published under two different facility labels
 * (e.g. Potomac appears as both PCT/3M and UCT/3M, Houston as IAH/1U and
 * AIA/1U). A flight sitting in such a sector flip-flops between the two
 * labels, producing a large number of immediately-reversed "handoffs" that
 * are not handoffs at all.
 *
 * These are separable empirically: measured over a 5.5M-row sample, alias
 * pairs reverse within 120s about 99% of the time while genuine neighbouring
 * sectors reverse ~0%. There is no ambiguous middle, so a threshold anywhere
 * in between works. We merge any pair above REVERSAL_ALIAS_THRESHOLD into a
 * single canonical label (the one with more observations) before deriving
 * the graph.
 *
 * The reversal counter is kept per edge by the collector, so this still works
 * without the raw per-flight sequences. Merging is equivalent: where two
 * labels collapse, their A->B edge becomes a self-edge and is dropped, while
 * the following B->C edge remaps to canon(A)->C -- exactly what collapsing the
 * sequence would have produced.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** A pair reversing more often than this is two labels for one sector. */
const REVERSAL_ALIAS_THRESHOLD = 0.30;
/** Minimum transitions before we trust a pair's reversal rate. */
const MIN_PAIR_SAMPLES = 20;
/** A reversal only counts if it happens this fast (ms). */
const REVERSAL_WINDOW_MS = 120_000;
/** Gap beyond which two observations are different flights/legs (ms). */
const MAX_HANDOFF_GAP_MS = 1_800_000;
/** Drop next-sector edges thinner than this many observations. */
const MIN_EDGE_SAMPLES = 2;

function parseArgs(argv) {
    // Against this module, not the working directory; see observatory.js.
    const dataDir = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
    const out = {
        db: process.env.OBSERVATORY_DB || path.join(dataDir, 'observatory.db'),
        outFile: process.env.HANDOFFS_JSON || path.join(dataDir, 'handoffs.json')
    };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--db') out.db = argv[++i];
        else if (argv[i] === '--out') out.outFile = argv[++i];
    }
    return out;
}

/** Union-find over sector labels, so A~B and B~C collapse to one group. */
function makeUnionFind() {
    const parent = new Map();
    const find = (x) => {
        if (!parent.has(x)) parent.set(x, x);
        let r = x;
        while (parent.get(r) !== r) r = parent.get(r);
        while (parent.get(x) !== r) { const n = parent.get(x); parent.set(x, r); x = n; }
        return r;
    };
    return {
        find,
        union(a, b) {
            const ra = find(a), rb = find(b);
            if (ra !== rb) parent.set(ra, rb);
        },
        roots: () => new Set([...parent.keys()].map(find))
    };
}

function main() {
    const args = parseArgs(process.argv);
    const dbPath = path.resolve(__dirname, args.db);
    if (!fs.existsSync(dbPath)) {
        console.error(`No observatory at ${dbPath}. Run the collector first.`);
        process.exit(1);
    }

    const db = new DatabaseSync(dbPath, { readOnly: true });

    const hasEdges = db.prepare(
        "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='handoff_edge'").get().n > 0
        && db.prepare('SELECT COUNT(*) n FROM handoff_edge').get().n > 0;
    if (!hasEdges) {
        console.error('No handoff_edge aggregate. Run the collector, or backfill it from');
        console.error('existing raw observations with:  node backfillAggregates.js');
        process.exit(1);
    }

    // --- 1. Load the edge aggregate
    const edgeRows = db.prepare(
        'SELECT from_sector AS a, to_sector AS b, band, n, rev FROM handoff_edge').all();
    const totalHandoffs = edgeRows.reduce((s, e) => s + e.n, 0);
    console.log(`edges (raw labels): ${edgeRows.length.toLocaleString()}`);
    console.log(`handoffs recorded : ${totalHandoffs.toLocaleString()}`);

    // Observations per sector, for picking the canonical label of an alias group.
    const obsCount = new Map();
    for (const r of db.prepare(
        "SELECT facility || '/' || sector AS k, SUM(n) n FROM sector_cell GROUP BY 1").all()) {
        obsCount.set(r.k, r.n);
    }
    if (obsCount.size === 0) {
        // No spatial aggregate: fall back to edge volume as the tie-breaker.
        for (const e of edgeRows) {
            obsCount.set(e.a, (obsCount.get(e.a) || 0) + e.n);
            obsCount.set(e.b, (obsCount.get(e.b) || 0) + e.n);
        }
    }

    // --- 2. Reversal rate per unordered pair -> alias detection
    const pairStats = new Map();
    for (const e of edgeRows) {
        const key = [e.a, e.b].sort().join('|');
        let p = pairStats.get(key);
        if (!p) pairStats.set(key, p = { n: 0, rev: 0 });
        p.n += e.n;
        p.rev += e.rev;
    }

    const uf = makeUnionFind();
    const aliasPairs = [];
    for (const [key, p] of pairStats) {
        if (p.n < MIN_PAIR_SAMPLES) continue;
        const rate = p.rev / p.n;
        if (rate <= REVERSAL_ALIAS_THRESHOLD) continue;
        const [a, b] = key.split('|');
        uf.union(a, b);
        aliasPairs.push({ a, b, n: p.n, reversalRate: Number(rate.toFixed(3)) });
    }

    // Canonical label per group = the member with the most observations.
    const groups = new Map();
    for (const { a, b } of aliasPairs) {
        for (const m of [a, b]) {
            const root = uf.find(m);
            if (!groups.has(root)) groups.set(root, new Set());
            groups.get(root).add(m);
        }
    }
    const canonical = new Map();
    for (const members of groups.values()) {
        const best = [...members].sort(
            (x, y) => (obsCount.get(y) || 0) - (obsCount.get(x) || 0) || x.localeCompare(y)
        )[0];
        for (const m of members) canonical.set(m, best);
    }
    const canon = (k) => canonical.get(k) || k;
    console.log(`alias pairs merged: ${aliasPairs.length} (${canonical.size} labels -> ${groups.size} sectors)`);

    // --- 3. Derive transitions on canonical labels
    //     Band is the band the flight was in when it LEFT the from-sector,
    //     so a prediction can be filtered to the aircraft's current altitude.
    const nodes = new Map();
    const touch = (k) => {
        let n = nodes.get(k);
        if (!n) nodes.set(k, n = { obs: 0, next: new Map(), byBand: new Map() });
        return n;
    };
    for (const k of obsCount.keys()) touch(canon(k)).obs += obsCount.get(k);

    let handoffs = 0, selfEdges = 0;
    for (const e of edgeRows) {
        const fromK = canon(e.a), toK = canon(e.b);
        // Merging aliases turns an A->B edge between two labels for one sector
        // into a self-edge. That is not a handoff.
        if (fromK === toK) { selfEdges += e.n; continue; }
        const from = touch(fromK);
        from.next.set(toK, (from.next.get(toK) || 0) + e.n);
        const band = e.band || 'UNKNOWN';
        if (!from.byBand.has(band)) from.byBand.set(band, new Map());
        const bm = from.byBand.get(band);
        bm.set(toK, (bm.get(toK) || 0) + e.n);
        handoffs += e.n;
    }
    console.log(`phantom dropped   : ${selfEdges.toLocaleString()} (alias self-edges)`);
    console.log(`handoffs observed : ${handoffs.toLocaleString()}`);

    // --- 4. Serialise, ranked, with probabilities
    const rank = (m) => {
        const total = [...m.values()].reduce((s, v) => s + v, 0);
        return [...m]
            .filter(([, n]) => n >= MIN_EDGE_SAMPLES)
            .sort((x, y) => y[1] - x[1])
            .map(([to, n]) => ({ to, n, p: Number((n / total).toFixed(3)) }));
    };

    const out = { nodes: {} };
    let edges = 0;
    for (const [k, n] of nodes) {
        const next = rank(n.next);
        if (!next.length && !n.obs) continue;
        edges += next.length;
        const byBand = {};
        for (const [band, m] of n.byBand) {
            const r = rank(m);
            if (r.length) byBand[band] = r;
        }
        out.nodes[k] = { obs: n.obs, next, byBand };
    }

    // The aggregate spans the whole collection history, not just the raw window.
    const tsRange = db.prepare(
        'SELECT MIN(first_ts) a, MAX(last_ts) b FROM sector_cell').get();
    const edgeRange = db.prepare('SELECT MAX(last_ts) b FROM handoff_edge').get();
    const from = tsRange?.a ?? null;
    const to = Math.max(tsRange?.b ?? 0, edgeRange?.b ?? 0) || null;
    const graph = {
        generated: new Date().toISOString(),
        window: {
            from: from ? new Date(from).toISOString() : null,
            to: to ? new Date(to).toISOString() : null
        },
        source: { observations: [...obsCount.values()].reduce((s, v) => s + v, 0),
                  rawEdges: edgeRows.length, handoffs },
        aliases: Object.fromEntries([...canonical].filter(([m, c]) => m !== c)),
        aliasPairs,
        nodes: out.nodes
    };

    const outPath = path.resolve(__dirname, args.outFile);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(graph));
    console.log(`sectors           : ${Object.keys(out.nodes).length.toLocaleString()}`);
    console.log(`edges             : ${edges.toLocaleString()}`);
    console.log(`-> ${args.outFile} (${(fs.statSync(outPath).size / 1e6).toFixed(1)} MB)`);
    db.close();
}

main();
