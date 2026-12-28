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
// Usage: node buildFaaFrequencies.js [--cycle YYYY-MM-DD]
import https from 'https';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const CYCLE = argOf('--cycle', '2026-12-24');
const URL = `https://nfdc.faa.gov/webContent/28DaySub/${CYCLE}/AFF.zip`;
const WORK = path.join('data', '_nasr');
const OUT = path.join('data', 'artccFrequencies.json');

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
        https.get(url, res => {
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
    fs.rmSync(WORK, { recursive: true, force: true });
    fs.mkdirSync(WORK, { recursive: true });
    const zip = path.join(WORK, 'AFF.zip');
    console.log(`downloading ${URL}`);
    await download(URL, zip);
    console.log(`  ${fs.statSync(zip).size} bytes`);

    // extract with the platform unzip; pass paths as arguments, never shell-interpolated
    try {
        execFileSync('powershell.exe', ['-NoProfile', '-Command',
            `Expand-Archive -LiteralPath '${path.resolve(zip)}' -DestinationPath '${path.resolve(WORK)}' -Force`],
            { stdio: 'ignore' });
    } catch (e) { console.error('extract failed:', e.message); process.exit(1); }

    const txt = path.join(WORK, 'AFF.txt');
    if (!fs.existsSync(txt)) { console.error('AFF.txt not found after extract'); process.exit(1); }

    const lines = fs.readFileSync(txt, 'latin1').split(/\r?\n/);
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
    console.log(`AFF1 sites with coords : ${sites.size}`);
    console.log(`civil VHF frequencies  : ${out.length}`);
    console.log(`geolocated             : ${located} (${Math.round(located / out.length * 100)}%)`);
    console.log(`centers                : ${new Set(out.map(o => o.center)).size}`);
    console.log(`-> ${OUT}`);
};
main().catch(e => { console.error(e.message); process.exit(1); });
