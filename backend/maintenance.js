/**
 * maintenance.js — keeps a long-running collector healthy and current.
 *
 * Three jobs, all optional and all driven by env vars:
 *
 *   PRUNE    Drop raw observations outside the retention window. Without this
 *            the database grows ~7 GB/day; the aggregates are the lasting
 *            record, so raw rows are only a short debugging buffer.
 *
 *   REBUILD  Regenerate sectors.geojson and handoffs.json from the aggregates,
 *            then hot-reload them in place. This is what makes the map and the
 *            predictions improve over time instead of being frozen at whatever
 *            was committed. Crucially it also closes the time-of-day coverage
 *            gap: a graph built from a single afternoon predicts evening
 *            handoffs badly, because sectors combine overnight.
 *
 *   VACUUM   Reclaim free pages after a large prune. Blocking, so it runs
 *            rarely and only right after a prune that deleted a lot.
 *
 * The rebuild runs in a child process. It is CPU-heavy (a few seconds to tens
 * of seconds of hull fitting) and parses the whole aggregate, so running it
 * in-process would stall SWIM ingest and risk taking the collector down with
 * it on an out-of-memory. A child can fail harmlessly.
 */

import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { pruneObservations, compactDatabase, observatoryStats, flushBuffers } from './observatory.js';
import * as sectorGeometry from './data/sectorGeometry.js';
import { reloadGraph } from './data/handoffGraph.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const num = (v, d) => (v == null || v === '' || !isFinite(Number(v)) ? d : Number(v));

const PRUNE_INTERVAL_MIN   = num(process.env.PRUNE_INTERVAL_MINUTES, 60);
const REBUILD_INTERVAL_HRS = num(process.env.REBUILD_INTERVAL_HOURS, 24);
/** Skip a rebuild unless this many new samples have landed since the last one. */
const REBUILD_MIN_NEW      = num(process.env.REBUILD_MIN_NEW_SAMPLES, 50_000);
/** Vacuum only when a prune deleted at least this many rows. */
const VACUUM_AFTER_DELETES = num(process.env.VACUUM_AFTER_DELETES, 2_000_000);

const timers = [];
let rebuilding = false;
let lastRebuildSamples = 0;
const state = {
    startedAt: null,
    lastPrune: null, lastPruneDeleted: null,
    lastRebuild: null, lastRebuildOk: null, lastRebuildMs: null, lastRebuildError: null,
    rebuilds: 0, prunes: 0, vacuums: 0
};

function runScript(script, args = []) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(__dirname, script), ...args], {
            cwd: __dirname,
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('error', e => resolve({ ok: false, out, err: e.message }));
        child.on('close', code => resolve({ ok: code === 0, code, out, err }));
    });
}

/** Rebuild sectors.geojson and handoffs.json, then hot-reload them. */
export async function rebuildArtifacts({ force = false } = {}) {
    if (rebuilding) return { ok: false, skipped: 'already running' };

    flushBuffers();
    const stats = observatoryStats();
    const newSamples = (stats.cellSamples || 0) - lastRebuildSamples;
    if (!force && lastRebuildSamples > 0 && newSamples < REBUILD_MIN_NEW) {
        return { ok: true, skipped: `only ${newSamples.toLocaleString()} new samples` };
    }

    rebuilding = true;
    const t0 = Date.now();
    console.log('[Maintenance] rebuilding sector map and handoff graph...');
    try {
        const map = await runScript('buildSectorMap.js');
        if (!map.ok) throw new Error(`buildSectorMap failed: ${(map.err || map.out).trim().slice(-300)}`);

        const graph = await runScript('buildHandoffGraph.js');
        if (!graph.ok) throw new Error(`buildHandoffGraph failed: ${(graph.err || graph.out).trim().slice(-300)}`);

        // Swap the new artifacts in without a restart.
        const geomOk = sectorGeometry.reload();
        const graphOk = reloadGraph();

        state.lastRebuild = Date.now();
        state.lastRebuildMs = Date.now() - t0;
        state.lastRebuildOk = geomOk && graphOk;
        state.lastRebuildError = null;
        state.rebuilds++;
        lastRebuildSamples = stats.cellSamples || 0;
        console.log(`[Maintenance] rebuild done in ${(state.lastRebuildMs / 1000).toFixed(1)}s ` +
                    `(polygons ${geomOk ? 'ok' : 'FAILED'}, graph ${graphOk ? 'ok' : 'FAILED'})`);
        return { ok: state.lastRebuildOk, ms: state.lastRebuildMs };
    } catch (e) {
        state.lastRebuild = Date.now();
        state.lastRebuildOk = false;
        state.lastRebuildError = e.message;
        console.error(`[Maintenance] rebuild failed: ${e.message}`);
        return { ok: false, error: e.message };
    } finally {
        rebuilding = false;
    }
}

/** Prune raw observations, and vacuum if that freed a lot of space. */
export function runPrune() {
    try {
        const deleted = pruneObservations();
        state.lastPrune = Date.now();
        state.lastPruneDeleted = deleted;
        state.prunes++;
        if (deleted > 0) {
            console.log(`[Maintenance] pruned ${deleted.toLocaleString()} raw observations`);
        }
        if (deleted >= VACUUM_AFTER_DELETES) {
            console.log('[Maintenance] vacuuming to reclaim space...');
            if (compactDatabase()) { state.vacuums++; console.log('[Maintenance] vacuum done'); }
        }
        return deleted;
    } catch (e) {
        console.error(`[Maintenance] prune failed: ${e.message}`);
        return 0;
    }
}

export function startMaintenance() {
    state.startedAt = Date.now();

    if (PRUNE_INTERVAL_MIN > 0) {
        const t = setInterval(runPrune, PRUNE_INTERVAL_MIN * 60_000);
        t.unref?.();
        timers.push(t);
        console.log(`[Maintenance] prune every ${PRUNE_INTERVAL_MIN} min`);
    }

    if (REBUILD_INTERVAL_HRS > 0) {
        const t = setInterval(() => { rebuildArtifacts(); }, REBUILD_INTERVAL_HRS * 3600_000);
        t.unref?.();
        timers.push(t);
        console.log(`[Maintenance] rebuild every ${REBUILD_INTERVAL_HRS} h`);

        // Seed the sample counter so the first scheduled rebuild is not skipped
        // for "too few new samples", but do not rebuild at boot: startup is the
        // worst time for a CPU spike, and the committed artifacts are current
        // enough to serve from.
        try { lastRebuildSamples = observatoryStats().cellSamples || 0; } catch { /* db not open yet */ }
    }

    return state;
}

export function stopMaintenance() {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
}

export function maintenanceState() {
    return {
        ...state,
        rebuilding,
        config: {
            pruneIntervalMinutes: PRUNE_INTERVAL_MIN,
            rebuildIntervalHours: REBUILD_INTERVAL_HRS,
            rebuildMinNewSamples: REBUILD_MIN_NEW,
            vacuumAfterDeletes: VACUUM_AFTER_DELETES
        }
    };
}
