// Build a geolocated terminal (approach/departure) frequency table from FAA
// NASR TWR data.
//
// Source: https://nfdc.faa.gov/webContent/28DaySub/<cycle>/TWR.zip  (public domain)
//
// Why this exists: AFF, which buildFaaFrequencies.js reads, covers ARTCCs only.
// Every terminal facility the observatory sees - PCT, N90, SCT, and the ~150
// approach controls named after their airport - therefore matched nothing and
// got an empty candidate list, 310 of 1,741 observed polygons.
//
// TWR1 = terminal facility records: site number, airport identifier, lat/lon
// TWR7 = frequency records: servicing facility, frequency, and its use
//
// Joining them on the site number gives (facility, freq, use, lat, lon).
//
// The servicing facility code is NOT a reliable join to what SWIM reports, and
// that is the point of keeping the position: SWIM says "ATL" where NASR says
// "A80", and SWIM reuses "ABA" for sectors near both Mobile AL and Abilene TX.
// Matching geographically - is this transmitter inside the sector's observed
// polygon - resolves both cases without a hand-maintained code map.
//
// Usage: node buildTerminalFrequencies.js [--cycle YYYY-MM-DD] [--zip PATH] [--out PATH]
//
// --out writes somewhere other than the data directory, as used by the
// scheduled refresh in maintenance.js to stage a table before swapping it in.
//
// --cycle defaults to the current 28-day cycle, worked out from the date.
// --zip reads an already-downloaded TWR.zip instead of fetching one, for an
// offline rebuild or where outbound HTTPS is proxied (Node's https module does
// not read the proxy environment that curl does).
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { readZipEntry } from './nasrZip.js';
import { currentNasrCycle } from './nasrCycle.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };

const CYCLE = argOf('--cycle', currentNasrCycle());
const URL   = `https://nfdc.faa.gov/webContent/28DaySub/${CYCLE}/TWR.zip`;
// The data volume rather than backend/data when one is mounted: in the
// container that directory is root-owned and the process runs as PUID/PGID, so
// both the download and the output would fail there.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
const WORK  = path.join(DATA_DIR, '_nasr');
const OUT   = argOf('--out', path.join(DATA_DIR, 'terminalFrequencies.json'));
/**
 * Reject a rebuild that drops below this fraction of the rows already on disk.
 *
 * Measured against whatever sits at --out, so this guards a run that writes the
 * live table - by hand, or the default path. The scheduled refresh in
 * maintenance.js writes to an empty staging path instead and passes 0 here,
 * because there is nothing at --out to compare against; it applies the same
 * floor itself, against the table actually being served, for both tables alike.
 */
const MIN_ROW_RATIO = Number(argOf('--min-row-ratio', '0.5'));

// NASR fixed-width columns, verified against the 2026-12-24 cycle.
const COL = { key: [4, 8], freq: [8, 52], use: [52, 100] };
const SITE_NO = /\d{4,5}\.?\d*\*[A-Z]/;
const LAT = /(\d{1,3})-(\d{2})-([\d.]+)([NS])/;
const LON = /(\d{1,3})-(\d{2})-([\d.]+)([EW])/;

const dms = (m) => {
    const v = +m[1] + (+m[2]) / 60 + parseFloat(m[3]) / 3600;
    return (m[4] === 'S' || m[4] === 'W') ? -v : v;
};
const field = (line, [a, b]) => line.slice(a, b).trim();

function download(url, dest) {
    return new Promise((resolve, reject) => {
        // The FAA server answers GET but refuses HEAD, and wants a User-Agent.
        https.get(url, { headers: { 'User-Agent': 'skylink-nasr-fetch/1.0' } }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
                return download(res.headers.location, dest).then(resolve, reject);
            if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
            const f = fs.createWriteStream(dest);
            res.pipe(f);
            f.on('error', reject);
            f.on('finish', () => f.close(() => resolve()));
        }).on('error', reject);
    });
}

const main = async () => {
    const local = argOf('--zip', null);
    let zip;
    if (local) {
        zip = path.resolve(local);
        if (!fs.existsSync(zip)) { console.error(`no such file: ${zip}`); process.exit(1); }
        console.log(`reading ${zip}`);
    } else {
        fs.mkdirSync(WORK, { recursive: true });
        zip = path.join(WORK, 'TWR.zip');
        console.log(`downloading ${URL}`);
        await download(URL, zip);
    }
    console.log(`  ${fs.statSync(zip).size.toLocaleString()} bytes`);

    const text = readZipEntry(zip, 'TWR.txt').toString('latin1');

    const pos = new Map();   // site number -> {lat, lon}
    const rows = [];
    let apchDep = 0;

    for (const line of text.split(/\r?\n/)) {
        const kind = line.slice(0, 4);

        if (kind === 'TWR1') {
            const sn = SITE_NO.exec(line), la = LAT.exec(line), lo = LON.exec(line);
            if (sn && la && lo) pos.set(sn[0], { lat: dms(la), lon: dms(lo), apt: field(line, COL.key) });

        } else if (kind === 'TWR7') {
            const use = field(line, COL.use);
            // Approach and departure control only. The same file carries ground,
            // clearance delivery, ATIS, emergency and named SID/STAR frequencies,
            // none of which is the sector controller's working frequency.
            if (!/\b(APCH|DEP)\b/.test(use)) continue;
            // A frequency may carry a remark after a semicolon ("118.1 ;NORTH").
            const freq = parseFloat(field(line, COL.freq).split(';')[0]);
            if (!isFinite(freq) || freq < 118 || freq > 137) continue;   // civil VHF only
            apchDep++;
            const sn = SITE_NO.exec(line.slice(COL.use[1]));
            rows.push({ facility: field(line, COL.key), freq, use, site: sn ? sn[0] : null });
        }
    }

    let located = 0;
    const out = [];
    for (const r of rows) {
        const p = r.site ? pos.get(r.site) : null;
        if (!p) continue;                    // unplaceable rows cannot be ranked
        located++;
        out.push({ facility: r.facility, apt: p.apt, freq: r.freq, use: r.use, lat: p.lat, lon: p.lon });
    }

    console.log(`TWR1 sites with coords   : ${pos.size.toLocaleString()}`);
    console.log(`TWR7 approach/departure  : ${apchDep.toLocaleString()} civil VHF`);
    console.log(`geolocated               : ${located.toLocaleString()}` +
                (apchDep ? ` (${Math.round(located / apchDep * 100)}%)` : ''));
    console.log(`facilities               : ${new Set(out.map(o => o.facility)).size}`);
    console.log(`distinct frequencies     : ${new Set(out.map(o => o.freq)).size}`);

    commit(out);
};

/**
 * Write the table, but never replace a working one with a worse one.
 *
 * The columns above are fixed offsets verified against a single NASR cycle, and
 * --cycle now follows the calendar on its own, so the realistic failure is a
 * future cycle whose layout has shifted: every row stops matching, and a plain
 * write would silently leave an empty table behind. Stage, check, then rename,
 * the same discipline maintenance.js applies to a sector map rebuild.
 */
function commit(out) {
    if (!out.length) {
        console.error('refusing to write an empty table - the TWR layout may have changed; ' +
                      `keeping ${fs.existsSync(OUT) ? 'the existing file' : 'nothing'}`);
        process.exit(1);
    }

    let live = 0;
    if (fs.existsSync(OUT)) {
        try { live = JSON.parse(fs.readFileSync(OUT, 'utf8')).length; } catch { live = 0; }
    }
    const floor = Math.floor(live * MIN_ROW_RATIO);
    if (out.length < floor) {
        console.error(`refusing to write: ${out.length} rows is below the ` +
                      `${MIN_ROW_RATIO} floor of ${floor} for the current ${live}. ` +
                      'Pass --min-row-ratio 0 if the drop is expected.');
        process.exit(1);
    }

    const staged = `${OUT}.new`;
    fs.writeFileSync(staged, JSON.stringify(out));
    fs.renameSync(staged, OUT);
    // Which cycle this table holds, beside the table. A bare JSON array has
    // nowhere to carry it, and mtime records when a file was written rather
    // than what is in it. See staleTables() in maintenance.js.
    fs.writeFileSync(`${OUT}.cycle`, `${CYCLE}\n`);
    console.log(`-> ${OUT}${live ? ` (was ${live} rows)` : ''}`);
}
main().catch(e => { console.error(e.message); process.exit(1); });
