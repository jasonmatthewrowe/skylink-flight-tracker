import { useEffect, useMemo, useState } from 'react';
import { MapContainer, TileLayer, Marker, Popup, GeoJSON, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

const BANDS = [
    { id: 'LOW', label: 'LOW', hint: 'below FL240' },
    { id: 'HIGH', label: 'HIGH', hint: 'FL240 - FL340' },
    { id: 'SUPER', label: 'SUPER', hint: 'FL340 and above' },
];

// Rank-keyed styling. The current sector is the reference point; predicted
// sectors step down in prominence so the most likely next handoff reads first.
const STYLE = {
    current: { color: '#fbbf24', weight: 2.5, fillColor: '#fbbf24', fillOpacity: 0.28 },
    p0: { color: '#22c55e', weight: 2.0, fillColor: '#22c55e', fillOpacity: 0.26 },
    p1: { color: '#4ade80', weight: 1.5, fillColor: '#4ade80', fillOpacity: 0.16 },
    p2: { color: '#86efac', weight: 1.2, fillColor: '#86efac', fillOpacity: 0.10 },
    other: { color: '#475569', weight: 0.6, fillColor: '#64748b', fillOpacity: 0.04 },
};

// Custom rotating plane icon
function planeIcon(heading) {
    return L.divIcon({
        className: '',
        html: `<div style="
            width: 32px; height: 32px;
            display: flex; align-items: center; justify-content: center;
            transform: rotate(${heading}deg);
            filter: drop-shadow(0 0 6px rgba(59,130,246,0.8));
        ">
            <svg viewBox="0 0 24 24" width="28" height="28" fill="#3b82f6" xmlns="http://www.w3.org/2000/svg">
                <path d="M21 16v-2l-8-5V3.5A1.5 1.5 0 0 0 11.5 2A1.5 1.5 0 0 0 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>
            </svg>
        </div>`,
        iconSize: [32, 32],
        iconAnchor: [16, 16],
    });
}

// Sub-component to recenter map when flight position changes
function MapUpdater({ lat, lon }) {
    const map = useMap();
    useEffect(() => {
        map.setView([lat, lon], map.getZoom(), { animate: true });
    }, [lat, lon, map]);
    return null;
}

/** "ZAU Sector 76" | "ZAU/76" -> "ZAU/76" */
function normaliseSector(s) {
    if (!s) return null;
    const m = String(s).trim().match(/^([A-Z0-9]{3})\s+Sector\s+([A-Z0-9]+)$/i);
    if (m) return `${m[1].toUpperCase()}/${m[2].toUpperCase()}`;
    return /^[A-Z0-9]{3}\/[A-Z0-9]+$/i.test(s) ? s.toUpperCase() : null;
}

export default function FlightMap({ flight, artccName, activeSubSector, nextSectors, band: flightBand }) {
    const [showSectors, setShowSectors] = useState(true);
    const [band, setBand] = useState(flightBand || 'HIGH');
    const [sectors, setSectors] = useState(null);
    const [loadErr, setLoadErr] = useState(null);

    // Follow the aircraft's own band as it climbs or descends, unless the
    // user has taken manual control of the selector.
    const [manualBand, setManualBand] = useState(false);
    useEffect(() => {
        if (!manualBand && flightBand) setBand(flightBand);
    }, [flightBand, manualBand]);

    const currentKey = normaliseSector(activeSubSector);
    const predicted = useMemo(
        () => (nextSectors?.predictions || []).map(p => p.sector),
        [nextSectors]
    );

    // Only the facilities actually in play - the whole country would be
    // ~550 polygons per band and the map would crawl.
    const facilities = useMemo(() => {
        const set = new Set();
        if (currentKey) set.add(currentKey.split('/')[0]);
        for (const s of predicted) set.add(s.split('/')[0]);
        return [...set].sort();
    }, [currentKey, predicted]);

    useEffect(() => {
        if (!showSectors || !band || facilities.length === 0) { setSectors(null); return; }
        let cancelled = false;
        setLoadErr(null);
        Promise.all(
            facilities.map(f =>
                fetch(`/api/sectors?band=${encodeURIComponent(band)}&facility=${encodeURIComponent(f)}`)
                    .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
            )
        )
            .then(results => {
                if (cancelled) return;
                setSectors({
                    type: 'FeatureCollection',
                    features: results.flatMap(r => r.features || []),
                });
            })
            .catch(e => { if (!cancelled) { setLoadErr(e.message); setSectors(null); } });
        return () => { cancelled = true; };
    }, [band, facilities.join(','), showSectors]);

    if (!flight?.latitude || !flight?.longitude) return null;
    const { latitude, longitude, heading, callsign, altitude, speed } = flight;

    const styleFor = (feature) => {
        const key = `${feature.properties.facility}/${feature.properties.sector}`;
        if (key === currentKey) return STYLE.current;
        const rank = predicted.indexOf(key);
        if (rank === 0) return STYLE.p0;
        if (rank === 1) return STYLE.p1;
        if (rank === 2) return STYLE.p2;
        return STYLE.other;
    };

    const onEachSector = (feature, layer) => {
        const { facility, sector, band: b, points } = feature.properties;
        const key = `${facility}/${sector}`;
        const pred = (nextSectors?.predictions || []).find(p => p.sector === key);
        const role = key === currentKey
            ? '<span style="color:#fbbf24">CURRENT</span>'
            : pred
                ? `<span style="color:#22c55e">NEXT - ${(pred.probability * 100).toFixed(0)}% (${pred.observations} obs)</span>`
                : '<span style="color:#94a3b8">observed sector</span>';
        layer.bindTooltip(
            `<div style="font-family:monospace;font-size:12px;line-height:1.5">
                <strong>${facility} Sector ${sector}</strong><br/>${b} band<br/>${role}<br/>
                <span style="color:#64748b">${points.toLocaleString()} samples</span>
             </div>`,
            { sticky: true }
        );
    };

    const btn = (active) => ({
        padding: '3px 9px',
        fontSize: '11px',
        fontFamily: 'monospace',
        borderRadius: '4px',
        cursor: 'pointer',
        border: `1px solid ${active ? '#38bdf8' : 'rgba(255,255,255,0.15)'}`,
        background: active ? 'rgba(56,189,248,0.18)' : 'transparent',
        color: active ? '#38bdf8' : '#94a3b8',
    });

    return (
        <div style={{ marginBottom: '20px' }}>
            <div style={{
                display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
                padding: '8px 10px', background: 'rgba(15,23,42,0.6)',
                border: '1px solid rgba(255,255,255,0.1)', borderBottom: 'none',
                borderRadius: '10px 10px 0 0', fontSize: '11px', color: '#94a3b8',
            }}>
                <button style={btn(showSectors)} onClick={() => setShowSectors(s => !s)}>
                    {showSectors ? '\u25A0 sectors' : '\u25A1 sectors'}
                </button>

                <span style={{ opacity: showSectors ? 1 : 0.35, display: 'flex', gap: '4px', alignItems: 'center' }}>
                    <span style={{ marginRight: '2px' }}>altitude band:</span>
                    {BANDS.map(b => (
                        <button
                            key={b.id}
                            title={b.hint}
                            disabled={!showSectors}
                            style={btn(band === b.id)}
                            onClick={() => { setManualBand(true); setBand(b.id); }}
                        >{b.label}</button>
                    ))}
                    {manualBand && (
                        <button style={{ ...btn(false), borderStyle: 'dashed' }}
                            onClick={() => setManualBand(false)}
                            title="Follow the aircraft's altitude again">auto</button>
                    )}
                </span>

                {showSectors && (
                    <span style={{ marginLeft: 'auto', display: 'flex', gap: '10px', alignItems: 'center' }}>
                        <Swatch c="#fbbf24" label="current" />
                        <Swatch c="#22c55e" label="predicted next" />
                        {sectors && <span style={{ color: '#475569' }}>{sectors.features.length} polys</span>}
                        {loadErr && <span style={{ color: '#f87171' }}>sectors: {loadErr}</span>}
                    </span>
                )}
            </div>

            <div style={{ borderRadius: '0 0 10px 10px', overflow: 'hidden', border: '1px solid rgba(255,255,255,0.1)' }}>
                <MapContainer
                    center={[latitude, longitude]}
                    zoom={7}
                    style={{ height: '420px', width: '100%', background: '#0f172a' }}
                    zoomControl={true}
                    attributionControl={true}
                >
                    {/* Esri dark canvas — keyless. CARTO basemaps now return an
                        "API KEY REQUIRED" placeholder tile instead of a 4xx. */}
                    <TileLayer
                        url="https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}"
                        attribution='&copy; <a href="https://www.esri.com/">Esri</a>'
                        maxZoom={16}
                    />

                    {showSectors && sectors && sectors.features.length > 0 && (
                        <GeoJSON
                            /* react-leaflet caches the layer, so the key must
                               change whenever the data or the highlight does. */
                            key={`${band}|${facilities.join(',')}|${currentKey}|${predicted.join(',')}`}
                            data={sectors}
                            style={styleFor}
                            onEachFeature={onEachSector}
                        />
                    )}

                    <MapUpdater lat={latitude} lon={longitude} />
                    <Marker position={[latitude, longitude]} icon={planeIcon(heading || 0)}>
                        <Popup>
                            <div style={{ fontFamily: 'monospace', fontSize: '13px', lineHeight: '1.6' }}>
                                <strong>{callsign}</strong><br />
                                Alt: {altitude?.toLocaleString()} ft<br />
                                Speed: {speed} kts<br />
                                Heading: {heading}°<br />
                                {artccName ? <>ATC: {artccName}<br /></> : null}
                                {activeSubSector ? <>Sector: {activeSubSector}</> : null}
                            </div>
                        </Popup>
                    </Marker>
                </MapContainer>
            </div>
        </div>
    );
}

function Swatch({ c, label }) {
    return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
            <span style={{
                width: '10px', height: '10px', borderRadius: '2px',
                background: c, opacity: 0.65, border: `1px solid ${c}`,
            }} />
            {label}
        </span>
    );
}
