# SkyLink Flight Tracker

Real-time flight tracker that ties live US traffic to the controlling ARTCC, sub-sector, frequency, and LiveATC audio feed.

## What it does

Enter a flight (e.g. `UA123`) and SkyLink will:
- Pull the aircraft's position from Flightradar24 bounds sweeps
- Identify the controlling ARTCC from VATSpy boundary polygons
- Look up the active sub-sector from the live FAA SWIM feed (with sct2 geometry as fallback)
- Match the sector/airport to a LiveATC stream (link only — never fetched)
- Draw the observed sector polygon the aircraft is inside, filtered to its altitude band
- Predict the next sector from the observed handoff graph, with frequencies to pre-tune
- Push a browser notification on sector handoffs

## Architecture

- **Backend** ([`backend/`](backend)) — Node.js + Express on `:3001`. Fetches FR24, runs a Java SWIM/JMS consumer against the FAA feed, loads VATSpy boundaries + sct2 sector geometry, and serves the sector observatory (observed polygons + handoff graph). LiveATC is linked to, never fetched. See [backend/README.md](backend/README.md).
- **Client** ([`client/`](client)) — React + Vite + Leaflet on `:5173`. See [client/README.md](client/README.md).

## Setup from a fresh clone

Three things are gitignored and must be restored locally — the repo alone
will not run.

```bash
git clone https://github.com/jasonmatthewrowe/skylink-flight-tracker.git
cd skylink-flight-tracker

cd backend && npm install             # 1. backend deps
node downloadJre.js                   # 2. JRE for the SWIM consumer (~40 MB)
cp .env.template .env                 # 3. then fill in the 4 SWIM values

cd ../client && npm install           # 4. client deps
```

For step 4, every value maps 1:1 to a field on the subscription's **DETAILS**
page in the [SWIFT portal](https://portal.swim.faa.gov). See
[backend/.env.template](backend/.env.template).

Note that `SWIM_CLIENT_URL` is per-subscription: `ems1` and `ems2` are not
interchangeable, and pointing at the wrong broker fails as `401 Unauthorized`
— indistinguishable from a bad password.

## Quick start

```
./start-servers.bat
```

Launches both servers in their own windows and opens the client at <http://localhost:5173>.

Manual:

```
cd backend && node server.js     # :3001
cd client  && npm run dev        # :5173
```

A healthy backend prints:

```
Backend listening on port 3001
Connected to FAA SWIM TIBCO Broker successfully!
[SWIM] Updated UAL1570 -> Active Sector: ZHU Sector 79
```

If the subscription has lapsed or the broker URL is wrong, it prints a
`[SWIM] AUTH FAILED` block naming the portal fields to check, and stops
instead of retrying.

## Known gaps

- **Sector frequencies cover ~17% of live sectors.** `VATSpy.dat` dropped its
  `[ATC]` section upstream, so frequencies now come only from the partial
  table in `backend/data/faaFrequencies.js`. Sectors still resolve; many just
  have no frequency.
- `backend/data/ZKC.sct2` is referenced by `server.js` but absent, and
  `ZLA.sct2` is empty, so sct2 sub-sector geometry is effectively unused.
- **The observatory is one 3.8 h daytime window** (16:00–19:00 UTC). Sectors
  combine overnight, so sectors that only exist off-peak are missing, and
  predictions reflect daytime flows. Collect more and rebuild to widen it.
- **Next-sector prediction is ~33% top-1, ~62% top-3** for centre sectors,
  measured on a time-based holdout (graph built on the first 75% of the
  window, scored on the last 25%). Scoring in-sample inflates top-3 to ~68%;
  the holdout figure is the one to trust. Coverage is good - only 0.4% of
  centre handoffs hit a sector the graph has never seen. Treat it as a
  shortlist of frequencies to have open, not an answer.
- NASR publishes no sector→frequency mapping, so frequencies are inferred, not
  looked up. Candidates are ranked by containment first - a transmitter inside
  the sector's own observed polygon, which covers 80% of centre sector-bands -
  then by distance to the centroid for the rest. Containment changes the top
  pick for ~10% of centre sector-bands versus ranking by distance alone. They
  remain candidates, not the working frequency.

## Sector observatory

The map overlay and next-sector prediction are derived from positions captured
off the live SWIM feed, not from published geometry (the FAA does not publish
sector boundaries in any usable open form).

```powershell
powershell -ExecutionPolicy Bypass -File scripts\Install-CollectorTask.ps1
```

That registers the collector as a Scheduled Task: it starts at logon, restarts
itself on failure, and survives its console window being closed. Use it rather
than running `collect.bat` by hand - the collector died twice during the first
collection run precisely because it lived in a window that had to stay open.
Add `-AtStartup` to also run before logon (Windows will ask for a password to
do that), or `-Remove` to unregister.

```powershell
cd backend
node progress.js          # how much usable data so far
node buildSectorMap.js    # observations -> data/sectors.geojson
node buildHandoffGraph.js # observations -> data/handoffs.json
node validateLive.js      # score predictions against live traffic
```

`validateLive.js` is the honest check on the numbers below. It snapshots the
sector every active flight is in now, records what the graph predicts, waits,
then scores what actually happened - so nothing it measures existed when the
graph was built. `--wait-minutes` sets the window (12 by default; longer
catches more handoffs), `--min-prob` scores only confident predictions.

Both derived artifacts are committed (1.6 MB total), so a fresh clone has a
working map without re-collecting. The raw `observatory.db` is not.

Sectors are keyed `(facility, sector, altitude band)` where the bands are
`LOW` (<FL240), `HIGH` (FL240–FL340) and `SUPER` (≥FL340); sectors overlap
vertically, so the band is what makes the map readable. Sector IDs are kept
distinct even when sectors are combined in real life.

`buildHandoffGraph.js` merges sectors published under two facility labels
(e.g. `PCT/3M` and `UCT/3M` are one Potomac sector). These are detected by
reversal rate: alias pairs flip back within 120 s about 99% of the time while
genuine neighbours reverse ~0%, so the threshold between them is uncontentious.

## Running in Docker (Unraid, or any server)

One image, one port: Express serves the API and the built client, and
supervises the Java SWIM consumer as a child process.

```bash
cp .env.example .env        # add your SCDS queue credentials
docker compose up -d --build
curl localhost:3001/api/health
```

For Unraid, import `docker/skylink.unraid.xml` as a user template (or copy it to
`/boot/config/plugins/dockerMan/templates-user/my-SkyLink.xml`) and fill in the
SWIM fields. Data goes to `/mnt/user/appdata/skylink`.

### Why storage needed redesigning first

Keeping every raw observation costs **~7 GB/day** — 1.2M rows/hour, about
2.5 TB/year. That is survivable for an afternoon on a laptop and impossible for
a server running continuously, so the lasting record is now two aggregate
tables that *converge* instead of growing:

| table | holds | bound |
|---|---|---|
| `sector_cell` | one row per (facility, sector, band, grid cell) | ~2.1M rows, ~84 MB |
| `handoff_edge` | one row per (from, to, band) with a reversal counter | ~10k rows |

Raw `observation` rows become a rolling window
(`OBSERVATORY_RAW_RETENTION_HOURS`, default 24) used only for ad-hoc queries
and `validateLive.js`. Pruning them does not touch the aggregates.

Snapping positions to a grid is what makes `sector_cell` bounded. The default
is 0.05° (~5.5 km), measured against hulls built from full-resolution points:

| grid | median shape overlap | sectors under 5,000 km² | storage at convergence |
|---|---|---|---|
| 0.10° | 91.1% | 66.9% | ~21 MB |
| **0.05°** | **92.8%** | **80.3%** | **~84 MB** |
| 0.02° | 96.7% | 89.3% | ~500 MB |

Fidelity falls off on small sectors because an 11 km cell is coarse next to a
30 km sector; large en-route sectors are unaffected. Raise `OBSERVATORY_GRID`
for sharper boundaries — the cost is build time, not meaningful disk.

An existing raw-only database is migrated with:

```bash
node backfillAggregates.js      # replays raw rows through the same logic
```

### Keeping itself current

`maintenance.js` runs two jobs inside the container:

- **prune** (hourly) drops raw observations past the retention window, and
  vacuums after a large delete.
- **rebuild** (daily) regenerates `sectors.geojson` and `handoffs.json` from the
  aggregates, then hot-reloads them in place — no restart, no stale map.

The rebuild matters more than it sounds. A graph built from one afternoon
predicts evening handoffs poorly, because sectors *combine* overnight; running
continuously is what closes that coverage gap. Both jobs are env-configurable
and can be disabled with `0`. `POST /api/rebuild` triggers one immediately
(local-only unless `ALLOW_REMOTE_REBUILD=true`).

### Health

`GET /api/health` reports 200 only while the feed is actually delivering, and
503 once observations go stale (`HEALTH_STALE_FEED_SECONDS`, default 300). The
process being up is not the failure mode worth watching — the API answers
perfectly well with a dead SWIM connection.

### Notes

- Needs **Node >= 22.14** (for the built-in `node:sqlite`) and **a JRE** (for
  the Solace client jar). The jar's bytecode targets Java 5, so any modern JRE
  works; the image installs Debian's headless JDK 17 and `.dockerignore`
  excludes the 121 MB JRE bundled for Windows development.
- The Windows scheduled task (`scripts/Install-CollectorTask.ps1`) is for
  running on Windows. In a container the restart policy replaces it, and the
  orphaned-process problem goes away because stopping a container kills the
  whole process group.
- The 60-day SWIM inactivity timeout stops mattering once this runs 24/7.

## API

- `GET  /api/track?flight=UA123` — full track + ATC context for one flight
- `POST /api/search` — filter live traffic by `{origin, destination, airline}`
- `GET  /api/data` — HTML dashboard of the raw SWIM event stream
- `GET  /api/sectors?band=SUPER&facility=ZAU` — observed sector polygons (GeoJSON)
- `GET  /api/sectors/meta` — observatory coverage + handoff-graph provenance
- `GET  /api/handoffs?sector=ZAU/76&band=SUPER` — ranked next sectors

## Repo layout

```
backend/   Express API, SWIM consumer, sector data
client/    React UI
scripts/   Install-CollectorTask.ps1 - durable collector as a Scheduled Task
start-servers.bat   launches both dev servers
push-to-github.bat  convenience push to origin/master
```
