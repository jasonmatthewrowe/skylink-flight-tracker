import 'dotenv/config';
import { spawn } from 'child_process';
import * as cheerio from 'cheerio';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { recordObservation } from './observatory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// In-memory cache: Maps Flight Callsign to Active Sector String
export const flightSectorCache = new Map();
export const timestampCache = new Map();
export const latestSwimEvents = [];
// The warm cache lives beside the database on the data volume, not next to
// the source. In a container /app is root-owned and the process runs as
// PUID:PGID, so a write under ./data was silently failing every minute and the
// cache never survived a restart.
// Resolved against this module rather than the process's working directory:
// 'data' only resolved correctly when the command happened to be launched
// from backend/. Identical to the old path in that case, correct elsewhere.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
const CACHE_FILE = path.join(DATA_DIR, 'flightCache.json');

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

const envNum = (name, d) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v >= 0 ? v : d;
};

/**
 * Supervisor tuning. A container is expected to run for months, so every
 * failure has to be survivable without someone noticing and restarting it.
 */
const RETRY_MIN_MS     = envNum('SWIM_RETRY_MIN_SECONDS', 5) * 1000;
const RETRY_MAX_MS     = envNum('SWIM_RETRY_MAX_SECONDS', 300) * 1000;
/** Diagnosed causes are fixed elsewhere (portal, FAA ticket, env var), so they
 *  are retried slowly rather than never — see scheduleRestart(). */
const BLOCKED_MIN_MS   = envNum('SWIM_BLOCKED_RETRY_MIN_MINUTES', 2) * 60_000;
const BLOCKED_MAX_MS   = envNum('SWIM_BLOCKED_RETRY_MAX_MINUTES', 30) * 60_000;
/** Kill a child that is connected but has gone quiet for this long. SFDPS
 *  carries US-wide traffic around the clock, so real silence means a wedged
 *  socket, not a lull. 0 disables the watchdog. */
const STALL_MS         = envNum('SWIM_STALL_MINUTES', 15) * 60_000;

/**
 * Echo every line the Java consumer writes to stderr, instead of only the ones
 * that look like failures.
 *
 * The filter at the end of the stderr handler admits SEVERE/ERROR/Exception and
 * little else, which is right for steady running - it exists because a failed
 * connect otherwise repeated the same twenty JNDI stack frames on every retry.
 * But the Solace client reports queue binding and flow activation at INFO, and
 * a flow that binds as an inactive standby - the state a second consumer lands
 * in on an exclusive queue - is not an error. So a consumer that connects and
 * is then handed nothing looks identical in the log to one that is working,
 * and the line that would say which is dropped before it is printed.
 *
 * Off by default, because on it is verbose. Turn it on to diagnose a feed that
 * connects and stays silent, and read the flow state directly.
 */
const LOG_RAW = /^(1|true|yes|on)$/i.test(process.env.SWIM_LOG_RAW || '');

/** How much of stdout to sample with SWIM_LOG_RAW, once per consumer start. */
const STDOUT_SAMPLE_BYTES = envNum('SWIM_LOG_SAMPLE_BYTES', 4000);

/**
 * Observable state of the feed, surfaced by /api/health. Without this a
 * container stuck in a retry loop looks identical to one that is merely idle.
 */
export const swimState = {
    configured: false,
    /** stopped | starting | connected | retrying | blocked | no-java | stopping */
    phase: 'stopped',
    connectedAt: null,
    lastMessageAt: null,
    /**
     * Bytes seen on the consumer's stdout, and when. Counted before any
     * parsing, so they answer a question lastMessageAt cannot: whether the
     * feed is delivering at all. lastMessageAt is stamped only once a position
     * has been extracted, so a queue sending something this parser does not
     * recognise reads exactly like a queue sending nothing - which sent a whole
     * evening's diagnosis after the FAA rather than the parser.
     */
    stdoutBytes: 0,
    lastStdoutAt: null,
    lastExitAt: null,
    lastExitCode: null,
    /** The diagnosed cause, if the broker named one: auth-401, 503, not-found. */
    blockedBy: null,
    lastError: null,
    attempts: 0,
    starts: 0,
    stallRestarts: 0,
    nextRetryAt: null
};

let retryTimer = null;
let stallTimer = null;
let stopping = false;
/** Consecutive failures, reset by a successful connect. Drives the backoff. */
let failures = 0;
/** Causes already explained in full, so the long message prints once. */
const explained = new Set();

function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
}

/**
 * Back off exponentially with jitter. Two ladders: a fast one for transient
 * trouble (a dropped socket, a DNS blip while the NAS is still booting) and a
 * slow one for a cause the broker has already named.
 *
 * Nothing is permanent. The previous version stopped reconnecting for good on
 * 401, 503 and NameNotFound, which is wrong for a long-running service: all
 * three are repaired somewhere else — a password corrected in the portal, FAA
 * re-enabling a lapsed queue, a corrected SWIM_CLIENT_URL — and when the repair
 * lands the feed should come back by itself. A process that has given up needs
 * a human to spot it first, and a subscription dies after 60 days of exactly
 * that. The diagnosis still prints in full the first time, and the state stays
 * visible in /api/health so the container reads unhealthy throughout.
 */
function scheduleRestart(reason) {
    if (stopping) return;

    const blocked = !!swimState.blockedBy;
    const [min, max] = blocked ? [BLOCKED_MIN_MS, BLOCKED_MAX_MS] : [RETRY_MIN_MS, RETRY_MAX_MS];
    const backoff = Math.min(max, min * 2 ** Math.min(failures, 10));
    const delay = Math.round(backoff * (0.8 + Math.random() * 0.4));   // +/-20% jitter

    swimState.phase = blocked ? 'blocked' : 'retrying';
    swimState.nextRetryAt = Date.now() + delay;

    const secs = Math.round(delay / 1000);
    const when = secs >= 120 ? `${Math.round(secs / 60)} min` : `${secs}s`;
    console.log(`[SWIM] ${reason}; reconnecting in ${when} (attempt ${swimState.attempts + 1}` +
                `${blocked ? `, blocked by ${swimState.blockedBy}` : ''})`);

    retryTimer = setTimeout(() => { retryTimer = null; startSwimConsumer(); }, delay);
    retryTimer.unref?.();
}

/**
 * Restart a child that is alive but no longer delivering. The Solace client
 * retries internally and can sit on a half-open socket indefinitely, in which
 * case nothing above ever sees an error — the messages just stop.
 */
function startStallWatchdog() {
    if (stallTimer || STALL_MS <= 0) return;
    stallTimer = setInterval(() => {
        if (stopping || !swimChild || swimState.phase !== 'connected') return;
        const since = swimState.lastMessageAt || swimState.connectedAt;
        if (!since || Date.now() - since < STALL_MS) return;

        const quietMin = Math.round((Date.now() - since) / 60_000);
        console.error(`[SWIM] no messages for ${quietMin} min - restarting the consumer`);
        swimState.stallRestarts++;
        swimState.lastError = { name: 'stalled', at: Date.now(), detail: `${quietMin} min without a message` };
        try { swimChild.kill('SIGKILL'); } catch { /* already gone */ }
    }, Math.max(60_000, Math.round(STALL_MS / 5)));
    stallTimer.unref?.();
}

/** A snapshot for /api/health, with the clock-dependent bits resolved. */
export function swimStatus() {
    const now = Date.now();
    return {
        ...swimState,
        feedAgeSeconds: swimState.lastMessageAt ? Math.round((now - swimState.lastMessageAt) / 1000) : null,
        retryInSeconds: swimState.nextRetryAt ? Math.max(0, Math.round((swimState.nextRetryAt - now) / 1000)) : null,
        config: {
            retryMinSeconds: RETRY_MIN_MS / 1000,
            retryMaxSeconds: RETRY_MAX_MS / 1000,
            blockedRetryMaxMinutes: BLOCKED_MAX_MS / 60_000,
            stallMinutes: STALL_MS / 60_000,
            logRaw: LOG_RAW
        }
    };
}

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

/**
 * Stop the Java consumer. Called on container shutdown so it is not orphaned,
 * and it must also cancel the pending retry: otherwise a restart timer fires
 * during shutdown and spawns a child nothing will ever reap.
 */
export function stopSwimConsumer() {
    stopping = true;
    swimState.phase = 'stopping';
    clearTimers();
    if (!swimChild) return;
    try { swimChild.kill('SIGTERM'); } catch { /* already gone */ }
    swimChild = null;
}

export function startSwimConsumer() {
    const required = ['SWIM_CLIENT_URL', 'SWIM_QUEUE_NAME', 'SWIM_USERNAME', 'SWIM_PASSWORD'];
    const missing = required.filter(k => !process.env[k]);
    if (missing.length) {
        // Not an error state: a container with no subscription still serves the
        // map and API from what is already collected. /api/health reports it as
        // idle rather than degraded, so it does not sit permanently unhealthy.
        swimState.configured = false;
        swimState.phase = 'stopped';
        swimState.lastError = { name: 'not-configured', at: Date.now(), detail: `missing ${missing.join(', ')}` };
        console.warn(`SWIM Consumer disabled: missing ${missing.join(', ')}`);
        return;
    }
    swimState.configured = true;
    stopping = false;

    console.log(`Starting FAA SWIM TIBCO Proxy Consumer...`);
    startHeartbeat();
    startStallWatchdog();

    const javaExe = resolveJava();
    if (!javaExe) {
        swimState.phase = 'no-java';
        swimState.lastError = { name: 'no-java', at: Date.now(), detail: 'no JRE on JAVA_HOME, jre11/ or PATH' };
        console.error('[SWIM] No Java runtime found. Set JAVA_HOME, put `java` on PATH,');
        console.error('[SWIM] or place a JRE under backend/jre11/. The Solace consumer needs one.');
        return;
    }

    swimState.phase = 'starting';
    swimState.attempts++;
    swimState.nextRetryAt = null;
    // Cleared per attempt: the broker re-reports a cause that still applies, so
    // a fixed one stops pinning the feed to the slow retry ladder.
    swimState.blockedBy = null;

    const user = process.env.SWIM_USERNAME.replace('@ops', '');
    // Spawned directly, with no shell and no bin/run wrapper: the wrapper was
    // cmd.exe-only, and going through a shell meant every -D value had to carry
    // its own quotes (windowsVerbatimArguments). Passing argv straight to java
    // works the same on Windows and Linux and needs no quoting at all.
    // Absolute, so the child does not depend on the parent's working directory.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const jarPath = path.join(here, 'lib', 'jumpstart-jar-with-dependencies.jar');
    const log4jPath = path.join(here, 'data', 'log4j2-stderr.xml');

    const args = [
        // The jar's bundled log4j config appends to a rolling ./log/messages.log,
        // which in a container is an unwritable directory - every start emitted a
        // wall of "Permission denied" and plugin stack traces, once per reconnect
        // attempt. Where it can write, the policy is 100 MB x 10 files of
        // diagnostics we already have on the process's own streams. Both property
        // names are passed because log4j2 renamed it at 2.10.
        `-Dlog4j2.configurationFile=${log4jPath}`,
        `-Dlog4j.configurationFile=${log4jPath}`,
        `-DproviderUrl=${process.env.SWIM_CLIENT_URL}`,
        `-Dqueue=${process.env.SWIM_QUEUE_NAME}`,
        `-DconnectionFactory=${user}.CF`,
        `-Dusername=${user}`,
        `-Dpassword=${process.env.SWIM_PASSWORD}`,
        '-Dvpn=FDPS',
        '-Doutput=com.harris.cinnato.outputs.StdoutOutput',
        '-jar', jarPath
    ];

    const child = spawn(javaExe, args, { cwd: process.cwd() });
    swimChild = child;
    swimState.starts++;
    swimState.stdoutBytes = 0;      // these describe the running child, not a past one
    swimState.lastStdoutAt = null;

    child.on('error', (err) => {
        swimState.lastError = { name: 'spawn-failed', at: Date.now(), detail: err.message };
        console.error('SWIM Proxy Spawn Error: ', err);
    });

    let xmlBuffer = '';
    let sampled = 0;

    child.stdout.on('data', (data) => {
        const chunk = data.toString();
        swimState.stdoutBytes += chunk.length;
        swimState.lastStdoutAt = Date.now();

        // With SWIM_LOG_RAW, a bounded sample of what the feed is actually
        // sending. stdout carries the SFDPS XML, and nothing else ever shows
        // it: a message the parser below does not recognise is dropped without
        // a trace, and /api/health then reports 'no message yet' - the same
        // thing it reports when the queue is empty. Those two look identical
        // from outside and are not the same problem at all.
        //
        // Hard-capped, because this stream runs at megabytes a minute.
        if (LOG_RAW && sampled < STDOUT_SAMPLE_BYTES) {
            const take = chunk.slice(0, STDOUT_SAMPLE_BYTES - sampled);
            sampled += take.length;
            for (const line of take.split(/\r?\n/)) {
                if (line.trim()) console.error(`[SWIM:stdout] ${line}`);
            }
            if (sampled >= STDOUT_SAMPLE_BYTES) {
                console.error(`[SWIM:stdout] (sample complete: ${sampled} bytes; no more will be logged)`);
            }
        }

        xmlBuffer += chunk;
        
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
                        swimState.lastMessageAt = Date.now();
                        if (swimState.phase !== 'connected') {
                            swimState.phase = 'connected';
                            swimState.connectedAt ??= Date.now();
                            swimState.blockedBy = null;
                            failures = 0;
                        }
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

        // Echoed before anything else and without returning: the branches below
        // each consume the chunk they match, and a chunk carrying 'Connected to
        // host' can carry the flow lines after it too. Filtering at all defeats
        // the purpose of asking for the raw stream, so this takes it whole,
        // stack frames included, and leaves the state tracking untouched.
        if (LOG_RAW) {
            for (const line of errStr.split(/\r?\n/)) {
                if (line.trim()) console.error(`[SWIM:raw] ${line}`);
            }
        }

        if (errStr.includes('Connected to host')) {
            console.log('Connected to FAA SWIM TIBCO Broker successfully!');
            swimState.phase = 'connected';
            swimState.connectedAt = Date.now();
            swimState.blockedBy = null;
            swimState.lastError = null;
            failures = 0;             // a good connect resets the backoff ladder
            explained.clear();
            return;
        }

        for (const f of FATAL) {
            if (f.match.test(errStr)) {
                if (swimState.blockedBy !== f.name) {
                    swimState.blockedBy = f.name;
                    swimState.lastError = { name: f.name, at: Date.now(), detail: errStr.trim().slice(0, 300) };
                    // The full diagnosis once per cause; after that a one-liner,
                    // so months of retries do not bury the log.
                    if (explained.has(f.name)) {
                        console.error(`[SWIM] still ${f.name} - see the diagnosis above.`);
                    } else {
                        explained.add(f.name);
                        console.error(f.message +
                            '[SWIM] Retrying slowly until this is fixed; the container stays unhealthy\n' +
                            '[SWIM] until the feed returns, and recovers on its own once it does.\n');
                    }
                    try { child.kill(); } catch { /* already gone */ }
                }
                return;
            }
        }

        // Echo the failure, but not the stack trace under it: the frames are
        // always the same Solace JNDI path and they are what turned a single
        // failed connect into twenty lines of log, every retry, for months.
        let echoed = 0;
        for (const line of errStr.split(/\r?\n/)) {
            if (/^\s*(at\s|\.\.\.\s*\d+\s+more)/.test(line)) continue;
            if (!/SEVERE|ERROR|Exception|not resolvable|refused/i.test(line)) continue;
            if (++echoed > 4) { console.error('[SWIM] (further lines suppressed)'); break; }
            console.error(`[SWIM] ${line.trim()}`);
        }
    });

    child.on('close', (code) => {
        if (swimChild === child) swimChild = null;
        swimState.lastExitAt = Date.now();
        swimState.lastExitCode = code;
        if (swimState.phase === 'connected') swimState.connectedAt = null;
        failures++;
        scheduleRestart(swimState.blockedBy
            ? `consumer stopped (${swimState.blockedBy})`
            : `consumer exited with code ${code}`);
    });
}
