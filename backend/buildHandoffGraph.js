/**
 * buildHandoffGraph.js
 *
 * Derives a sector-to-sector handoff adjacency graph from the observation
 * table and writes it to data/handoffs.json.
 *
 * The observation table records, per callsign, which (facility, sector) was
 * controlling at a given instant. Ordering a callsign's observations by time
 * and collapsing runs of the same sector yields that flight's sector sequence;
 * each adjacent pair in that sequence is one observed handoff.
 *
 * ALIAS DETECTION
 * ---------------
 * Some physical sectors are published under two different facility labels
 * (e.g. Potomac appears as both PCT/3M and UCT/3M, Houston as IAH/1U and
 * AIA/1U). A flight sitting in such a sector flip-flops between the two
 * labels, producing a large number of immediately-reversed "handoffs" that
 * are not handoffs at all.
 *
 * These are separable empirically: measured over a 4.7M-row sample, alias
 * pairs reverse within 120s about 99% of the time while genuine neighbouring
 * sectors reverse ~0%. There is no ambiguous middle, so a threshold anywhere
 * in between works. We merge any pair above REVERSAL_ALIAS_THRESHOLD into a
 * single canonical label (the one with more observations) before deriving
 * the graph.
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
    const out = { db: 'data/observatory.db', outFile: 'data/handoffs.json' };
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
    const rows = db.prepare(
        `SELECT callsign, ts, band, facility || '/' || sector AS k
           FROM observation
          ORDER BY callsign, ts`
    ).all();
    console.log(`observations      : ${rows.length.toLocaleString()}`);

    // --- 1. Per-callsign sector sequences (runs of the same sector collapsed)
    const seqs = new Map();
    for (const r of rows) {
        let a = seqs.get(r.callsign);
        if (!a) seqs.set(r.callsign, a = []);
        const last = a[a.length - 1];
        if (!last || last.k !== r.k) a.push({ k: r.k, ts: r.ts, band: r.band });
    }
    console.log(`callsigns         : ${seqs.size.toLocaleString()}`);

    // --- 2. Reversal rate per unordered pair -> alias detection
    const pairStats = new Map();
    for (const a of seqs.values()) {
        for (let i = 0; i + 1 < a.length; i++) {
            if (a[i + 1].ts - a[i].ts > MAX_HANDOFF_GAP_MS) continue;
            const key = [a[i].k, a[i + 1].k].sort().join('|');
            let p = pairStats.get(key);
            if (!p) pairStats.set(key, p = { n: 0, rev: 0 });
            p.n++;
            if (i + 2 < a.length &&
                a[i + 2].k === a[i].k &&
                a[i + 2].ts - a[i + 1].ts < REVERSAL_WINDOW_MS) p.rev++;
        }
    }

    const obsCount = new Map();
    for (const r of rows) obsCount.set(r.k, (obsCount.get(r.k) || 0) + 1);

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

    let handoffs = 0;
    for (const a of seqs.values()) {
        // Re-collapse: merging aliases can make neighbours identical.
        const c = [];
        for (const step of a) {
            const k = canon(step.k);
            const last = c[c.length - 1];
            if (!last || last.k !== k) c.push({ k, ts: step.ts, band: step.band });
        }
        for (let i = 0; i + 1 < c.length; i++) {
            if (c[i + 1].ts - c[i].ts > MAX_HANDOFF_GAP_MS) continue;
            const from = touch(c[i].k), to = c[i + 1].k;
            from.next.set(to, (from.next.get(to) || 0) + 1);
            const band = c[i].band || 'UNKNOWN';
            if (!from.byBand.has(band)) from.byBand.set(band, new Map());
            const bm = from.byBand.get(band);
            bm.set(to, (bm.get(to) || 0) + 1);
            handoffs++;
        }
    }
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

    const tsRange = db.prepare('SELECT MIN(ts) a, MAX(ts) b FROM observation').get();
    const graph = {
        generated: new Date().toISOString(),
        window: { from: new Date(tsRange.a).toISOString(), to: new Date(tsRange.b).toISOString() },
        source: { observations: rows.length, callsigns: seqs.size, handoffs },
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
