/**
 * validateLive.js — score the handoff graph against live traffic.
 *
 * The accuracy in the README comes from a time-based holdout inside the
 * collected window. This is stricter and more honest: it takes the sector
 * every active flight is in RIGHT NOW, records what the graph predicts, waits,
 * and then checks what actually happened. Nothing it scores was available when
 * the graph was built, and the traffic is whatever is flying today.
 *
 * Usage:
 *   node validateLive.js [--wait-minutes 12] [--min-prob 0] [--out report.json]
 *
 * Reports hit rate, how often a handoff happened at all within the window,
 * and a per-flight table so a wrong prediction can be inspected rather than
 * just counted.
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { predictNextSector, sectorKey } from './data/handoffGraph.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
    const o = { waitMinutes: 12, minProb: 0, out: null, db: 'data/observatory.db' };
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--wait-minutes') o.waitMinutes = Number(argv[++i]);
        else if (argv[i] === '--min-prob') o.minProb = Number(argv[++i]);
        else if (argv[i] === '--out') o.out = argv[++i];
        else if (argv[i] === '--db') o.db = argv[++i];
    }
    return o;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function openDb(dbPath) {
    return new DatabaseSync(dbPath, { readOnly: true });
}

/** Latest observation per callsign, seen within the last `freshSec` seconds. */
function currentFlights(db, freshSec = 120) {
    const since = Date.now() - freshSec * 1000;
    return db.prepare(`
        SELECT o.callsign, o.ts, o.facility, o.sector, o.band, o.lat, o.lon, o.altitude
          FROM observation o
          JOIN (SELECT callsign, MAX(ts) AS ts FROM observation
                 WHERE ts > ? GROUP BY callsign) m
            ON o.callsign = m.callsign AND o.ts = m.ts
         WHERE o.facility LIKE 'Z%'
    `).all(since);
}

/** A flight's sector sequence strictly after `afterTs`. */
function sequenceAfter(db, callsign, afterTs) {
    const rows = db.prepare(`
        SELECT ts, facility || '/' || sector AS k FROM observation
         WHERE callsign = ? AND ts > ? ORDER BY ts`).all(callsign, afterTs);
    const seq = [];
    for (const r of rows) {
        const last = seq[seq.length - 1];
        if (!last || last.k !== r.k) seq.push(r);
    }
    return seq;
}

async function main() {
    const args = parseArgs(process.argv);
    const dbPath = path.resolve(__dirname, args.db);

    console.log('SkyLink live prediction validation');
    console.log(`  wait window : ${args.waitMinutes} min`);
    if (args.minProb > 0) console.log(`  min prob    : ${args.minProb}`);
    console.log('');

    // ---- T0: snapshot + predict
    let db = openDb(dbPath);
    const flights = currentFlights(db);
    console.log(`T0  ${new Date().toLocaleTimeString()}  active centre flights: ${flights.length}`);

    const tracked = [];
    let noPrediction = 0;
    for (const f of flights) {
        const from = `${f.facility}/${f.sector}`;
        const p = predictNextSector(from, { band: f.band, lat: f.lat, lon: f.lon, limit: 3 });
        if (!p.available || !p.predictions.length) { noPrediction++; continue; }
        if (p.predictions[0].probability < args.minProb) continue;
        tracked.push({
            callsign: f.callsign, from, band: f.band, ts: f.ts, basis: p.basis,
            predicted: p.predictions.map(x => ({ sector: x.sector, p: x.probability }))
        });
    }
    db.close();

    console.log(`    predictions made : ${tracked.length}`);
    console.log(`    no prediction    : ${noPrediction}`);
    console.log('');
    console.log(`    waiting ${args.waitMinutes} minutes for handoffs to happen...`);

    await sleep(args.waitMinutes * 60 * 1000);

    // ---- T1: what actually happened
    db = openDb(dbPath);
    console.log(`\nT1  ${new Date().toLocaleTimeString()}  scoring\n`);

    let handedOff = 0, stayed = 0, lost = 0, top1 = 0, top3 = 0;
    const misses = [];
    for (const t of tracked) {
        const seq = sequenceAfter(db, t.callsign, t.ts);
        // The flight must leave `from` for there to be anything to score.
        const departure = seq.find(s => sectorKey(s.k) !== sectorKey(t.from));
        if (!seq.length) { lost++; continue; }
        if (!departure) { stayed++; continue; }
        handedOff++;
        const actual = sectorKey(departure.k);
        const ranked = t.predicted.map(x => sectorKey(x.sector));
        if (ranked[0] === actual) top1++;
        if (ranked.includes(actual)) top3++;
        else misses.push({ ...t, actual });
    }

    const pct = (x, d) => (d ? (100 * x / d).toFixed(1) + '%' : 'n/a');
    console.log(`  tracked          : ${tracked.length}`);
    console.log(`  handed off       : ${handedOff}   (scoreable)`);
    console.log(`  still in sector  : ${stayed}`);
    console.log(`  lost from feed   : ${lost}   (landed, left US airspace, or feed gap)`);
    console.log('');
    console.log(`  TOP-1 CORRECT    : ${top1}/${handedOff}  ${pct(top1, handedOff)}`);
    console.log(`  TOP-3 CORRECT    : ${top3}/${handedOff}  ${pct(top3, handedOff)}`);
    console.log('');

    if (misses.length) {
        console.log(`  sample misses (predicted -> actual):`);
        for (const m of misses.slice(0, 10)) {
            console.log(`    ${m.callsign.padEnd(9)} ${m.from.padEnd(9)} ${String(m.band).padEnd(5)} ` +
                        `pred ${m.predicted.map(x => x.sector).join(',').padEnd(26)} actual ${m.actual}`);
        }
    }

    if (args.out) {
        const outPath = path.resolve(__dirname, args.out);
        fs.writeFileSync(outPath, JSON.stringify({
            generated: new Date().toISOString(),
            waitMinutes: args.waitMinutes,
            tracked: tracked.length, handedOff, stayed, lost, top1, top3, misses
        }, null, 2));
        console.log(`\n-> ${args.out}`);
    }
    db.close();
}

main().catch(e => { console.error(e); process.exit(1); });
