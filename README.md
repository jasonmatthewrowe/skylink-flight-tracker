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

- **Frequency candidates now reach 96.0% of observed sector-bands** (1,672 of
  1,741), measured against the committed `sectors.geojson`:

  | facility group | polygons | with a candidate |
  |---|---|---|
  | US ARTCCs | 1,357 | **100%** (82% with a transmitter inside the polygon) |
  | terminal (TRACON, approach) | 310 | **99.7%** |
  | Canadian FIRs (ZYZ, ZUL, ZQM, ZVR, ZWG, ZEG) | 74 | 8% — see below |

  Terminal facilities used to be a flat 0%. NASR's AFF file, which
  `buildFaaFrequencies.js` reads, covers ARTCCs only, so PCT, N90, SCT and the
  ~150 approach controls named after their airport matched nothing at all.
  `buildTerminalFrequencies.js` now reads NASR's **TWR** file as well, giving
  2,381 geolocated approach/departure frequencies across 194 facilities.

  Those are matched **by position, not by identity**, and that is the point: the
  facility code SWIM reports is not the one FAA data uses. SWIM says `ATL` where
  NASR says `A80`, and SWIM reuses `ABA` for sectors near both Mobile AL and
  Abilene TX. Asking which transmitters lie inside a sector's observed polygon
  answers both without a hand-maintained code map — the ATL polygon does contain
  A80, and each ABA sector finds its own local approach control. A code match is
  kept as a second tier for sectors beside their airport rather than over it.
  Where a candidate's owning facility differs from the sector's own code, the UI
  shows it beside the frequency.

  Approach frequencies are offered in the **LOW band only** (below 24,000 ft).
  Every row in that table is an approach or departure frequency, so a candidate
  in the HIGH or SUPER band is wrong by construction — an aircraft at FL350 is
  not on approach control. Gating it costs a percentage point of headline
  coverage (97.0% → 96.0%) and removes 25 confidently wrong answers, among them
  Burlington VT approach for a sector over the Montreal FIR at FL350+. Eight of
  those fall through to a band-correct overlying centre; the other 17 honestly
  get nothing.

  That gate is also most of why the Canadian figure is only 8%: what remains is
  low-altitude border sectors that physically contain a US approach control,
  which is a real transmitter in that airspace. NAV CANADA's own frequencies are
  not in NASR at all.

  The last resort, for the 23 polygons that neither tier reaches, is the
  **overlying ARTCC** — the centre whose observed airspace contains that sector
  at the same altitude band. Those carry `basis: overlying-center-*` and the UI
  draws them dashed, because they cover the same airspace but are not that
  sector's controller. This fallback deliberately does **not** apply to foreign
  ARTCCs: their sectors overlap US centre airspace along the border, so it would
  hand back Cleveland Centre for a sector over Ontario — an answer that looks
  right and is not.

  `VATSpy.dat` dropped its `[ATC]` section upstream, so the hand-written table
  in `backend/data/faaFrequencies.js` (~17% of sectors) is now superseded by the
  NASR tables. The VATSpy fetch and parser were removed with it: they could only
  ever produce an empty map, and the lookup now runs the curated table first and
  the ranked NASR candidates behind it.

  Both tables are committed, so a fresh clone works offline, and in the
  container they are refreshed on the FAA's own 28-day cycle — see
  [keeping itself current](#keeping-itself-current). To rebuild them by hand,
  from `backend/`:

  ```
  node buildFaaFrequencies.js        # ARTCC transmitters   -> artccFrequencies.json
  node buildTerminalFrequencies.js   # approach/departure   -> terminalFrequencies.json
  ```

  Both work out the current cycle from the date; pass `--cycle YYYY-MM-DD` to
  pin one, `--zip PATH` to parse a zip you already have, or `--out PATH` to
  write somewhere else. `buildTerminalFrequencies.js` refuses to overwrite a
  working table with one below `--min-row-ratio` (default `0.5`) of the rows
  already there; pass `0` when a drop is expected. Note that Node's `https` does
  not read proxy environment variables, so behind a proxy, fetch the zip with
  `curl` and pass `--zip`. Output goes to `$SKYLINK_DATA_DIR` when that is set,
  so a rebuild run inside the container lands on the volume rather than failing
  against root-owned `/app/data`.
- `backend/data/ZKC.sct2` is referenced by `server.js` but absent, and
  `ZLA.sct2` is empty, so sct2 sub-sector geometry is effectively unused.
- **The observatory spans 4.2 continuous days** — 2026-12-23 23:32 to
  2026-12-28 03:54 UTC, 5,566,927 observations and 68,354 observed handoffs
  across 843 sectors, read from the committed `handoffs.json`. The graph keeps
  67,052 of those, on the 4,940 edges that survive pruning out of 9,584 raw -
  the startup log prints the observed figure, so the two differ by design.
  The first collection run was a single 3.8 h afternoon, and the
  round-the-clock coverage gap that created is largely closed: evenings and overnight are now in the graph.
  Sectors still combine off-peak, so one that only ever exists at 04:00 UTC may
  still be missing until a rebuild catches it.
- **Next-sector prediction was ~33% top-1, ~62% top-3** for centre sectors,
  measured on a time-based holdout (graph built on the first 75% of the
  window, scored on the last 25%). Scoring in-sample inflates top-3 to ~68%;
  the holdout figure is the one to trust. Coverage is good - only 0.4% of
  centre handoffs hit a sector the graph has never seen. Treat it as a
  shortlist of frequencies to have open, not an answer.

  **These figures are from the 3.8 h window, not the 4.2 days above, and have
  not been re-run since.** Take them as a floor. Re-measuring needs a box that
  is collecting: `validateLive.js` scores against live traffic, and the
  time-based holdout needs raw `observation` rows, which are a 24 h rolling
  window rather than part of the lasting record.
- NASR publishes no sector→frequency mapping, so frequencies are inferred, not
  looked up. Candidates are ranked by containment first - a transmitter inside
  the sector's own observed polygon, which covers 82% of US centre sector-bands -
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

Both derived artifacts are committed (1.19 MB total — 1,741 polygons and 843
sectors), so a fresh clone has a working map without re-collecting. The raw
`observatory.db` is not.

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
docker compose up -d        # pulls ghcr.io/jasonmatthewrowe/skylink:latest
curl localhost:3001/api/health
```

Build it from this tree instead with `docker compose up -d --build`. To update:

```bash
docker compose pull && docker compose up -d
```

For Unraid, import `docker/skylink.unraid.xml` as a user template (or copy it to
`/boot/config/plugins/dockerMan/templates-user/my-SkyLink.xml`) and fill in the
SWIM fields. Data goes to `/mnt/user/appdata/skylink`, and the Docker tab's
update check follows the `:latest` tag that CI publishes on every push to the
default branch.

Two one-time steps before Unraid can pull it:

1. **Make the GHCR package public.** New packages are private, so an anonymous
   pull gets a 403. Set it at *Profile -> Packages -> skylink -> Package
   settings -> Change visibility*. The alternative is a `docker login ghcr.io`
   on the Unraid box with a read:packages token.
2. **Merge to the default branch**, since `:latest` is only tagged there. Until
   then, pull a branch or `sha-` tag instead.

The image installs nothing with `apt`. The JRE is copied from the official
Temurin image, the healthcheck is a Node script rather than `curl`, and
`setpriv` (already in the Debian base) drops to `PUID`/`PGID` in place of
`gosu`. That removes the three packages the build used to depend on, so it does
not break when a Debian mirror is unreachable and there is no package name to
get wrong. Behind a proxy that terminates TLS with its own CA, pass the CA at
build time so `npm` trusts it — build-only, never baked into the image:

```bash
docker build --secret id=ca_bundle,src=/path/to/ca.crt -t skylink .
```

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

`maintenance.js` runs three jobs inside the container:

- **prune** (hourly) drops raw observations past the retention window, and
  vacuums after a large delete.
- **rebuild** (daily) regenerates `sectors.geojson` and `handoffs.json` from the
  aggregates, then hot-reloads them in place — no restart, no stale map.
- **NASR refresh** (every 28 days) rebuilds `artccFrequencies.json` and
  `terminalFrequencies.json` from the current FAA subscriber cycle, then
  hot-reloads them.

The rebuild matters more than it sounds. A graph built from one afternoon
predicts evening handoffs poorly, because sectors *combine* overnight; running
continuously is what closes that coverage gap. Both jobs are env-configurable
and can be disabled with `0`. `POST /api/rebuild` triggers one immediately
(local-only unless `ALLOW_REMOTE_REBUILD=true`).

A rebuild is **staged, checked, then swapped**, because both artifacts are
served live and they are a matched pair. The new map and graph are built beside
the current ones and only renamed into place if both builds succeed, both parse,
and the map has not collapsed to under `REBUILD_MIN_POLYGON_RATIO` (default
`0.5`) of what is currently served. Writing in place was observed to replace a
1,741-polygon map with a 1-polygon one when the graph build failed afterwards —
and still report failure. A rejected rebuild now costs freshness and nothing
else; the reason lands in `maintenance.lastRebuildError`.

The frequency tables are the one set of artifacts that goes stale on someone
else's clock: the committed snapshots are right the day they are built and wrong
four weeks later, and nothing about a running collector notices. The refresh is
staged and gated the same way, but **per table** rather than both-or-nothing —
one comes from NASR's AFF file and the other from TWR, nothing joins them, so a
cycle directory carrying one but not yet the other refreshes what it can. A
table that will not parse, is empty, or has fallen below `NASR_MIN_ROW_RATIO`
(default `0.5`) of the rows being served is rejected, because an out-of-date
table beats an empty one — an empty one means no candidate frequencies at all.
`buildTerminalFrequencies.js` applies a floor of its own, but against whatever
sits at its `--out`; the scheduled refresh writes to an empty staging path, so
it passes `--min-row-ratio 0` and does the comparison here instead, against the
table actually being served and for both tables alike. The builder's own floor
is what guards a run by hand.
Reasons land in `maintenance.lastFrequencyRefreshError`, and
`maintenance.frequencyTables` reports which copy of each table is live and how
many rows it holds.

Both tables live on the data volume, seeded from the image on first run. They
have to: `/app/data` is root-owned while the server runs as PUID/PGID, so a
refresh written beside the code would fail for want of permission and the
schedule would appear to work while refreshing nothing — the bug that moved
`flightCache.json` onto the volume. `sectorFrequency.js` reads the volume's copy
in preference to the baked one and falls back to the baked one, so a bare clone
with no volume still serves frequencies.

The refresh is driven by the cycle, not by the clock. Every
`NASR_REFRESH_INTERVAL_HOURS` (default 24) the container compares each table's
recorded cycle against today's and downloads **only** what is behind, so on all
but one day of a 28-day cycle the whole job is two small file reads. The tables
are also checked at boot and refreshed once, five minutes in, to keep the
download off the startup path.

A 28-day period looks like the obvious choice, since that is exactly how often
the source changes, and it was the original setting. The length was right and
the anchor was wrong: the timer counts from container start, not from the FAA's
cycle boundary, so the two drift apart by however far into a cycle the container
started. A container started on 2026-12-29 would not have refreshed until
2027-01-26, five days after the 2027-01-21 cycle went live, and only a restart
would have closed that window — which made staying current depend on operator
habit. Set `NASR_REFRESH_INTERVAL_HOURS=0` to disable the check entirely and
serve whatever is on the volume.

Which cycle a table holds is recorded in a `.cycle` file beside it, written by
the builder and seeded with the table. The tables are bare JSON arrays with
nowhere to carry it, and the obvious substitute — the file's mtime — is wrong in
the case that matters: mtime is when a file was *written*, not what is in it, so
an image built after a cycle flip from committed tables belonging to the
previous cycle reads as current and would sit a cycle behind until the 28-day
timer came round. A volume seeded before sidecars existed still falls back to
mtime, which is the best guess available there. `/api/health` reports each
table's `builtCycle` next to the `nasrCycle` in force.

### Staying connected

The feed is supervised, because a container is expected to run for months and
every failure has to be survivable without someone noticing it:

- **Reconnects with backoff.** 5 s doubling to 5 min with jitter
  (`SWIM_RETRY_MIN_SECONDS` / `SWIM_RETRY_MAX_SECONDS`), reset by a good connect.
- **Retries causes it can name, slowly.** Rejected credentials (401), a disabled
  queue (503) and a queue on the wrong broker (`NameNotFound`) each print a full
  diagnosis once, then retry up to `SWIM_BLOCKED_RETRY_MAX_MINUTES` (30) apart.
  Earlier these stopped the consumer for good, which is the wrong call for a
  long-running service: all three are repaired *elsewhere* — a password fixed in
  the portal, FAA re-enabling a lapsed queue, a corrected `SWIM_CLIENT_URL` — and
  a process that has given up needs a human to spot it first.
- **Restarts a wedged consumer.** The Solace client retries internally and can
  sit on a half-open socket with no error ever surfacing; the messages simply
  stop. `SWIM_STALL_MINUTES` (15, `0` disables) kills and respawns a child that
  is connected but silent. SFDPS carries US-wide traffic around the clock, so
  real silence is a wedge, not a lull.
- **Says whether data is arriving at all.** `lastMessageAt` is stamped only
  once a position has been extracted, so a queue delivering something this
  parser does not recognise - a different SWIM product, a changed envelope -
  used to read exactly like a queue delivering nothing. Raw stdout bytes are
  now counted before any parsing and reported as `swim.stdoutBytes`, and
  `/api/health` distinguishes the two: *no message yet* against *receiving data
  but nothing this parser recognises*. The second is a bug here; the first is
  upstream.
- **Can show its working.** `SWIM_LOG_RAW=1` echoes every line the Java client
  writes to stderr, prefixed `[SWIM:raw]`, and a bounded sample of stdout -
  the feed's actual XML - prefixed `[SWIM:stdout]`. The sample is
  `SWIM_LOG_SAMPLE_BYTES` (4000) once per consumer start, because that stream
  runs at megabytes a minute. By default only lines that look like
  failures are printed, which keeps a retry loop from repeating the same JNDI
  stack frames forever - but the Solace client reports queue binding and flow
  activation at INFO, and a flow that binds as an inactive standby, the state a
  second consumer lands in on an exclusive queue, is not a failure. So a
  consumer that connects and is handed nothing logs exactly like one that is
  working. Turn this on to tell those apart, and off again afterwards.

### Health

`GET /api/health` has three outcomes, because an unconfigured container is not a
broken one:

| status | code | means |
|---|---|---|
| `ok` | 200 | the feed is delivering, or still inside `HEALTH_BOOT_GRACE_SECONDS` (180) |
| `idle` | 200 | no SWIM credentials set — serving the collected map is all it was asked to do |
| `degraded` | 503 | credentials are set but the feed has gone stale (`HEALTH_STALE_FEED_SECONDS`, 300) |

The process being up is not the failure mode worth watching — the API answers
perfectly well with a dead SWIM connection. `reason` carries the supervisor's own
diagnosis and the healthcheck prints it, so `docker inspect` shows the cause
rather than an exit code. The full supervisor state (phase, attempts, what it is
blocked by, seconds to the next retry) is under `swim`.

Note that 503 marks the container unhealthy; Docker does not restart on health
alone. Recovery is the supervisor's job above. Point an autoheal sidecar at it
if you want a process-level restart as well.

### Notes

- Needs **Node >= 22.14** (for the built-in `node:sqlite`) and **a JRE** (for
  the Solace client jar). The image copies Temurin 21, which the jar is verified
  to run on; `.dockerignore` excludes the JRE bundled for Windows development.
- The jar's own log4j config appends to a rolling `./log/messages.log`, which is
  unwritable in the container and 100 MB x 10 files where it is writable. It is
  replaced by `backend/data/log4j2-swim.xml`, which splits the two streams.
  **The split is load-bearing, not cosmetic.** The jar's `StdoutOutput` is named
  for where it ends up, not how it gets there: it never touches `System.out`,
  it calls `logger.info()` on a logger named `stdout`. Every SFDPS message is
  therefore a log record, and the logging config decides whether the feed
  exists. That logger is routed to `SYSTEM_OUT` with a bare `%msg%n` — bare
  because `swimConsumer.js` parses the stream as raw XML, and a timestamp would
  corrupt every message collection. Diagnostics go to stderr at `warn`.
  A config that sends everything to stderr at `warn`, as this one briefly did,
  connects and authenticates perfectly and silently discards the entire feed.
- **Run one collector, not two.** An SCDS subscription has a single queue, and
  the Windows scheduled task and the container both consume it with the same
  credentials. Depending on whether the queue is exclusive, the second consumer
  either fails to attach or splits the message stream with the first — and a
  split stream means both observatories see roughly half the traffic while
  looking perfectly healthy. Disable the Windows tasks before the container goes
  live:

  ```powershell
  Disable-ScheduledTask -TaskName "SkyLink Collector"
  Disable-ScheduledTask -TaskName "SkyLink SWIM Keepalive"
  ```

  The keepalive is redundant anyway — see the 60-day note below.
- The Windows scheduled task (`scripts/Install-CollectorTask.ps1`) is for
  running on Windows. In a container the restart policy replaces it, and the
  orphaned-process problem goes away because stopping a container kills the
  whole process group.
- Startup makes no network calls at all. The one it used to make - a 932 KB
  `VATSpy.dat` download for frequencies - was removed once upstream dropped the
  `[ATC]` section it parsed. `/api/track` still calls flightradar24 per request.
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
