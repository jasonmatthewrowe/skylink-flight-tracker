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

First run only: `cd backend && node downloadJre.js` to fetch the JRE used by the SWIM consumer.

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
