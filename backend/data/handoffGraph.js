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
import { candidateFrequenciesForSector } from './sectorFrequency.js';
import { getCentroid } from './sectorGeometry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.SKYLINK_DATA_DIR || __dirname;
const GRAPH_PATH = process.env.HANDOFFS_JSON || path.join(DATA_DIR, 'handoffs.json');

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
 * Drop the cached graph so the next call re-reads handoffs.json. Used after a
 * scheduled rebuild, so predictions improve without restarting the collector.
 */
export function reloadGraph() {
    graph = null;
    loadError = null;
    load();
    return !!graph;
}

export function graphAvailable() {
    load();
    return !!graph;
}

export function graphMeta() {
    load();
    if (!graph) return null;
    // `sectors` is the node count, which is what tells you whether the graph can
    // answer anything; graph.source carries the build's own counts.
    return {
        generated: graph.generated,
        window: graph.window,
        sectors: Object.keys(graph.nodes || {}).length,
        ...graph.source
    };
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
        const geoBand = basis === 'all-altitudes' ? band : basis;
        const centroid = getCentroid(facility, sector, geoBand);
        let frequencies = [];
        if (band) {
            try {
                frequencies = candidateFrequenciesForSector(
                    facility, sector, band, 2, { lat, lon });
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
            frequencyBasis: frequencies.some(f => f.insideSector)
                ? 'inside-sector'
                : (centroid ? 'sector-centroid' : 'aircraft-position'),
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
