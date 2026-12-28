/**
 * handoffGraph.js — lookup layer over data/handoffs.json.
 *
 * Answers "which sector is this flight handed to next?" from the handoff
 * adjacency graph built by buildHandoffGraph.js. Predictions are ranked by
 * observed frequency and, where the altitude band has its own evidence,
 * taken from that band instead of the overall distribution (a SUPER
 * overflight and a HIGH arrival leave the same sector in different
 * directions).
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as turf from '@turf/turf';
import { candidateFrequencies } from './sectorFrequency.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GRAPH_PATH = path.join(__dirname, 'handoffs.json');
const SECTORS_PATH = path.join(__dirname, 'sectors.geojson');

/** Below this many band-specific samples, fall back to the overall ranking. */
const MIN_BAND_SAMPLES = 8;

let graph = null;
let loadError = null;

function load() {
    if (graph || loadError) return;
    try {
        graph = JSON.parse(fs.readFileSync(GRAPH_PATH, 'utf8'));
        const n = Object.keys(graph.nodes).length;
        console.log(`[Handoff] Loaded ${n} sectors, ${graph.source.handoffs.toLocaleString()} observed handoffs ` +
                    `(${graph.window.from.slice(0, 10)} window)`);
    } catch (e) {
        loadError = e;
        console.warn(`[Handoff] No handoff graph available (${e.code || e.message}). ` +
                     `Run: node buildHandoffGraph.js`);
    }
}

/**
 * Centroids of the observed sector polygons, so a predicted sector's
 * frequency shortlist is measured from where that sector actually is
 * rather than from the aircraft's current position - otherwise every
 * prediction in the same centre gets an identical frequency list.
 * Keyed "FAC/SECTOR|BAND" with a band-agnostic "FAC/SECTOR" fallback.
 */
let centroids = null;

function loadCentroids() {
    if (centroids) return centroids;
    centroids = new Map();
    try {
        const geo = JSON.parse(fs.readFileSync(SECTORS_PATH, 'utf8'));
        const agg = new Map();
        for (const f of geo.features) {
            const { facility, sector, band } = f.properties;
            let c;
            try { c = turf.centroid(f).geometry.coordinates; } catch { continue; }
            centroids.set(`${facility}/${sector}|${band}`, c);
            const k = `${facility}/${sector}`;
            if (!agg.has(k)) agg.set(k, []);
            agg.get(k).push(c);
        }
        for (const [k, list] of agg) {
            centroids.set(k, [
                list.reduce((s, c) => s + c[0], 0) / list.length,
                list.reduce((s, c) => s + c[1], 0) / list.length
            ]);
        }
    } catch (e) {
        console.warn(`[Handoff] No sector polygons for centroids (${e.code || e.message}); ` +
                     `predicted frequencies will be measured from the aircraft.`);
    }
    return centroids;
}

/** Best-known position of a sector: band-specific centroid, else average. */
function sectorCentroid(sectorKey, band) {
    const c = loadCentroids();
    return (band && c.get(`${sectorKey}|${band}`)) || c.get(sectorKey) || null;
}

export function graphAvailable() {
    load();
    return !!graph;
}

export function graphMeta() {
    load();
    return graph ? { generated: graph.generated, window: graph.window, ...graph.source } : null;
}

/**
 * Normalise a SWIM sector string to a graph key.
 * "ZAU Sector 76" -> "ZAU/76"; passes through "ZAU/76" unchanged.
 * Applies the alias map so a lookup on a merged label still resolves.
 */
export function sectorKey(sectorString) {
    if (!sectorString) return null;
    let key = null;
    const s = String(sectorString).trim();
    const m = s.match(/^([A-Z0-9]{3})\s+Sector\s+([A-Z0-9]+)$/i);
    if (m) key = `${m[1].toUpperCase()}/${m[2].toUpperCase()}`;
    else if (/^[A-Z0-9]{3}\/[A-Z0-9]+$/i.test(s)) key = s.toUpperCase();
    if (!key) return null;
    load();
    return (graph && graph.aliases[key]) || key;
}

/** Split a graph key back into its parts. */
export function splitKey(key) {
    const [facility, sector] = String(key).split('/');
    return { facility, sector, label: `${facility} Sector ${sector}` };
}

/**
 * Predict the next sector(s) for a flight.
 *
 * @param {string} sectorString current sector, SWIM form or graph key
 * @param {object} opts
 * @param {string} opts.band    LOW | HIGH | SUPER — prefers band-specific evidence
 * @param {number} opts.lat     position, used to attach frequency candidates
 * @param {number} opts.lon
 * @param {number} opts.limit   how many predictions to return (default 3)
 * @returns {{available, from, basis, observations, predictions:[]}|null}
 */
export function predictNextSector(sectorString, opts = {}) {
    load();
    if (!graph) return { available: false, reason: 'graph-not-built', predictions: [] };

    const from = sectorKey(sectorString);
    if (!from) return { available: false, reason: 'unparseable-sector', predictions: [] };

    const node = graph.nodes[from];
    if (!node) return { available: false, reason: 'sector-not-observed', from, predictions: [] };

    const { band, lat, lon, limit = 3 } = opts;
    let list = node.next;
    let basis = 'all-altitudes';

    if (band && node.byBand && node.byBand[band]) {
        const bandList = node.byBand[band];
        const samples = bandList.reduce((s, e) => s + e.n, 0);
        if (samples >= MIN_BAND_SAMPLES) {
            list = bandList;
            basis = band;
        }
    }

    const predictions = list.slice(0, limit).map(e => {
        const { facility, sector, label } = splitKey(e.to);
        // Attach the nearest same-stratum frequencies so the user has
        // something to tune before the handoff actually happens. Measure
        // from the predicted sector's own centroid where we have one.
        const centroid = sectorCentroid(e.to, basis === 'all-altitudes' ? null : basis);
        const fromLon = centroid ? centroid[0] : lon;
        const fromLat = centroid ? centroid[1] : lat;
        let frequencies = [];
        if (fromLat != null && fromLon != null && band) {
            try {
                frequencies = candidateFrequencies(facility, fromLat, fromLon, band, 2);
            } catch { frequencies = []; }
        }
        return {
            sector: e.to,
            facility,
            sectorId: sector,
            label,
            observations: e.n,
            probability: e.p,
            handoffToNewCenter: facility !== splitKey(from).facility,
            centroid: centroid ? { lat: centroid[1], lon: centroid[0] } : null,
            frequencyBasis: centroid ? 'sector-centroid' : 'aircraft-position',
            frequencies
        };
    });

    return {
        available: true,
        from,
        fromLabel: splitKey(from).label,
        basis,
        observations: node.obs,
        totalHandoffs: list.reduce((s, e) => s + e.n, 0),
        predictions
    };
}
