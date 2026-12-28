import express from 'express';
import cors from 'cors';
import { fetchFlight, fetchFromRadar } from 'flightradar24-client';
import fs from 'fs';
import * as turf from '@turf/turf';
import * as cheerio from 'cheerio';
import { parseSct2File } from './sct2Parser.js';
import { startSwimConsumer, stopSwimConsumer, swimStatus, flightSectorCache, timestampCache } from './swimConsumer.js';
import { getLiveAtcUrl } from './data/liveatcFeeds.js';
import { getFaaFrequency, getTraconFrequency } from './data/faaFrequencies.js';
import { candidateFrequencies, candidateFrequenciesForSector } from './data/sectorFrequency.js';
import * as sectorGeometry from './data/sectorGeometry.js';
import { predictNextSector, graphAvailable, graphMeta } from './data/handoffGraph.js';
import { startMaintenance, stopMaintenance, maintenanceState, rebuildArtifacts } from './maintenance.js';
import { observatoryStats, closeObservatory, flushBuffers } from './observatory.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

import axios from 'axios';

const app = express();
app.use(cors());
app.use(express.json());

// Start live FAA ingestion
startSwimConsumer();

// Load Real-World Center Frequencies (VATSpy)
const centerFrequenciesMap = new Map();
const sectorFrequencyMap = new Map(); // key: "ZDV_28" -> { name, freq }
import('https').then(https => {
    const req = https.get('https://raw.githubusercontent.com/vatsimnetwork/vatspy-data-project/master/VATSpy.dat', (res) => {
        if (res.statusCode !== 200) {
            console.error(`[VATSpy] Download failed: HTTP ${res.statusCode} - sector frequencies unavailable`);
            res.resume();
            return;
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
            let parsingATC = false;
            for (const line of data.split(/\r?\n/)) {
                if (line.startsWith('[ATC]')) { parsingATC = true; continue; }
                if (line.startsWith('[')) { parsingATC = false; continue; }
                if (parsingATC && line.trim()) {
                    const parts = line.split('|');
                    // Format: ZAU_14_CTR|124.320|ZAU|14
                    if (parts.length >= 4 && parts[0].includes('_CTR')) {
                        const rootIcao = 'K' + parts[2]; // ZAU -> KZAU
                        const centerCode = parts[2];     // ZAU
                        const sectorNum = parts[3];      // 14
                        const freq = parts[1];
                        const name = parts[0];
                        
                        if (!centerFrequenciesMap.has(rootIcao)) centerFrequenciesMap.set(rootIcao, []);
                        centerFrequenciesMap.get(rootIcao).push({ name, freq, sector: sectorNum });

                        // Sector-level lookup: "ZAU_14" -> { name, freq }
                        sectorFrequencyMap.set(`${centerCode}_${sectorNum}`, { name, freq });
                    }
                }
            }
            if (sectorFrequencyMap.size === 0) {
                // VATSpy.dat dropped its [ATC] section upstream; the file now only
                // carries [Airports] [Countries] [FIRs] [IDL] [UIRs]. Sector
                // frequencies fall back to data/faaFrequencies.js, which is partial.
                console.warn('[VATSpy] No [ATC] section in VATSpy.dat - upstream format changed.');
                console.warn('[VATSpy] Sector frequencies now come only from data/faaFrequencies.js (partial coverage).');
            } else {
                console.log(`[VATSpy] Loaded ${sectorFrequencyMap.size} sector frequencies across ${centerFrequenciesMap.size} centers`);
            }
        });
    });
    req.on('error', (e) => {
        console.error(`[VATSpy] Download error: ${e.message} - sector frequencies unavailable`);
    });
});

// Load Inner Subsectors (ZKC Mock for MVP)
const subSectorsMap = new Map();
try {
    const zkcSub = parseSct2File(path.join(__dirname, 'data', 'ZKC.sct2'));
    if (zkcSub) {
        subSectorsMap.set('KZKC', zkcSub);
        subSectorsMap.set('ZKC', zkcSub);
    }
} catch (e) {
    console.error('Failed to load subsectors:', e.message);
}

// Load VATSpy Boundaries.
//
// Resolved against this module, not the process's working directory. The old
// './data/...' only ever worked because the container's WORKDIR happens to be
// /app and dev runs happen to start in backend/; from anywhere else this threw
// an unhandled ENOENT during module evaluation, before the listener existed, so
// the server died at import with a bare stack and no stated cause. Same bug
// class as the frequency tables, which silently served an empty table instead.
//
// Fatal rather than degraded, unlike the sector polygons: every position lookup
// walks these boundaries to find its ARTCC, and the file ships in both the repo
// and the image, so a missing copy is a broken install and not merely an
// unseeded one. Fail with a cause that says what to do about it.
const BOUNDARIES_PATH = path.join(__dirname, 'data', 'Boundaries.geojson');
let boundaries;
try {
    boundaries = JSON.parse(fs.readFileSync(BOUNDARIES_PATH, 'utf-8'));
} catch (e) {
    console.error(`[FATAL] Cannot load ARTCC boundaries from ${BOUNDARIES_PATH}: ${e.message}`);
    console.error('        This file ships with the image and the repository. Re-pull the image,');
    console.error('        or restore backend/data/Boundaries.geojson from git.');
    process.exit(1);
}

// Fix unclosed rings in VATSpy GeoJSON
for (const feature of boundaries.features) {
    if (feature.geometry && feature.geometry.type === 'Polygon') {
        feature.geometry.coordinates.forEach(ring => {
            if (ring.length > 0) {
                const first = ring[0];
                const last = ring[ring.length - 1];
                if (first[0] !== last[0] || first[1] !== last[1]) {
                    ring.push([...first]);
                }
            }
        });
    } else if (feature.geometry && feature.geometry.type === 'MultiPolygon') {
        feature.geometry.coordinates.forEach(poly => {
            poly.forEach(ring => {
                if (ring.length > 0) {
                    const first = ring[0];
                    const last = ring[ring.length - 1];
                    if (first[0] !== last[0] || first[1] !== last[1]) {
                        ring.push([...first]);
                    }
                }
            });
        });
    }
}

app.get('/api/track', async (req, res) => {
    try {
        const { flight } = req.query;
        if (!flight) {
            return res.status(400).json({ error: 'Flight number is required (e.g. UA123)' });
        }

        // 1. Fetch flight data
        // Swap broken library for direct API boundary sweeps to guarantee US coverage
        const getRaw = async (n, s, w, e) => {
            try {
                const res = await axios.get(`https://data-cloud.flightradar24.com/zones/fcgi/feed.js?bounds=${n},${s},${w},${e}&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=1&air=1&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=1`, {
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                const j = res.data;
                const flights = [];
                for (const key of Object.keys(j)) {
                    if (key !== 'full_count' && key !== 'version' && key !== 'stats') {
                        const f = j[key];
                        flights.push({
                            id: key,
                            latitude: f[1],
                            longitude: f[2],
                            heading: f[3],
                            altitude: f[4],
                            speed: f[5],
                            callsign: f[16],
                            origin: f[11],
                            destination: f[12]
                        });
                    }
                }
                return flights;
            } catch (err) { return []; }
        };

        const [nw, ne, sw, se] = await Promise.all([
            getRaw(50, 37, -125, -95),
            getRaw(50, 37, -95, -66),
            getRaw(37, 24, -125, -95),
            getRaw(37, 24, -95, -66)
        ]);
        
        const flights = [...nw, ...ne, ...sw, ...se];
        
        let targetFlight = flights.find(f => 
            (f.callsign && f.callsign.toLowerCase().includes(flight.toLowerCase())) || 
            (f.flight && f.flight.toLowerCase().includes(flight.toLowerCase()))
        );
        
        if (!targetFlight) {
            return res.status(404).json({ error: `Flight ${flight} not found in the air right now.` });
        }

        // 2. Identify the ARTCC
        const { latitude, longitude, altitude, heading, origin, destination } = targetFlight;
        const pt = turf.point([longitude, latitude]);
        
        let currentArtcc = null;
        for (const feature of boundaries.features) {
            if (feature.geometry.type === 'Polygon' || feature.geometry.type === 'MultiPolygon') {
                if (turf.booleanPointInPolygon(pt, feature)) {
                    currentArtcc = feature;
                    break;
                }
            }
        }

        // 3. Sub-Sector Check (SWIM Primary, Fallback to sct2 geometry if loaded)
        let activeSubSector = null;
        
        // Check real-time FAA data first
        const callsign = targetFlight.callsign ? targetFlight.callsign.toUpperCase() : null;
        if (callsign && flightSectorCache.has(callsign)) {
            activeSubSector = flightSectorCache.get(callsign);
        } else if (currentArtcc && currentArtcc.properties.id) {
            // Fallback manual geometry if FAA hasn't updated yet
            const innerCollection = subSectorsMap.get(currentArtcc.properties.id);
            if (innerCollection) {
                for (const sub of innerCollection.features) {
                    try {
                        if (turf.booleanPointInPolygon(pt, sub)) {
                            activeSubSector = sub.properties.name;
                            break;
                        }
                    } catch(e) {}
                }
            }
        }

        // 4. Construct LiveATC Query
        // For US Centers (e.g. KZAU), LiveATC usually indexes them by the 3-letter code (e.g. ZAU).
        let icaoId = currentArtcc ? currentArtcc.properties.id : null;
        if (icaoId && icaoId.length === 4 && icaoId.startsWith('KZ')) {
            icaoId = icaoId.substring(1); // 'KZAU' -> 'ZAU'
        }
        
        let liveAtcLink = icaoId ? `https://www.liveatc.net/search/?icao=${icaoId}` : null;
        
        // LiveATC is linked to, never fetched. Their Terms of Use prohibit
        // scraping, and audio streams may not be used in third-party products.
        // This previously launched headless Chrome with a spoofed user agent
        // and AutomationControlled disabled to get past Cloudflare; that was a
        // TOU violation and has been removed. Users click through to LiveATC.
        const scrapedFeeds = [];

        let phase = 'Enroute Center';
        let suggestedLink = liveAtcLink;
        let traconInfo = null;

        if (altitude < 18000) {
            if (altitude < 5000) {
                phase = 'Tower / Ground';
            } else if (altitude < 12000) {
                phase = 'Departure / Approach Control';
            } else {
                phase = 'Transitioning (Climb/Descent)';
            }
            // Determine if closer to origin or destination to pick the right TRACON
            // Simple heuristic: if we have both, check which airport's TRACON we need
            // For now surface both so the user can identify the relevant one
            const originTracon = origin ? getTraconFrequency('K' + origin) || getTraconFrequency(origin) : null;
            const destTracon = destination ? getTraconFrequency('K' + destination) || getTraconFrequency(destination) : null;
            traconInfo = { origin: originTracon, destination: destTracon };
        }

        const matchedLiveAtcUrl = getLiveAtcUrl(
            activeSubSector,
            currentArtcc ? currentArtcc.properties.id : null
        );

        // Frequency lookup: FAA hardcoded table first, VATSpy as fallback
        let sectorFrequency = null;
        if (activeSubSector) {
            sectorFrequency = getFaaFrequency(activeSubSector);
            if (!sectorFrequency) {
                const sfMatch = activeSubSector.match(/^([A-Z]{3})\s+Sector\s+(\d+)/i);
                if (sfMatch) {
                    const sfKey = `${sfMatch[1].toUpperCase()}_${sfMatch[2]}`;
                    sectorFrequency = sectorFrequencyMap.get(sfKey) || null;
                }
            }
        }

        // NASR has no sector->frequency mapping, so when the curated table
        // misses we offer the nearest same-stratum frequencies for the center
        // as a ranked shortlist, each with a LiveATC search link to try.
        // Altitude band drives both the frequency stratum and which slice of
        // the handoff graph to predict from.
        const band = altitude >= 34000 ? 'SUPER' : altitude >= 24000 ? 'HIGH' : 'LOW';

        let freqCandidates = [];
        if (!sectorFrequency && activeSubSector && targetFlight) {
            // Prefer transmitters inside this sector's own polygon; fall back
            // to nearest-to-aircraft when the sector was never observed.
            const m = activeSubSector.match(/^([A-Z0-9]{3})\s+Sector\s+([A-Z0-9]+)$/i);
            try {
                if (m) {
                    freqCandidates = candidateFrequenciesForSector(
                        m[1].toUpperCase(), m[2].toUpperCase(), band, 5,
                        { lat: targetFlight.latitude, lon: targetFlight.longitude });
                } else {
                    const fac = (activeSubSector.match(/^([A-Z]{3})/) || [])[1];
                    if (fac && targetFlight.latitude != null) {
                        freqCandidates = candidateFrequencies(
                            fac, targetFlight.latitude, targetFlight.longitude, band, 5);
                    }
                }
            } catch (e) { freqCandidates = []; }
        }

        // TOU-clean: hand the user a LiveATC search link for the frequency.
        // Generating a URL is not scraping; nothing is fetched from LiveATC.
        const liveAtcFreqSearch = sectorFrequency && sectorFrequency.freq
            ? `https://www.liveatc.net/search/f.php?freq=${encodeURIComponent(sectorFrequency.freq)}`
            : null;

        // Where this flight is most likely handed off next, from the observed
        // handoff graph. Band-specific when that band has enough evidence.
        const nextSectors = activeSubSector
            ? predictNextSector(activeSubSector, {
                band,
                lat: targetFlight.latitude,
                lon: targetFlight.longitude,
                limit: 3
            })
            : null;

        res.json({
            flight: targetFlight,
            atc: {
                phase,
                band,
                nextSectors,
                artcc: currentArtcc ? currentArtcc.properties : null,
                activeSubSector: activeSubSector,
                sectorTimestamp: callsign ? timestampCache.get(callsign) || null : null,
                sectorFrequency,
                liveAtcFreqSearch,
                freqCandidates,
                traconInfo,
                matchedLiveAtcUrl,
                fallbackFrequencies: currentArtcc && !activeSubSector ? centerFrequenciesMap.get(currentArtcc.properties.id) : null,
                suggestedLiveAtcSearch: suggestedLink,
                originSearch: origin ? `https://www.liveatc.net/search/?icao=${origin}` : null,
                destinationSearch: destination ? `https://www.liveatc.net/search/?icao=${destination}` : null,
                feeds: scrapedFeeds
            }
        });

    } catch (e) {
        console.error(e);
        res.status(500).json({ error: e.message });
    }
});
app.post('/api/search', async (req, res) => {
    try {
        const { origin, destination, airline } = req.body;
        
        if (!origin && !destination && !airline) {
            return res.status(400).json({ error: 'Please provide at least one search criteria (origin, destination, or airline).' });
        }

        const getRaw = async (n, s, w, e) => {
            try {
                const res = await axios.get(`https://data-cloud.flightradar24.com/zones/fcgi/feed.js?bounds=${n},${s},${w},${e}&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=0&air=1&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=1`, {
                    headers: { 'User-Agent': 'Mozilla/5.0' }
                });
                const j = res.data;
                const flights = [];
                for (const key of Object.keys(j)) {
                    if (key !== 'full_count' && key !== 'version' && key !== 'stats') {
                        const f = j[key];
                        flights.push({
                            id: key,
                            latitude: f[1],
                            longitude: f[2],
                            heading: f[3],
                            altitude: f[4],
                            speed: f[5],
                            aircraft: f[8],
                            callsign: f[16] || f[13],
                            origin: f[11],
                            destination: f[12]
                        });
                    }
                }
                return flights;
            } catch (err) { return []; }
        };

        const [nw, ne, sw, se] = await Promise.all([
            getRaw(50, 37, -125, -95),
            getRaw(50, 37, -95, -66),
            getRaw(37, 24, -125, -95),
            getRaw(37, 24, -95, -66)
        ]);
        
        const allFlights = [...nw, ...ne, ...sw, ...se];
        
        const matchingFlights = allFlights.filter(f => {
            if (origin && origin.trim() !== '') {
                if (!f.origin || !f.origin.toUpperCase().includes(origin.toUpperCase())) return false;
            }
            if (destination && destination.trim() !== '') {
                if (!f.destination || !f.destination.toUpperCase().includes(destination.toUpperCase())) return false;
            }
            if (airline && airline.trim() !== '') {
                if (!f.callsign || !f.callsign.toUpperCase().startsWith(airline.toUpperCase())) return false;
            }
            return true;
        });

        // Filter out flights on the ground (altitude near 0) if desired, but let's keep all for now
        res.json({ flights: matchingFlights });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: e.message });
    }
});

import { latestSwimEvents } from './swimConsumer.js';
app.get('/api/data', (req, res) => {
    let html = `
    <!DOCTYPE html>
    <html>
    <head>
        <title>SWIM Raw Data Stream</title>
        <style>
            body { font-family: -apple-system, sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; }
            h1 { color: #38bdf8; }
            table { width: 100%; border-collapse: collapse; margin-top: 20px; font-family: monospace; font-size: 14px; }
            th, td { padding: 12px; text-align: left; border-bottom: 1px solid #334155; }
            th { background: #1e293b; color: #fbbf24; font-weight: bold; }
            tr:hover { background: #1e293b; }
            .raw-xml { color: #9ca3af; font-size: 12px; max-width: 400px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: inline-block; }
            .stats { background: #1e293b; padding: 15px; border-radius: 8px; border-left: 4px solid #10b981; display: inline-block; }
            .callsign { color: #38bdf8; font-weight: bold; }
        </style>
    </head>
    <body>
        <h1>Raw SWIM Data Stream</h1>
        <div class="stats">
            <strong>Active Sector Maps in Cache:</strong> ${flightSectorCache.size} Flights
        </div>
        <table>
            <thead>
                <tr>
                    <th>Timestamp (Local)</th>
                    <th>Callsign</th>
                    <th>Sector Assignment</th>
                    <th>Raw XML Tag Fragment</th>
                </tr>
            </thead>
            <tbody>
                ${latestSwimEvents.map(ev => `
                    <tr>
                        <td>${new Date(ev.timestamp).toLocaleTimeString()}</td>
                        <td class="callsign">${ev.callsign}</td>
                        <td>${ev.sector}</td>
                        <td><span class="raw-xml">${ev.rawTags.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</span></td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
    </body>
    </html>
    `;
    res.send(html);
});

// ---------------------------------------------------------------------------
// Sector observatory: polygons derived from observed SWIM track positions.
// ---------------------------------------------------------------------------

/**
 * GET /api/sectors?band=SUPER&facility=ZAU
 * Returns observed sector polygons. Band is required in practice because
 * sectors overlap vertically - without it the map is an unreadable pile.
 */
app.get('/api/sectors', (req, res) => {
    if (!sectorGeometry.available()) {
        return res.status(503).json({
            error: 'Sector polygons not built yet. Run: node buildSectorMap.js'
        });
    }

    const band = (req.query.band || '').toUpperCase();
    const facility = (req.query.facility || '').toUpperCase();
    const VALID_BANDS = ['LOW', 'HIGH', 'SUPER'];
    if (band && !VALID_BANDS.includes(band)) {
        return res.status(400).json({ error: `band must be one of ${VALID_BANDS.join(', ')}` });
    }

    const features = sectorGeometry.featuresFor(band, facility);
    res.json({
        type: 'FeatureCollection',
        meta: { band: band || 'ALL', facility: facility || 'ALL', count: features.length },
        features
    });
});

/** GET /api/sectors/meta - what the observatory actually covers. */
app.get('/api/sectors/meta', (req, res) => {
    const s = sectorGeometry.summary();
    res.json({
        polygons: s.polygons,
        error: s.error,
        handoffGraph: graphAvailable() ? graphMeta() : null,
        facilities: s.facilities
    });
});

/**
 * GET /api/handoffs?sector=ZAU/76&band=SUPER
 * Direct next-sector lookup, independent of any live flight.
 */
app.get('/api/handoffs', (req, res) => {
    const { sector, band, lat, lon } = req.query;
    if (!sector) return res.status(400).json({ error: 'sector is required, e.g. ZAU/76 or "ZAU Sector 76"' });
    const result = predictNextSector(sector, {
        band: band ? String(band).toUpperCase() : undefined,
        lat: lat != null ? Number(lat) : undefined,
        lon: lon != null ? Number(lon) : undefined,
        limit: Number(req.query.limit) || 5
    });
    res.json(result);
});

// ---------------------------------------------------------------- health
// A container needs a cheap, dependency-free liveness signal, and for this
// service "up" is not the useful question: the process can be running, the port
// open and the API answering perfectly while the SWIM feed is dead, which is
// the failure that actually matters.
//
// Three outcomes, because an unconfigured container is not a broken one:
//
//   ok        the feed is delivering, or it is still inside the boot grace.
//   idle      no SWIM credentials are set. 200: serving the collected map and
//             API is exactly what this container was asked to do. The previous
//             version answered 503 here, so an unconfigured container sat
//             permanently unhealthy in the Unraid UI with nothing wrong.
//   degraded  credentials are set but the feed has gone stale. 503, with the
//             supervisor's own diagnosis in `reason`, which the HEALTHCHECK
//             prints so `docker inspect` shows the cause and not just a code.
//
// 503 marks the container unhealthy; it does not restart it (Docker never
// restarts on health alone). Recovery is the SWIM supervisor's job: it retries
// with backoff and restarts a wedged child by itself, so this endpoint only has
// to report. Point an autoheal sidecar at it if you want a process-level
// restart too.
const STALE_FEED_MS = Number(process.env.HEALTH_STALE_FEED_SECONDS || 300) * 1000;
const BOOT_GRACE_MS = Number(process.env.HEALTH_BOOT_GRACE_SECONDS || 180) * 1000;

app.get('/api/health', (req, res) => {
    let obs = null;
    try { obs = observatoryStats(); } catch { /* db may not be open yet */ }

    const swim = swimStatus();
    const lastTs = obs?.lastTs || swim.lastMessageAt || null;
    const feedAgeMs = lastTs ? Date.now() - lastTs : null;
    const booting = process.uptime() * 1000 < BOOT_GRACE_MS;
    const feedOk = feedAgeMs != null && feedAgeMs < STALE_FEED_MS;

    let status, reason = null;
    if (!swim.configured) {
        status = 'idle';
        reason = swim.lastError?.detail || 'no SWIM credentials configured';
    } else if (feedOk) {
        status = 'ok';
    } else if (booting) {
        status = 'ok';
        reason = 'within boot grace, waiting for the first message';
    } else {
        status = 'degraded';
        reason = swim.blockedBy ? `feed blocked: ${swim.blockedBy}`
               : swim.phase === 'no-java' ? 'no Java runtime for the SWIM consumer'
               : feedAgeMs == null ? `no message yet (phase ${swim.phase})`
               : `last message ${Math.round(feedAgeMs / 1000)}s ago (phase ${swim.phase})`;
    }

    const body = {
        status,
        reason,
        uptimeSeconds: Math.round(process.uptime()),
        feed: {
            lastObservation: lastTs ? new Date(lastTs).toISOString() : null,
            ageSeconds: feedAgeMs != null ? Math.round(feedAgeMs / 1000) : null,
            staleAfterSeconds: STALE_FEED_MS / 1000,
            flightsTracked: flightSectorCache?.size ?? null
        },
        swim,
        observatory: obs && {
            rawRows: obs.rawRows, cells: obs.cells, edges: obs.edges,
            megabytes: obs.megabytes, retentionHours: obs.retentionHours, grid: obs.grid
        },
        artifacts: {
            sectors: sectorGeometry.available() ? sectorGeometry.summary() : null,
            handoffGraph: graphAvailable() ? graphMeta() : null
        },
        maintenance: maintenanceState()
    };
    res.status(status === 'degraded' ? 503 : 200).json(body);
});

// Trigger a rebuild without waiting for the schedule. Local-only by default:
// it spawns CPU-heavy child processes, so it must not be reachable from a
// reverse proxy unless explicitly opened.
app.post('/api/rebuild', async (req, res) => {
    if (process.env.ALLOW_REMOTE_REBUILD !== 'true') {
        const ip = req.ip || req.socket.remoteAddress || '';
        if (!/^(::1|::ffff:127\.|127\.)/.test(ip)) {
            return res.status(403).json({ error: 'rebuild is local-only; set ALLOW_REMOTE_REBUILD=true to open it' });
        }
    }
    res.json(await rebuildArtifacts({ force: req.query.force === 'true' }));
});

// ------------------------------------------------------- static client
// In the container the built client is served by this same process, so the
// whole app is one image on one port. In dev the Vite server handles it and
// this directory simply does not exist.
const CLIENT_DIR = process.env.CLIENT_DIR || path.join(__dirname, 'public');
if (fs.existsSync(path.join(CLIENT_DIR, 'index.html'))) {
    console.log(`Serving client from ${CLIENT_DIR}`);
    app.use(express.static(CLIENT_DIR));
    // SPA fallback for anything that is not an API route or a real file.
    app.get(/^\/(?!api\/).*/, (req, res, next) => {
        if (req.method !== 'GET') return next();
        res.sendFile(path.join(CLIENT_DIR, 'index.html'), err => err && next());
    });
}

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';
const server = app.listen(PORT, HOST, () => {
    console.log(`Backend listening on ${HOST}:${PORT}`);
    startMaintenance();
});

// Windows lets a second process bind a port that is already listening
// (SO_REUSEADDR behaves differently from POSIX), so a duplicate collector can
// run for a while looking healthy - still ingesting SWIM, but with the API
// silently unreachable. Fail loudly instead: exit non-zero so collect.bat's
// loop, or the scheduled task's restart policy, retries rather than leaving a
// half-working instance behind.
server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`[FATAL] Port ${PORT} is already in use - another collector is running.`);
        console.error(`        Check: Get-ScheduledTask -TaskName 'SkyLink Collector'`);
        console.error(`        A previous collector's node.exe can outlive its cmd.exe parent;`);
        console.error(`        stop that process before starting a new one.`);
    } else {
        console.error(`[FATAL] Server error: ${err.code || ''} ${err.message}`);
    }
    process.exit(1);
});

// ------------------------------------------------------ graceful shutdown
// `docker stop` sends SIGTERM. Without handling it the buffered aggregates
// (flushed on a timer) lose up to a few seconds of ingest, and the Java child
// is orphaned - the same grandchild-survives-parent problem that left stray
// collectors behind on Windows.
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Shutdown] ${signal} received, stopping cleanly...`);

    stopMaintenance();
    stopSwimConsumer();
    try { flushBuffers(); } catch (e) { console.warn(`[Shutdown] flush: ${e.message}`); }

    server.close(() => {
        try { closeObservatory(); } catch (e) { console.warn(`[Shutdown] close: ${e.message}`); }
        console.log('[Shutdown] done');
        process.exit(0);
    });

    // Do not hang forever on lingering connections.
    setTimeout(() => {
        console.warn('[Shutdown] forced after timeout');
        try { closeObservatory(); } catch { /* best effort */ }
        process.exit(0);
    }, 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
