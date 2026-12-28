// Collection progress for the sector observatory.
// Usage: node progress.js [--json]
import { DatabaseSync } from 'node:sqlite';
import fs from 'fs';
import path from 'path';

const DB = process.env.OBSERVATORY_DB || path.join('data', 'observatory.db');
const TARGET_HOURS = 24;
const asJson = process.argv.includes('--json');

if (!fs.existsSync(DB)) { console.error('no observatory db at ' + DB); process.exit(1); }
const db = new DatabaseSync(DB);

const t = db.prepare(`SELECT COUNT(*) rows, MIN(ts) a, MAX(ts) b,
    COUNT(DISTINCT facility) facs,
    COUNT(DISTINCT facility || '|' || sector) sectors FROM observation`).get();

// Wall-clock span is NOT time collected: the first run died and left a 16h
// hole. Measure actual coverage by counting distinct minutes that have data,
// and report the recent rate rather than an average diluted by outages.
const span = (t.b - t.a) / 3.6e6;
const covered = db.prepare(
    "SELECT COUNT(*) m FROM (SELECT DISTINCT CAST(ts/60000 AS INTEGER) FROM observation)").get().m;
const hours = covered / 60;
const pct = Math.min(100, hours / TARGET_HOURS * 100);
const recent = db.prepare(
    'SELECT COUNT(*) n FROM observation WHERE ts > ?').get(Date.now() - 300000).n;
const rate = recent / 300;
// gaps longer than 5 minutes
const gaps = db.prepare(`
    SELECT COUNT(*) n, COALESCE(SUM(d),0) total FROM (
      SELECT ts - LAG(ts) OVER (ORDER BY ts) AS d FROM observation
    ) WHERE d > 300000`).get();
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
    hoursCollected: +hours.toFixed(1), spanHours: +span.toFixed(1),
    gapCount: gaps.n, gapHours: +(gaps.total / 3.6e6).toFixed(1),
    percentOfTarget: +pct.toFixed(1),
    rowsPerSec: +rate.toFixed(1), dbSizeMb: +sizeMb.toFixed(1),
    mappableGroups: g.ready, totalGroups: g.total,
    lagSeconds: lagSec, alive: lagSec < 300,
    firstSample: new Date(t.a).toISOString(), lastSample: new Date(t.b).toISOString(),
    finishesAt: new Date(Date.now() + (TARGET_HOURS - hours) * 3.6e6).toLocaleString()
};

if (asJson) { console.log(JSON.stringify(out, null, 2)); }
else {
    const bar = n => '#'.repeat(Math.round(n / 5)) + '.'.repeat(20 - Math.round(n / 5));
    console.log(`SkyLink sector observatory`);
    console.log(`  [${bar(pct)}] ${pct.toFixed(1)}% of ${TARGET_HOURS}h`);
    console.log(`  collected   : ${hours.toFixed(1)} h of data   (${span.toFixed(1)} h wall-clock span)`);
    if (gaps.n) console.log(`  OUTAGES     : ${gaps.n} gap(s) >5min, ${(gaps.total / 3.6e6).toFixed(1)} h lost`);
    console.log(`  rows        : ${t.rows.toLocaleString()}  (${rate.toFixed(0)}/sec now, ${sizeMb.toFixed(0)} MB)`);
    console.log(`  coverage    : ${t.facs} facilities, ${t.sectors} distinct sectors`);
    console.log(`  mappable    : ${g.ready}/${g.total} sector-band groups have >=25 points`);
    console.log(`  remaining   : ${(TARGET_HOURS - hours).toFixed(1)} h   -> ${out.finishesAt}`);
    console.log(`  status      : ${out.alive ? 'COLLECTING' : 'STALLED - last sample ' + lagSec + 's ago'}`);
}
db.close();
