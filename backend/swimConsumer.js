import 'dotenv/config';
import { spawn } from 'child_process';
import * as cheerio from 'cheerio';
import path from 'path';
import fs from 'fs';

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

export function startSwimConsumer() {
    if (!process.env.SWIM_CLIENT_URL || !process.env.SWIM_QUEUE_NAME) {
        console.warn("SWIM Consumer disabled: Missing credentials");
        return;
    }

    console.log(`Starting FAA SWIM TIBCO Proxy Consumer...`);

    const javaBinPath = path.resolve('jre11', 'jdk-11.0.30+7-jre', 'bin');
    
    const args = [
        `"-DproviderUrl=${process.env.SWIM_CLIENT_URL}"`,
        `"-Dqueue=${process.env.SWIM_QUEUE_NAME}"`,
        `"-DconnectionFactory=${process.env.SWIM_USERNAME.replace('@ops','')}.CF"`,
        `"-Dusername=${process.env.SWIM_USERNAME.replace('@ops','')}"`,
        `"-Dpassword=${process.env.SWIM_PASSWORD}"`,
        `"-Dvpn=FDPS"`,
        `"-Doutput=com.harris.cinnato.outputs.StdoutOutput"`
    ];

    const child = spawn('cmd.exe', ['/c', 'bin\\run.bat', ...args], {
        cwd: process.cwd(),
        windowsVerbatimArguments: true,
        env: { ...process.env, PATH: javaBinPath + ";" + process.env.PATH }
    });

    child.on('error', (err) => console.error("SWIM Proxy Spawn Error: ", err));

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
                            if (fac && sec) sector = `${resolveFacility(fac)} Sector ${sec}`;
                        } else if (!sector && tagName === 'sector') {
                            const trkSector = $(el).text();
                            if (trkSector && trkSector.trim().length > 0) sector = trkSector.trim();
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
                        
                        console.log(`[SWIM] Updated ${cs} -> Active Sector: ${sector}`);
                    }
                }
            } catch (err) {}
        }
    });

    // The broker reports auth failures on stderr. Swallowing everything that
    // isn't a success message hid an expired subscription (401) for six months,
    // so surface anything that looks like a real failure.
    let authFailed = false;

    child.stderr.on('data', (data) => {
        const errStr = data.toString();

        if (errStr.includes('Connected to host')) {
            console.log('Connected to FAA SWIM TIBCO Broker successfully!');
            return;
        }

        // 401 means the credentials/subscription are rejected. Retrying cannot
        // fix that, and the Solace client already retries ~2 billion times.
        if (/Error Response \(401\)|401: Unauthorized/.test(errStr)) {
            if (!authFailed) {
                authFailed = true;
                console.error(
                    '\n[SWIM] AUTH FAILED - broker rejected the credentials (401 Unauthorized).\n' +
                    '[SWIM] Check, in the SWIFT portal (https://portal.swim.faa.gov):\n' +
                    '[SWIM]   - the Service Access Agreement is signed and not expired\n' +
                    `[SWIM]   - JMS Connection URL matches SWIM_CLIENT_URL (${process.env.SWIM_CLIENT_URL})\n` +
                    `[SWIM]   - Connection Username matches SWIM_USERNAME (${process.env.SWIM_USERNAME})\n` +
                    '[SWIM]   - Connection Password matches SWIM_PASSWORD\n' +
                    '[SWIM] Not retrying - fix the subscription, then restart.\n'
                );
                child.kill();
            }
            return;
        }

        for (const line of errStr.split(/\r?\n/)) {
            if (/SEVERE|ERROR|Exception|not resolvable|refused/i.test(line)) {
                console.error(`[SWIM] ${line.trim()}`);
            }
        }
    });

    child.on('close', (code) => {
        if (authFailed) {
            console.error('[SWIM] Consumer stopped: authentication failure (see above).');
            return;
        }
        console.log(`SWIM Proxy disconnected with code ${code}. Reconnecting...`);
        setTimeout(startSwimConsumer, 5000);
    });
}
