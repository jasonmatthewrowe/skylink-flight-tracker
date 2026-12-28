import 'dotenv/config';
import { spawn } from 'child_process';
import * as cheerio from 'cheerio';
import path from 'path';
import fs from 'fs';
import { recordObservation } from './observatory.js';

// In-memory cache: Maps Flight Callsign to Active Sector String
export const flightSectorCache = new Map();
export const timestampCache = new Map();
export const latestSwimEvents = [];
const CACHE_FILE = './data/flightCache.json';

// FAA SWIM facility code → human-readable name
// These are the cryptic 3-letter codes the FAA uses internally in SFDPS messages
const FACILITY_ALIASES = {
    // TRACONs
    PPP: 'Phoenix TRACON (P50)',
    PCT: 'Potomac TRACON',
    SCT: 'SoCal TRACON',
    N90: 'New York TRACON',
    NCT: 'NorCal TRACON',
    C90: 'Chicago TRACON',
    D10: 'Dallas TRACON',
    A80: 'Atlanta TRACON',
    D01: 'Denver TRACON',
    S56: 'Seattle TRACON',
    M98: 'Memphis TRACON',
    I90: 'Houston TRACON',
    P31: 'Miami TRACON',
    MCF: 'Miami TRACON',
    Y90: 'Minneapolis TRACON',
    K90: 'Kansas City TRACON',
    MKC: 'Kansas City TRACON',
    MSP: 'Minneapolis TRACON',
    ACY: 'Atlantic City TRACON',
    PHL: 'Philadelphia TRACON',
    TPA: 'Tampa TRACON',
    RDU: 'Raleigh-Durham TRACON',
    ORF: 'Norfolk TRACON',
    ROA: 'Roanoke TRACON',
    CAE: 'Columbia TRACON',
    AGS: 'Augusta TRACON',
    ILM: 'Wilmington TRACON',
    FAY: 'Fayetteville TRACON',
    SGF: 'Springfield TRACON',
    STL: 'St Louis TRACON',
    DSM: 'Des Moines TRACON',
    MCI: 'Kansas City TRACON',
    ICT: 'Wichita TRACON',
    TUL: 'Tulsa TRACON',
    FSM: 'Fort Smith TRACON',
    LAN: 'Lansing TRACON',
    // ARTCCs already human-readable but alias for completeness
    ZAB: 'ZAB', ZAU: 'ZAU', ZBW: 'ZBW', ZDC: 'ZDC', ZDV: 'ZDV',
    ZFW: 'ZFW', ZHU: 'ZHU', ZID: 'ZID', ZJX: 'ZJX', ZKC: 'ZKC',
    ZLA: 'ZLA', ZLC: 'ZLC', ZMA: 'ZMA', ZME: 'ZME', ZMP: 'ZMP',
    ZNY: 'ZNY', ZOA: 'ZOA', ZOB: 'ZOB', ZSE: 'ZSE', ZTL: 'ZTL',
};

// Repeated-letter codes (AAA, BBB, etc.) are FAA test/filler messages
const JUNK_CODE_RE = /^(.)\1\1$/;

function isJunkCode(fac) {
    return JUNK_CODE_RE.test(fac);
}

function resolveFacility(fac) {
    return FACILITY_ALIASES[fac] || fac;
}

// Load from disk on startup
try {
    if (fs.existsSync(CACHE_FILE)) {
        const raw = fs.readFileSync(CACHE_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        for (const [k, v] of Object.entries(parsed.sectors || {})) flightSectorCache.set(k, v);
        for (const [k, v] of Object.entries(parsed.timestamps || {})) timestampCache.set(k, v);
    }
} catch(e) {}

const CACHE_TTL_MS = 30 * 60 * 1000;

setInterval(() => {
    const now = Date.now();
    for (const [callsign, ts] of timestampCache.entries()) {
        if (now - ts > CACHE_TTL_MS) {
            flightSectorCache.delete(callsign);
            timestampCache.delete(callsign);
        }
    }
    // Save to disk
    try {
        const dataToSave = {
            sectors: Object.fromEntries(flightSectorCache),
            timestamps: Object.fromEntries(timestampCache)
        };
        fs.writeFileSync(CACHE_FILE, JSON.stringify(dataToSave));
    } catch(e) {}
}, 60 * 1000);

/**
 * Throughput counters. The per-message log was replaced by a periodic
 * heartbeat so the log stays small enough to actually read after a stall,
 * while still proving the feed was alive and at what rate.
 */
export const stats = { updates: 0, lastCallsign: null, lastSector: null, startedAt: null };
let heartbeatTimer = null;

function startHeartbeat() {
    if (heartbeatTimer) return;
    let prev = 0;
    stats.startedAt = Date.now();
    heartbeatTimer = setInterval(() => {
        const delta = stats.updates - prev;
        prev = stats.updates;
        const mins = ((Date.now() - stats.startedAt) / 60000).toFixed(0);
        console.log(
            `[SWIM] alive ${mins}m | ${delta} updates/min | ${stats.updates.toLocaleString()} total | ` +
            `cache ${flightSectorCache.size} flights | last ${stats.lastCallsign || '-'} ${stats.lastSector || '-'}`
        );
    }, 60 * 1000);
    heartbeatTimer.unref?.();
}

/** The spawned Java consumer, so it can be stopped with the process. */
let swimChild = null;

/**
 * Locate a Java runtime: JAVA_HOME, then a JRE bundled under backend/jre11/,
 * then whatever `java` is on PATH. Returns null if none is usable.
 */
function resolveJava() {
    const exe = process.platform === 'win32' ? 'java.exe' : 'java';

    if (process.env.JAVA_HOME) {
        const p = path.join(process.env.JAVA_HOME, 'bin', exe);
        if (fs.existsSync(p)) return p;
    }

    // Any JRE directory dropped under backend/jre11/ (the Windows dev setup).
    const bundled = path.resolve('jre11');
    if (fs.existsSync(bundled)) {
        for (const dir of fs.readdirSync(bundled)) {
            const p = path.join(bundled, dir, 'bin', exe);
            if (fs.existsSync(p)) return p;
        }
    }

    // On PATH. spawn() resolves it, so just report the bare name.
    const sep = process.platform === 'win32' ? ';' : ':';
    for (const dir of (process.env.PATH || '').split(sep)) {
        if (dir && fs.existsSync(path.join(dir, exe))) return exe;
    }
    return null;
}

/** Stop the Java consumer. Called on container shutdown so it is not orphaned. */
export function stopSwimConsumer() {
    if (!swimChild) return;
    try { swimChild.kill('SIGTERM'); } catch { /* already gone */ }
    swimChild = null;
}

export function startSwimConsumer() {
    if (!process.env.SWIM_CLIENT_URL || !process.env.SWIM_QUEUE_NAME) {
        console.warn("SWIM Consumer disabled: Missing credentials");
        return;
    }

    console.log(`Starting FAA SWIM TIBCO Proxy Consumer...`);
    startHeartbeat();

    const javaExe = resolveJava();
    if (!javaExe) {
        console.error('[SWIM] No Java runtime found. Set JAVA_HOME, put `java` on PATH,');
        console.error('[SWIM] or place a JRE under backend/jre11/. The Solace consumer needs one.');
        return;
    }

    const user = process.env.SWIM_USERNAME.replace('@ops', '');
    // Spawned directly, with no shell and no bin/run wrapper: the wrapper was
    // cmd.exe-only, and going through a shell meant every -D value had to carry
    // its own quotes (windowsVerbatimArguments). Passing argv straight to java
    // works the same on Windows and Linux and needs no quoting at all.
    const args = [
        `-DproviderUrl=${process.env.SWIM_CLIENT_URL}`,
        `-Dqueue=${process.env.SWIM_QUEUE_NAME}`,
        `-DconnectionFactory=${user}.CF`,
        `-Dusername=${user}`,
        `-Dpassword=${process.env.SWIM_PASSWORD}`,
        '-Dvpn=FDPS',
        '-Doutput=com.harris.cinnato.outputs.StdoutOutput',
        '-jar', path.join('lib', 'jumpstart-jar-with-dependencies.jar')
    ];

    const child = spawn(javaExe, args, { cwd: process.cwd() });
    swimChild = child;

    child.on('error', (err) => console.error('SWIM Proxy Spawn Error: ', err));

    let xmlBuffer = '';

    child.stdout.on('data', (data) => {
        xmlBuffer += data.toString();
        
        let match;
        const regex = /<\/[^>]*?MessageCollection>/i;
        while ((match = regex.exec(xmlBuffer)) !== null) {
            const endIdx = match.index + match[0].length;
            const fullXml = xmlBuffer.substring(0, endIdx);
            xmlBuffer = xmlBuffer.substring(endIdx); // flush the parsed portion
            
            if (!fullXml.includes('<?xml')) continue;
            
            try {
                // Split the full collection into individual messages so we don't accidentally merge flights and drop 90% of the packet!
                const messages = fullXml.split(/<\/?(?:[^>:]+:)?message\b/i);

                for (const msgXml of messages) {
                    if (!msgXml.includes('flightIdentification')) continue;

                    const $ = cheerio.load('<msg>' + msgXml, { xmlMode: true });

                    let callsignStr = null;
                    let sector = null;
                    // Raw ids and position, for the observatory. The display
                    // string above resolves facility aliases; the store wants
                    // the identifiers SWIM actually emitted.
                    let rawFacility = null, rawSector = null;
                    let lat = null, lon = null, altitude = null, posTs = null;

                    $('*').each((i, el) => {
                        const tagName = el.name ? el.name.toLowerCase() : '';
                        
                        // Extract callsign robustly
                        if (!callsignStr && tagName.includes('flightidentification')) {
                            callsignStr = $(el).attr('aircraftIdentification');
                        }
                        
                        // Extract Sector robustly
                        if (!sector && (tagName.includes('acceptingunit') || tagName.includes('controllingunit') || tagName.includes('receivingunit') || tagName.includes('transferringunit'))) {
                            const fac = $(el).attr('unitIdentifier');
                            const sec = $(el).attr('sectorIdentifier');
                            if (fac && sec) { sector = `${resolveFacility(fac)} Sector ${sec}`; rawFacility = fac; rawSector = sec; }
                        } else if (!sector && tagName === 'sector') {
                            const trkSector = $(el).text();
                            if (trkSector && trkSector.trim().length > 0) sector = trkSector.trim();
                        }

                        // <pos>41.861389 -77.016944</pos> inside the position block
                        if (lat === null && tagName === 'pos') {
                            const parts = $(el).text().trim().split(/\s+/).map(Number);
                            if (parts.length >= 2 && isFinite(parts[0]) && isFinite(parts[1])) {
                                lat = parts[0]; lon = parts[1];
                            }
                        }
                        if (altitude === null && tagName === 'altitude') {
                            const a = parseFloat($(el).text());
                            if (isFinite(a)) altitude = a;
                        }
                        if (posTs === null && tagName === 'position') {
                            const t = $(el).attr('positionTime') || $(el).attr('targetPositionTime');
                            if (t) { const d = Date.parse(t); if (!isNaN(d)) posTs = d; }
                        }
                    });

                    const callsignNode = callsignStr;

                    if (callsignNode && sector) {
                        // Skip FAA test/filler messages (AAA, BBB, CCC, etc.)
                        const rawFac = sector.split(' Sector')[0];
                        if (isJunkCode(rawFac)) continue;

                        const cs = callsignNode.toUpperCase();
                        flightSectorCache.set(cs, sector);
                        timestampCache.set(cs, Date.now());
                        
                        latestSwimEvents.unshift({
                            timestamp: new Date().toISOString(),
                            callsign: cs,
                            sector: sector,
                            rawTags: msgXml.substring(0, 150) + '...'
                        });
                        if (latestSwimEvents.length > 200) latestSwimEvents.pop();
                        
                        // Durable sample for the sector observatory. Only
                        // messages carrying a position can contribute a shape.
                        if (lat !== null && rawFacility && rawSector && !isJunkCode(rawFacility)) {
                            recordObservation({ ts: posTs || Date.now(), callsign: cs,
                                lat, lon, altitude, facility: rawFacility, sector: rawSector });
                        }

                        // Logging every update produced 257 MB in three hours,
                        // which made the log useless for diagnosing a stall.
                        // Counted here, summarised by the heartbeat below.
                        stats.updates++;
                        stats.lastCallsign = cs;
                        stats.lastSector = sector;
                    }
                }
            } catch (err) {}
        }
    });

    // The broker reports failures on stderr. Swallowing everything that isn't a
    // success message hid an expired subscription (401) for six months, so
    // surface anything that looks like a real failure.
    //
    // Three failures are fatal: retrying cannot fix them, and the Solace client
    // already retries ~2^31 times on its own. Each gets its own message, because
    // telling them apart is what makes them quick to diagnose:
    //   401 Unauthorized   - credentials/subscription rejected
    //   503 Queue Shutdown - credentials fine, FAA disabled the queue
    //   NameNotFound       - credentials fine, queue is not on THIS broker
    let fatal = null;

    const PORTAL = '[SWIM] Portal: https://portal.swim.faa.gov -> Subscriptions -> <yours> -> DETAILS\n';
    const CONFIG =
        `[SWIM]   SWIM_CLIENT_URL  = ${process.env.SWIM_CLIENT_URL}\n` +
        `[SWIM]   SWIM_USERNAME    = ${process.env.SWIM_USERNAME}\n` +
        `[SWIM]   SWIM_QUEUE_NAME  = ${process.env.SWIM_QUEUE_NAME}\n`;

    const FATAL = [
        {
            name: 'auth-401',
            match: /Error Response \(401\)|401: Unauthorized/,
            message:
                '\n[SWIM] AUTH FAILED - broker rejected the credentials (401 Unauthorized).\n' +
                PORTAL +
                '[SWIM] Check the Service Access Agreement is signed and not expired, and that\n' +
                '[SWIM] Connection Username / Password / JMS Connection URL match this config:\n' +
                CONFIG
        },
        {
            name: 'queue-shutdown-503',
            match: /503: Queue Shutdown|Queue Shutdown/,
            message:
                '\n[SWIM] QUEUE SHUTDOWN - login succeeded, but FAA has disabled this queue (503).\n' +
                '[SWIM] Usual cause: the subscription lapsed. FAA disables a subscription that has\n' +
                '[SWIM] not been connected to for 60 days, and deletes it roughly 30 days later.\n' +
                PORTAL +
                '[SWIM] Only FAA can re-enable it: scds@faa.gov, or\n' +
                '[SWIM] https://support.swim.faa.gov/hc/en-us/requests/new\n' +
                CONFIG
        },
        {
            name: 'queue-not-found',
            match: /NameNotFoundException|JNDI lookup of .* failed - not found/,
            message:
                '\n[SWIM] QUEUE NOT FOUND ON THIS BROKER - login succeeded, but the queue is not\n' +
                '[SWIM] here. Each subscription is assigned its own broker (ems1, ems2, ems4, ...).\n' +
                "[SWIM] A new subscription's queue will NOT resolve on an older one's broker, so\n" +
                '[SWIM] never carry SWIM_CLIENT_URL over from a previous subscription.\n' +
                PORTAL +
                '[SWIM] Copy JMS Connection URL verbatim into SWIM_CLIENT_URL. Current config:\n' +
                CONFIG +
                '[SWIM] (A newly approved subscription can also take a few minutes to provision.)\n'
        }
    ];

    child.stderr.on('data', (data) => {
        const errStr = data.toString();

        if (errStr.includes('Connected to host')) {
            console.log('Connected to FAA SWIM TIBCO Broker successfully!');
            return;
        }

        for (const f of FATAL) {
            if (f.match.test(errStr)) {
                if (!fatal) {
                    fatal = f.name;
                    console.error(f.message + '[SWIM] Not retrying - fix this, then restart.\n');
                    child.kill();
                }
                return;
            }
        }

        for (const line of errStr.split(/\r?\n/)) {
            if (/SEVERE|ERROR|Exception|not resolvable|refused/i.test(line)) {
                console.error(`[SWIM] ${line.trim()}`);
            }
        }
    });

    child.on('close', (code) => {
        if (fatal) {
            console.error(`[SWIM] Consumer stopped: ${fatal} (see above). Not reconnecting.`);
            return;
        }
        console.log(`SWIM Proxy disconnected with code ${code}. Reconnecting...`);
        setTimeout(startSwimConsumer, 5000);
    });
}
