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
 *   NASR     Rebuild the two FAA frequency tables from the current 28-day
 *            subscriber cycle, then hot-reload them. These are the one set of
 *            artifacts that goes stale on someone else's clock rather than
 *            ours: the committed snapshots are correct the day they are built
 *            and wrong four weeks later, and nothing about the collector
 *            notices. A refresh costs one ~1 MB download per table.
 *
 * The rebuild runs in a child process. It is CPU-heavy (a few seconds to tens
 * of seconds of hull fitting) and parses the whole aggregate, so running it
 * in-process would stall SWIM ingest and risk taking the collector down with
 * it on an out-of-memory. A child can fail harmlessly.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { pruneObservations, compactDatabase, observatoryStats, flushBuffers } from './observatory.js';
import * as sectorGeometry from './data/sectorGeometry.js';
import { reloadGraph } from './data/handoffGraph.js';
import { reloadFrequencyTables, frequencyTables } from './data/sectorFrequency.js';
import { currentNasrCycle } from './nasrCycle.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const num = (v, d) => (v == null || v === '' || !isFinite(Number(v)) ? d : Number(v));

const DATA_DIR      = process.env.SKYLINK_DATA_DIR || path.join(__dirname, 'data');
const SECTORS_PATH  = process.env.SECTORS_GEOJSON || path.join(DATA_DIR, 'sectors.geojson');
const HANDOFFS_PATH = process.env.HANDOFFS_JSON   || path.join(DATA_DIR, 'handoffs.json');

/**
 * The two NASR frequency tables, and the builder that produces each.
 *
 * Written to the data volume, not next to the code: /app/data is root-owned in
 * the image while the process runs as PUID/PGID, so a refresh written there
 * would fail for want of permission and the schedule would appear to work while
 * refreshing nothing. sectorFrequency.js reads the volume's copy in preference
 * to the baked one for the same reason.
 */
const FREQUENCY_TABLES = [
    { key: 'artcc', file: 'artccFrequencies.json', script: 'buildFaaFrequencies.js' },
    {
        key: 'terminal', file: 'terminalFrequencies.json', script: 'buildTerminalFrequencies.js',
        // buildTerminalFrequencies.js carries a row-count floor of its own, which
        // it measures against whatever sits at --out. Here that is an empty
        // staging path, so the floor can only ever be 0 - a no-op dressed as a
        // check. Turn it off explicitly and let the gate below do the work
        // against the table actually being served, so both tables are judged the
        // same way. The builder's own floor still guards a run by hand.
        args: ['--min-row-ratio', '0']
    }
];

const PRUNE_INTERVAL_MIN   = num(process.env.PRUNE_INTERVAL_MINUTES, 60);
const REBUILD_INTERVAL_HRS = num(process.env.REBUILD_INTERVAL_HOURS, 24);
/** Skip a rebuild unless this many new samples have landed since the last one. */
const REBUILD_MIN_NEW      = num(process.env.REBUILD_MIN_NEW_SAMPLES, 50_000);
/** Vacuum only when a prune deleted at least this many rows. */
const VACUUM_AFTER_DELETES = num(process.env.VACUUM_AFTER_DELETES, 2_000_000);
/**
 * Reject a rebuilt sector map that has collapsed to less than this share of the
 * polygons currently being served. A rebuild can "succeed" and still produce a
 * near-empty map — if a prune has just emptied the aggregate, or the database
 * was replaced — and the committed artifacts are better than a map with nothing
 * in it. 0 accepts any rebuild that completes.
 */
const MIN_POLYGON_RATIO = num(process.env.REBUILD_MIN_POLYGON_RATIO, 0.5);
/**
 * How often to CHECK whether the NASR frequency tables are behind the current
 * cycle. Defaults to daily, and a check is two sidecar reads: it downloads
 * nothing unless the recorded cycle is actually older than the current one.
 *
 * It used to be a 28-day period that unconditionally re-downloaded both tables,
 * matching how often the source data changes. The length was right and the
 * anchor was wrong: the timer counts from container start, not from the FAA's
 * cycle boundary, so the two drift apart by however far into a cycle the
 * container happened to start. A container started on 2026-12-29 would not have
 * refreshed until 2027-01-26, five days after the 2027-01-21 cycle went live.
 * Only a restart closed that window, which made correctness depend on operator
 * habit.
 *
 * Checking often and refreshing on staleness inverts that: the work is driven
 * by the cycle, not the clock, so a new cycle is picked up within a day of
 * publication however long the container has been up, and an unchanged cycle
 * costs two file reads a day. 0 disables the refresh, leaving whatever is on the
 * volume (which a fresh container seeds from the committed snapshots).
 */
const NASR_REFRESH_HRS = num(process.env.NASR_REFRESH_INTERVAL_HOURS, 24);
/**
 * Reject a rebuilt frequency table that has fallen below this share of the rows
 * currently being served. A truncated download, a cycle directory the FAA has
 * not published yet, or a changed column layout can all yield a table that
 * parses and is near-empty, and an out-of-date table beats an empty one: an
 * empty one means no candidate frequencies at all. 0 accepts any table that
 * parses and is non-empty.
 */
const MIN_FREQ_ROW_RATIO = num(process.env.NASR_MIN_ROW_RATIO, 0.5);
/**
 * The first periodic check is a day away, so the tables are also checked at
 * boot against the current cycle and refreshed once, after this delay, if they
 * predate it - the normal state of a container built from the committed
 * snapshots. The delay keeps the download off the startup path, where SWIM is
 * connecting and the first aggregates are landing.
 */
const NASR_BOOT_CHECK_DELAY_MS = 5 * 60_000;

/** Cancellers for every scheduled job, called by stopMaintenance(). */
const timers = [];
let rebuilding = false;
let refreshingFrequencies = false;
let lastRebuildSamples = 0;
const state = {
    startedAt: null,
    lastPrune: null, lastPruneDeleted: null,
    lastRebuild: null, lastRebuildOk: null, lastRebuildMs: null, lastRebuildError: null,
    lastFrequencyRefresh: null, lastFrequencyRefreshOk: null, lastFrequencyRefreshMs: null,
    lastFrequencyRefreshError: null, lastFrequencyRefreshCycle: null,
    frequencyTablesRefreshed: 0, frequencyTablesRejected: 0,
    rebuilds: 0, prunes: 0, vacuums: 0, frequencyRefreshes: 0
};

/** Node clamps any timer delay above this to 1 ms rather than rejecting it. */
const MAX_TIMER_MS = 2_147_483_647;   // 2^31-1, about 24.9 days

/**
 * setInterval for periods a timer cannot express.
 *
 * The NASR refresh defaults to 28 days, which is 2,419,200,000 ms - past the
 * 32-bit limit, where Node prints a TimeoutOverflowWarning and silently clamps
 * the delay to 1 ms. Scheduled naively, a monthly job therefore runs
 * continuously (observed: 59 refreshes in 12 seconds, each one a pair of
 * downloads from the FAA). Count the period down in chunks instead, with the
 * deadline rather than the chunk as the source of truth so repeated re-arming
 * cannot drift.
 *
 * @param {number}   ms            period in milliseconds
 * @param {Function} fn            what to run each period
 * @param {number}   [firstAfterMs] delay before the first run; defaults to ms
 * @returns {Function} a canceller
 */
function scheduleEvery(ms, fn, firstAfterMs = ms) {
    let due = Date.now() + firstAfterMs;
    let handle = null;
    const arm = () => {
        handle = setTimeout(() => {
            // A chunk elapsed, not the whole period: wait out the remainder.
            if (due - Date.now() > 0) return arm();
            due = Date.now() + ms;
            arm();
            fn();
        }, Math.min(Math.max(due - Date.now(), 1), MAX_TIMER_MS));
        handle.unref?.();
    };
    arm();
    return () => { if (handle) clearTimeout(handle); handle = null; };
}

function runScript(script, args = [], env = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(__dirname, script), ...args], {
            cwd: __dirname,
            env: { ...process.env, ...env },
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
    const samples = stats.cellSamples || 0;
    const newSamples = samples - lastRebuildSamples;

    // Not enough collected to build a map from at all. This is the state of a
    // fresh install, and the delta check below does not cover it: with an empty
    // aggregate lastRebuildSamples is 0, so that check is skipped, and the
    // rebuild used to go ahead anyway - spawning both builders and failing the
    // polygon gate once a day with an error that reads like a fault rather than
    // an empty database. Skipping says plainly that it is still collecting.
    if (!force && samples < REBUILD_MIN_NEW) {
        return { ok: true, skipped: `only ${samples.toLocaleString()} samples collected so far` };
    }

    if (!force && lastRebuildSamples > 0 && newSamples < REBUILD_MIN_NEW) {
        return { ok: true, skipped: `only ${newSamples.toLocaleString()} new samples` };
    }

    rebuilding = true;
    const t0 = Date.now();
    console.log('[Maintenance] rebuilding sector map and handoff graph...');

    // Staged, then swapped. The two artifacts are a matched pair and each is
    // served live, so writing over them in place is not safe: a graph build that
    // fails after the map has been written leaves a map that has already
    // replaced the served one (a failing rebuild was observed to reduce 1,741
    // polygons to 1 and still report failure), and a crash mid-write leaves a
    // truncated file that will not parse on the next boot. Build beside them,
    // check the result, then rename both — rename is atomic within a directory.
    const stagedMap = `${SECTORS_PATH}.new`;
    const stagedGraph = `${HANDOFFS_PATH}.new`;
    const discard = () => {
        for (const f of [stagedMap, stagedGraph]) {
            try { fs.rmSync(f, { force: true }); } catch { /* nothing to remove */ }
        }
    };

    try {
        discard();

        const map = await runScript('buildSectorMap.js', ['--out', stagedMap]);
        if (!map.ok) throw new Error(`buildSectorMap failed: ${(map.err || map.out).trim().slice(-300)}`);

        const graph = await runScript('buildHandoffGraph.js', ['--out', stagedGraph]);
        if (!graph.ok) throw new Error(`buildHandoffGraph failed: ${(graph.err || graph.out).trim().slice(-300)}`);

        const check = inspectStaged(stagedMap, stagedGraph);
        if (!check.ok) throw new Error(`rebuilt artifacts rejected: ${check.why}`);

        fs.renameSync(stagedMap, SECTORS_PATH);
        fs.renameSync(stagedGraph, HANDOFFS_PATH);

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
        discard();
        state.lastRebuild = Date.now();
        state.lastRebuildOk = false;
        state.lastRebuildError = e.message;
        // The previously served artifacts are untouched, which is the point of
        // staging: a failed rebuild costs freshness, never the working map.
        console.error(`[Maintenance] rebuild failed, keeping the current artifacts: ${e.message}`);
        return { ok: false, error: e.message };
    } finally {
        rebuilding = false;
    }
}

/**
 * Gate the staged artifacts before they replace the live ones. Both have to
 * parse, both have to be non-empty, and the map may not have collapsed relative
 * to what is already being served.
 */
function inspectStaged(mapPath, graphPath) {
    let features, nodes;
    try {
        features = JSON.parse(fs.readFileSync(mapPath, 'utf8'))?.features?.length ?? 0;
    } catch (e) {
        return { ok: false, why: `sector map unreadable (${e.message})` };
    }
    try {
        nodes = Object.keys(JSON.parse(fs.readFileSync(graphPath, 'utf8'))?.nodes ?? {}).length;
    } catch (e) {
        return { ok: false, why: `handoff graph unreadable (${e.message})` };
    }

    if (!features) return { ok: false, why: 'sector map has no polygons' };
    if (!nodes)    return { ok: false, why: 'handoff graph has no sectors' };

    if (MIN_POLYGON_RATIO > 0) {
        const live = sectorGeometry.available() ? (sectorGeometry.summary()?.polygons ?? 0) : 0;
        const floor = Math.floor(live * MIN_POLYGON_RATIO);
        if (live > 0 && features < floor) {
            return { ok: false, why: `sector map collapsed from ${live} polygons to ${features} ` +
                                     `(below the ${MIN_POLYGON_RATIO} floor of ${floor}); ` +
                                     `set REBUILD_MIN_POLYGON_RATIO=0 to accept it anyway` };
        }
    }
    return { ok: true, features, nodes };
}

/**
 * Rebuild the NASR frequency tables for the current 28-day cycle and hot-reload
 * them.
 *
 * Staged and gated per table, the same way rebuildArtifacts() handles the map
 * and graph, so a failed or truncated download costs freshness and never the
 * working table. Unlike the map and graph the two tables are *not* a matched
 * pair - one is ARTCC transmitters from AFF, the other approach/departure
 * frequencies from TWR, and nothing joins them - so each is swapped on its own.
 * A cycle directory that carries TWR but not yet AFF therefore refreshes what it
 * can rather than nothing.
 *
 * @param {object}  [opts]
 * @param {boolean} [opts.force]  refresh even if the tables are current for the
 *                                cycle. Neither the scheduled check nor the boot
 *                                check passes it - both exist to act on
 *                                staleness. It is for /api/rebuild?force=true,
 *                                where an operator is asking for the download
 *                                regardless.
 * @param {string}  [opts.cycle]  pin a cycle instead of deriving today's.
 */
export async function refreshFrequencyTables({ force = false, cycle } = {}) {
    if (refreshingFrequencies) return { ok: false, skipped: 'already running' };

    const CYCLE = cycle || currentNasrCycle();

    const live = frequencyTables();

    // Nothing to do when every table on the volume was already built for this
    // cycle *and* is actually serving rows - a table that is current by cycle
    // but parses to nothing is damaged, and refreshing is how it gets repaired.
    // This skip is what makes a daily check affordable: both the scheduled and
    // the boot check rely on it, and on all but one day of a 28-day cycle the
    // whole job is two sidecar reads and this return.
    const empty = FREQUENCY_TABLES.filter(t => !(live[t.key]?.rows > 0));
    if (!force && !staleTables(CYCLE).length && !empty.length) {
        return { ok: true, skipped: `tables already current for cycle ${CYCLE}` };
    }

    refreshingFrequencies = true;
    const t0 = Date.now();
    console.log(`[Maintenance] refreshing NASR frequency tables for cycle ${CYCLE}...`);

    const results = {};
    let refreshed = 0, failed = 0;

    try {
        for (const { key, file, script, args = [] } of FREQUENCY_TABLES) {
            const target = path.join(DATA_DIR, file);
            const staged = `${target}.new`;
            // A builder that stages internally writes `${staged}.new` on its way
            // to `staged`, so clear that too rather than leave it on the volume
            // after a crash mid-write. `${staged}.cycle` is the sidecar naming
            // the cycle the staged table was built from.
            const discard = () => {
                for (const f of [staged, `${staged}.new`, `${staged}.cycle`, `${staged}.new.cycle`]) {
                    try { fs.rmSync(f, { force: true }); } catch { /* nothing to remove */ }
                }
            };
            discard();

            try {
                const build = await runScript(script, ['--cycle', CYCLE, '--out', staged, ...args]);
                if (!build.ok) {
                    throw new Error(`${script} failed: ${(build.err || build.out).trim().slice(-300)}`);
                }

                const check = inspectStagedTable(staged, live[key]?.rows ?? 0);
                if (!check.ok) {
                    state.frequencyTablesRejected++;
                    throw new Error(`rebuilt ${file} rejected: ${check.why}`);
                }

                fs.renameSync(staged, target);
                // The sidecar follows the table it describes. Renamed second, so
                // a crash between the two leaves the cycle of the *older* table
                // recorded against the new one - which only ever causes one extra
                // refresh, where the reverse would suppress a needed one.
                try {
                    fs.renameSync(`${staged}.cycle`, `${target}.cycle`);
                } catch {
                    // An older builder that writes no sidecar: drop any stale one
                    // so builtCycle() falls back to mtime instead of trusting it.
                    try { fs.rmSync(`${target}.cycle`, { force: true }); } catch { /* none */ }
                }
                results[key] = { ok: true, rows: check.rows, was: live[key]?.rows ?? 0,
                                 cycle: builtCycle(file) };
                refreshed++;
                console.log(`[Maintenance] ${file}: ${check.rows.toLocaleString()} rows ` +
                            `(was ${(live[key]?.rows ?? 0).toLocaleString()})`);
            } catch (e) {
                discard();
                results[key] = { ok: false, error: e.message };
                failed++;
                // The served table is untouched, which is the point of staging.
                console.error(`[Maintenance] keeping the current ${file}: ${e.message}`);
            }
        }

        // One reload for however many tables changed: re-reading both is a
        // sub-millisecond parse of ~700 kB, and it keeps the served counts and
        // the reported ones in step.
        if (refreshed > 0) {
            const now = reloadFrequencyTables();
            console.log(`[Maintenance] frequency tables reloaded ` +
                        `(ARTCC ${now.artcc.rows.toLocaleString()}, ` +
                        `terminal ${now.terminal.rows.toLocaleString()})`);
        }

        state.lastFrequencyRefresh = Date.now();
        state.lastFrequencyRefreshMs = Date.now() - t0;
        state.lastFrequencyRefreshOk = failed === 0;
        state.lastFrequencyRefreshCycle = CYCLE;
        state.lastFrequencyRefreshError = failed === 0
            ? null
            : FREQUENCY_TABLES.filter(t => !results[t.key]?.ok)
                .map(t => `${t.file}: ${results[t.key]?.error}`).join('; ');
        state.frequencyTablesRefreshed += refreshed;
        state.frequencyRefreshes++;
        return { ok: failed === 0, cycle: CYCLE, refreshed, failed, tables: results };
    } finally {
        refreshingFrequencies = false;
    }
}

/**
 * Gate a staged frequency table before it replaces the live one. It has to
 * parse as a non-empty array of rows, and it may not have collapsed relative to
 * what is already being served.
 */
function inspectStagedTable(stagedPath, liveRows) {
    let rows;
    try {
        rows = JSON.parse(fs.readFileSync(stagedPath, 'utf8'));
    } catch (e) {
        return { ok: false, why: `unreadable (${e.message})` };
    }
    if (!Array.isArray(rows)) return { ok: false, why: 'not an array of frequency rows' };
    if (!rows.length)         return { ok: false, why: 'no frequencies' };

    if (MIN_FREQ_ROW_RATIO > 0 && liveRows > 0) {
        const floor = Math.floor(liveRows * MIN_FREQ_ROW_RATIO);
        if (rows.length < floor) {
            return { ok: false, why: `collapsed from ${liveRows} rows to ${rows.length} ` +
                                     `(below the ${MIN_FREQ_ROW_RATIO} floor of ${floor}); ` +
                                     `set NASR_MIN_ROW_RATIO=0 to accept it anyway` };
        }
    }
    return { ok: true, rows: rows.length };
}

/**
 * The cycle a table on the volume was built from, or null if it cannot be told.
 *
 * Read from the `.cycle` file each builder writes beside its output, because
 * the tables are bare JSON arrays with nowhere to carry it and wrapping them
 * would change their shape for every reader.
 *
 * Falls back to mtime, which is what this used to rely on alone - and which is
 * wrong in one case that matters: mtime is when a file was *written*, not what
 * is in it, so an image built after a cycle flip, from committed tables
 * belonging to the previous cycle, has an mtime inside the new cycle and reads
 * as current. The tables would then sit a cycle behind until the 28-day timer
 * came round. The fallback stays for volumes seeded before sidecars existed,
 * where mtime is still the best guess available.
 */
function builtCycle(file) {
    const sidecar = path.join(DATA_DIR, `${file}.cycle`);
    try {
        const recorded = fs.readFileSync(sidecar, 'utf8').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(recorded)) return recorded;
        console.warn(`[Maintenance] ignoring unreadable cycle in ${sidecar}`);
    } catch { /* no sidecar: fall through to mtime */ }

    try {
        return currentNasrCycle(new Date(fs.statSync(path.join(DATA_DIR, file)).mtimeMs));
    } catch {
        return null;   // no table at all
    }
}

/**
 * Which tables predate `cycle` and so are worth rebuilding. A table whose cycle
 * cannot be told at all counts as stale, so an absent one is fetched rather
 * than left to the image copy forever.
 */
function staleTables(cycle) {
    return FREQUENCY_TABLES.filter(t => {
        const built = builtCycle(t.file);
        return built == null || built < cycle;
    });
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
        timers.push(scheduleEvery(PRUNE_INTERVAL_MIN * 60_000, runPrune));
        console.log(`[Maintenance] prune every ${PRUNE_INTERVAL_MIN} min`);
    }

    if (REBUILD_INTERVAL_HRS > 0) {
        timers.push(scheduleEvery(REBUILD_INTERVAL_HRS * 3600_000, () => { rebuildArtifacts(); }));
        console.log(`[Maintenance] rebuild every ${REBUILD_INTERVAL_HRS} h`);

        // Seed the sample counter so the first scheduled rebuild is not skipped
        // for "too few new samples", but do not rebuild at boot: startup is the
        // worst time for a CPU spike, and the committed artifacts are current
        // enough to serve from.
        try { lastRebuildSamples = observatoryStats().cellSamples || 0; } catch { /* db not open yet */ }
    }

    if (NASR_REFRESH_HRS > 0) {
        // No force: the check is cheap and the download is not, so each tick
        // refreshes only what the sidecars show to be behind the current cycle.
        timers.push(scheduleEvery(NASR_REFRESH_HRS * 3600_000,
                                  () => { refreshFrequencyTables(); }));
        console.log(`[Maintenance] NASR cycle check every ${NASR_REFRESH_HRS} h ` +
                    `(downloads only when a table is behind the cycle)`);

        // The first tick is NASR_REFRESH_HRS away, so also catch up at boot when
        // the tables predate the current cycle - which is the normal state of a
        // container built from the committed snapshots. Delayed, not immediate:
        // startup is busy enough, and the tables being one cycle old for five
        // more minutes costs nothing.
        const cycle = currentNasrCycle();
        const stale = staleTables(cycle);
        if (stale.length) {
            console.log(`[Maintenance] ${stale.map(t => t.file).join(', ')} ` +
                        `${stale.length === 1 ? 'predates' : 'predate'} cycle ${cycle}; ` +
                        `refreshing in ${NASR_BOOT_CHECK_DELAY_MS / 60_000} min`);
            const boot = setTimeout(() => { refreshFrequencyTables(); }, NASR_BOOT_CHECK_DELAY_MS);
            boot.unref?.();
            timers.push(() => clearTimeout(boot));
        }
    }

    return state;
}

export function stopMaintenance() {
    for (const cancel of timers) cancel();
    timers.length = 0;
}

export function maintenanceState() {
    return {
        ...state,
        rebuilding,
        refreshingFrequencies,
        // What is actually being served, from which copy, and which NASR cycle it
        // was built from. A zero row count here is the symptom of a table that
        // never seeded or never refreshed; a builtCycle behind nasrCycle is one
        // the refresh has not caught up with yet.
        frequencyTables: Object.fromEntries(
            Object.entries(frequencyTables()).map(([k, v]) => {
                const file = FREQUENCY_TABLES.find(t => t.key === k)?.file;
                return [k, { ...v, builtCycle: file ? builtCycle(file) : null }];
            })
        ),
        nasrCycle: currentNasrCycle(),
        config: {
            pruneIntervalMinutes: PRUNE_INTERVAL_MIN,
            rebuildIntervalHours: REBUILD_INTERVAL_HRS,
            rebuildMinNewSamples: REBUILD_MIN_NEW,
            vacuumAfterDeletes: VACUUM_AFTER_DELETES,
            minPolygonRatio: MIN_POLYGON_RATIO,
            nasrRefreshIntervalHours: NASR_REFRESH_HRS,
            nasrMinRowRatio: MIN_FREQ_ROW_RATIO
        }
    };
}
