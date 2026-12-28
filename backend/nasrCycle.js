/**
 * nasrCycle.js — which 28-day NASR subscriber cycle is current.
 *
 * The builders used to hard-code a cycle date, which quietly goes stale: four
 * weeks later the URL still resolves, so a rebuild silently reproduces the old
 * table rather than failing. FAA effective dates run every 28 days, so the
 * current one is derivable and nothing has to be edited by hand.
 */

/** A known NASR effective date, as the 28DaySub path spells it. */
const EPOCH = Date.UTC(2026, 11, 24);          // 2026-12-24
const CYCLE_MS = 28 * 24 * 60 * 60 * 1000;

/**
 * The most recent effective date on or before `when` (default: today, UTC),
 * as YYYY-MM-DD. The FAA publishes a cycle's directory ahead of its effective
 * date, but the *current* cycle is the one that is actually in force.
 */
export function currentNasrCycle(when = new Date()) {
    const t = Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate());
    const n = Math.floor((t - EPOCH) / CYCLE_MS);
    return new Date(EPOCH + n * CYCLE_MS).toISOString().slice(0, 10);
}
