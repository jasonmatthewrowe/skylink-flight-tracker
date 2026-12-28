/**
 * healthcheck.js — the container HEALTHCHECK, in Node rather than curl.
 *
 * The image ships no curl (nothing is installed with apt), and the thing being
 * probed is an HTTP API that Node can reach with a built-in fetch. Exit 0 keeps
 * the container healthy, exit 1 marks it unhealthy after the configured retries.
 *
 * `/api/health` already encodes the policy — 200 when the feed is live or no
 * feed is configured, 503 when a configured feed has gone stale — so this only
 * has to translate the status code.
 */
const port = process.env.PORT || 3001;
const url = `http://127.0.0.1:${port}/api/health`;
const timeoutMs = Number(process.env.HEALTHCHECK_TIMEOUT_MS || 8000);

const ac = new AbortController();
const timer = setTimeout(() => ac.abort(), timeoutMs);

try {
    const res = await fetch(url, { signal: ac.signal });
    clearTimeout(timer);
    if (res.ok) process.exit(0);

    // Print the reason so `docker inspect --format '{{json .State.Health}}'`
    // and the Unraid log show why, instead of a bare exit code.
    let detail = '';
    try {
        const body = await res.json();
        detail = body.reason || body.status || '';
    } catch { /* non-JSON body */ }
    console.error(`unhealthy: HTTP ${res.status}${detail ? ` (${detail})` : ''}`);
    process.exit(1);
} catch (e) {
    clearTimeout(timer);
    console.error(`unhealthy: ${e.name === 'AbortError' ? `no answer in ${timeoutMs} ms` : e.message}`);
    process.exit(1);
}
