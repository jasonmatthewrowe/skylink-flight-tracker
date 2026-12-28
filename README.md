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
```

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
