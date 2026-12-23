// Collection progress for the sector observatory.
// Usage: node progress.js [--json]
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';

const DB = process.env.OBSERVATORY_DB || path.join('data', 'observatory.db');
const TARGET_HOURS = 48;
const asJson = process.argv.includes('--json');

if (!fs.existsSync(DB)) { console.error('no observatory db at ' + DB); process.exit(1); }
const db = new DatabaseSync(DB);

const t = db.prepare(`SELECT COUNT(*) rows, MIN(ts) a, MAX(ts) b,
    COUNT(DISTINCT facility) facs,
    COUNT(DISTINCT facility || '|' || sector) sectors FROM observation`).get();

const hours = (t.b - t.a) / 3.6e6;
const pct = Math.min(100, hours / TARGET_HOURS * 100);
const rate = t.rows / ((t.b - t.a) / 1000);
const sizeMb = fs.statSync(DB).size / 1e6;

// how many (facility,sector,band) groups clear the 25-point bar the map needs
const g = db.prepare(`SELECT
    SUM(CASE WHEN n >= 25 THEN 1 ELSE 0 END) ready,
    COUNT(*) total FROM (
      SELECT COUNT(*) n FROM observation WHERE band IS NOT NULL
      GROUP BY facility, sector, band)`).get();

// is it still alive? newest sample should be seconds old
const lagSec = Math.round((Date.now() - t.b) / 1000);

const out = {
    rows: t.rows, facilities: t.facs, distinctSectors: t.sectors,
    hoursCollected: +hours.toFixed(1), percentOfTarget: +pct.toFixed(1),
    rowsPerSec: +rate.toFixed(1), dbSizeMb: +sizeMb.toFixed(1),
    mappableGroups: g.ready, totalGroups: g.total,
    lagSeconds: lagSec, alive: lagSec < 300,
    firstSample: new Date(t.a).toISOString(), lastSample: new Date(t.b).toISOString(),
    finishesAt: new Date(t.a + TARGET_HOURS * 3.6e6).toLocaleString()
};

if (asJson) { console.log(JSON.stringify(out, null, 2)); }
else {
    const bar = n => '#'.repeat(Math.round(n / 5)) + '.'.repeat(20 - Math.round(n / 5));
    console.log(`SkyLink sector observatory`);
    console.log(`  [${bar(pct)}] ${pct.toFixed(1)}% of ${TARGET_HOURS}h`);
    console.log(`  collected   : ${hours.toFixed(1)} h   finishes ${out.finishesAt}`);
    console.log(`  rows        : ${t.rows.toLocaleString()}  (${rate.toFixed(0)}/sec, ${sizeMb.toFixed(0)} MB)`);
    console.log(`  coverage    : ${t.facs} facilities, ${t.sectors} distinct sectors`);
    console.log(`  mappable    : ${g.ready}/${g.total} sector-band groups have >=25 points`);
    console.log(`  status      : ${out.alive ? 'COLLECTING' : 'STALLED - last sample ' + lagSec + 's ago'}`);
}
db.close();
