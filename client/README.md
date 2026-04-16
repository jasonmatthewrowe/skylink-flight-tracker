# SkyLink Client

React + Vite + Leaflet frontend for SkyLink. Talks to the backend at `http://localhost:3001`.

## Run

```
npm install
npm run dev        # http://localhost:5173
npm run build
npm run lint
```

## Components

- [`App.jsx`](src/App.jsx) — search state, 60s auto-refresh, sector-change notifications, sector history
- [`FlightSearch`](src/components/FlightSearch.jsx) — by flight number, or by origin/destination/airline
- [`LiveRouteDashboard`](src/components/LiveRouteDashboard.jsx) — ATC phase, active sector, frequency, LiveATC links
- [`FlightMap`](src/components/FlightMap.jsx) — Leaflet position + ARTCC overlay

## Notifications

The app requests browser notification permission on load and fires a toast on sector handoffs.
