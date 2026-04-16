# SkyLink Backend

Express API + FAA SWIM consumer. Serves the client and brokers data between Flightradar24, VATSpy, the FAA SWIM feed, and LiveATC.

## Run

```
node server.js        # starts Express on :3001
```

On first run, fetch the bundled JRE used by the SWIM consumer:

```
node downloadJre.js
```

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| GET  | `/api/track?flight=UA123` | Position + ARTCC + sub-sector + frequency + matched LiveATC feeds |
| POST | `/api/search` | Filter live traffic by `origin` / `destination` / `airline` |
| GET  | `/api/data` | HTML view of the in-memory SWIM event stream |

## Data sources

- **Flightradar24** — position/callsign via zone `feed.js` bounds sweeps (4 quadrants covering CONUS)
- **VATSpy** ([`data/Boundaries.geojson`](data/Boundaries.geojson)) — ARTCC boundary polygons; rings auto-closed on load
- **VATSpy.dat** — per-sector ATC frequencies, fetched on startup
- **FAA SWIM** — real-time sector assignments via [`swimConsumer.js`](swimConsumer.js) (backed by the Java JMS consumer in [`src/main/java`](src/main/java)) feeding `flightSectorCache`
- **sct2 sector geometry** ([`data/ZKC.sct2`](data/ZKC.sct2), [`data/ZLA.sct2`](data/ZLA.sct2)) — parsed by [`sct2Parser.js`](sct2Parser.js) as geometry fallback when SWIM is cold
- **FAA / TRACON tables** ([`data/faaFrequencies.js`](data/faaFrequencies.js)) — hardcoded frequency lookups
- **LiveATC** ([`data/liveatcFeeds.js`](data/liveatcFeeds.js) + puppeteer scrape) — resolves the audio stream for the active sector or airport

## Phase heuristic

`altitude < 5000`  → Tower / Ground  
`altitude < 12000` → Departure / Approach  
`altitude < 18000` → Transitioning  
otherwise          → Enroute Center

## Configuration

Copy [`.env.template`](.env.template) → `.env` and fill in SWIM credentials before starting the consumer.

## Layout

```
server.js                 Express app + API routes
swimConsumer.js           FAA SWIM ingest → flightSectorCache
sct2Parser.js             sct2 sector file parser
fetchAeroNav.js           FAA chart helpers
data/                     Boundaries, sct2 files, frequency tables
src/main/java/...         Java JMS/AMQP consumer used by swimConsumer
bin/run, bin/run.bat      launch scripts for the Java consumer
downloadJre.js            one-time JRE fetch
```
