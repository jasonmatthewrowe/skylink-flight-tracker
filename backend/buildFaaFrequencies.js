// Build a geolocated ARTCC frequency table from FAA NASR AFF data.
//
// Source: https://nfdc.faa.gov/webContent/28DaySub/<cycle>/AFF.zip  (public domain)
//
// AFF1 = facility records: center, RCAG site name, lat/lon
// AFF3 = frequency records: center, site, frequency, altitude stratum
//
// Joining them gives (center, site, lat, lon, freq, stratum). NASR does NOT
// publish sector numbers, so this cannot map "ZAU Sector 76 -> 124.8" directly.
// What it gives is every real frequency for a center with a position and an
// altitude stratum, which can be narrowed against an observed sector polygon.
//
// Usage: node buildFaaFrequencies.js [--cycle YYYY-MM-DD] [--zip PATH] [--out PATH]
//
// --cycle defaults to the current 28-day cycle, worked out from the date.
// --zip reads an already-downloaded AFF.zip instead of fetching one, for an
// offline rebuild or where outbound HTTPS is proxied (Node's https module does
// not read the proxy environment that curl does).
// --out writes somewhere other than the data directory. The scheduled refresh
// in maintenance.js uses it to build beside the live table and swap only after
// the result has been checked.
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
const URL = `https://nfdc.faa.gov/webContent/28DaySub/${CYCLE}/AFF.zip`;
// Absolute, so a rebuild works whatever directory it is launched from - the
// scheduled rebuild does not run from backend/. The data volume rather than
// backend/data when one is mounted: in the container that directory is
// root-owned and the process runs as PUID/PGID, so both the download and the
// output would fail there.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
const WORK = path.join(DATA_DIR, '_nasr');
const OUT = argOf('--out', path.join(DATA_DIR, 'artccFrequencies.json'));

// DD-MM-SS.sss[NSEW] -> signed decimal degrees
function dms(s) {
    const m = s.match(/^(\d+)-(\d+)-([\d.]+)([NSEW])$/);
    if (!m) return null;
    let v = (+m[1]) + (+m[2]) / 60 + (+m[3]) / 3600;
    if (m[4] === 'S' || m[4] === 'W') v = -v;
    return v;
}

function download(url, dest) {
    return new Promise((resolve, reject) => {
        // The FAA server answers GET but refuses HEAD, and wants a User-Agent.
        https.get(url, { headers: { 'User-Agent': 'skylink-nasr-fetch/1.0' } }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
                return download(res.headers.location, dest).then(resolve, reject);
            if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
            const f = fs.createWriteStream(dest);
            res.pipe(f);
            f.on('finish', () => f.close(resolve));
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
        fs.rmSync(WORK, { recursive: true, force: true });
        fs.mkdirSync(WORK, { recursive: true });
        zip = path.join(WORK, 'AFF.zip');
        console.log(`downloading ${URL}`);
        await download(URL, zip);
    }
    console.log(`  ${fs.statSync(zip).size.toLocaleString()} bytes`);

    // Read the member straight out of the zip. This used to shell out to
    // powershell.exe Expand-Archive, which works on the Windows dev box and
    // nowhere else - the scheduled rebuild now runs in a Linux container.
    const lines = readZipEntry(zip, 'AFF.txt').toString('latin1').split(/\r?\n/);
    const sites = new Map();   // "CENTER|SITE" -> {lat, lon}
    const freqs = [];

    for (const l of lines) {
        if (l.startsWith('AFF1')) {
            const center = l.slice(4, 8).trim();
            const site = l.slice(48, 128).trim();
            const la = l.match(/(\d{2}-\d{2}-[\d.]+[NS])/);
            const lo = l.match(/(\d{3}-\d{2}-[\d.]+[W E])/) || l.match(/(\d{3}-\d{2}-[\d.]+[EW])/);
            if (center && site && la && lo) {
                const lat = dms(la[1]), lon = dms(lo[1].trim());
                if (lat != null && lon != null) sites.set(center + '|' + site, { lat, lon });
            }
        } else if (l.startsWith('AFF3')) {
            const center = l.slice(4, 8).trim();
            const site = l.slice(8, 38).trim();
            const m = l.slice(38).match(/^\s*(\S+)\s+([0-9]+\.[0-9]+)\s+([A-Z\/-]+)/);
            if (!m) continue;
            const freq = parseFloat(m[2]);
            if (freq < 118 || freq > 137) continue;   // civil VHF only
            freqs.push({ center, site, type: m[1], freq, stratum: m[3] });
        }
    }

    let located = 0;
    const out = freqs.map(f => {
        const s = sites.get(f.center + '|' + f.site);
        if (s) located++;
        return { ...f, lat: s ? s.lat : null, lon: s ? s.lon : null };
    });

    fs.writeFileSync(OUT, JSON.stringify(out));
    // Record which cycle this table was built from, beside the table itself.
    // The table is a bare JSON array with nowhere to put it, and the scheduled
    // refresh cannot infer it: a file's mtime is when it was *written*, not the
    // cycle it holds, so an image built after a cycle flip from older committed
    // tables looks current when it is not. See staleTables() in maintenance.js.
    fs.writeFileSync(`${OUT}.cycle`, `${CYCLE}\n`);
    console.log(`AFF1 sites with coords : ${sites.size}`);
    console.log(`civil VHF frequencies  : ${out.length}`);
    console.log(`geolocated             : ${located} (${Math.round(located / out.length * 100)}%)`);
    console.log(`centers                : ${new Set(out.map(o => o.center)).size}`);
    console.log(`-> ${OUT}`);
};
main().catch(e => { console.error(e.message); process.exit(1); });
