# SkyLink Flight Tracker

Real-time flight tracker that ties live US traffic to the controlling ARTCC, sub-sector, frequency, and LiveATC audio feed.

## What it does

Enter a flight (e.g. `UA123`) and SkyLink will:
- Pull the aircraft's position from Flightradar24 bounds sweeps
- Identify the controlling ARTCC from VATSpy boundary polygons
- Look up the active sub-sector from the live FAA SWIM feed (with sct2 geometry as fallback)
- Match the sector/airport to a LiveATC stream and scrape the feed list
- Push a browser notification on sector handoffs

## Architecture

- **Backend** ([`backend/`](backend)) — Node.js + Express on `:3001`. Fetches FR24, runs a Java SWIM/JMS consumer against the FAA feed, loads VATSpy boundaries + sct2 sector geometry, scrapes LiveATC with puppeteer-core. See [backend/README.md](backend/README.md).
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

## API

- `GET  /api/track?flight=UA123` — full track + ATC context for one flight
- `POST /api/search` — filter live traffic by `{origin, destination, airline}`
- `GET  /api/data` — HTML dashboard of the raw SWIM event stream

## Repo layout

```
backend/   Express API, SWIM consumer, sector data
client/    React UI
start-servers.bat   launches both dev servers
push-to-github.bat  convenience push to origin/master
```
