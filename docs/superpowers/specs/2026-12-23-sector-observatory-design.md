# Sector Observatory — design

## Intent

Follow a flight's ATC comms live on LiveATC as it crosses the country, by
knowing which sector it enters next and tuning that feed before the handoff.
A per-ARTCC sector map makes the flight's path picturable so the next sector
can be reasoned about rather than guessed.

## Goals

- Record every SWIM observation as `(ts, callsign, lat, lon, altitude, facility, sector)`.
- Store it queryably, for ad-hoc questions now and map generation later.
- Generate altitude-banded sector polygons per ARTCC, rendered on the existing map.
- Build a handoff adjacency graph: what actually follows sector X.
- Resolve sector -> frequency so a LiveATC deep link can be produced.

## Non-goals

- Replacing FAA/authoritative sector geometry. This is an observational map.
- Real-time sector prediction as an automated feature. The map informs a human.

## Anti-goals

- Scraping LiveATC, or any automated access to it. Deep links only.
- Evading bot detection anywhere.

## Constraints

- LiveATC Terms of Use: no scraping, audio streams not usable in third-party
  products. Existing code violates this and is removed as part of this work.
- Sectors combine and decombine through the day. Each sector ID is stored and
  mapped separately regardless (user decision).
- Sectors stratify by altitude; the map must be altitude-banded.
- Coverage follows traffic: this maps used airspace, not legal boundaries.

## Approaches considered

1. **Authoritative geometry (sct2 / FAA)** — rejected for the map. The repo's
   sct2 source is 404, and sct2 `[ARTCC]` sections are display line segments
   without the FAA sector IDs SWIM reports, so joining them is its own project.
2. **Observational point cloud -> concave hull** — chosen. Keyed by exactly the
   sector IDs SWIM emits, uses `@turf/turf` already in the project, and yields
   the handoff graph for free.
3. **Live query with no store** — rejected. Cannot build shapes or history.

Storage: `node:sqlite` (built into Node 22) over a JSONL file or a native
driver. Queryable immediately, single file, no new dependency, no build step.

## The build

- `backend/observatory.js` — schema + insert path, called from the SWIM parser.
- `backend/swimConsumer.js` — extract position/altitude (currently discarded)
  and record each observation.
- `backend/buildSectorMap.js` — point cloud -> concave hull per
  (facility, sector, altitude band) -> GeoJSON shaped like `Boundaries.geojson`.
- Altitude bands: LOW < 24000, HIGH 24000-34000, SUPER >= 34000 ft.
- Scraper removal from `server.js`; LiveATC reduced to generated deep links,
  including `search/f.php?freq=<freq>` once a frequency is known.

## Left to the builder

- Concave-hull tolerance per band; tune against observed density.
- Whether low-sample sectors (< N points) are emitted or withheld.
