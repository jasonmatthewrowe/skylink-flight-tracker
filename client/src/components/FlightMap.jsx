import { useEffect } from 'react';
import { MapContainer, TileLayer, Marker, Popup, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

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

export default function FlightMap({ flight, artccName }) {
    if (!flight?.latitude || !flight?.longitude) return null;

    const { latitude, longitude, heading, callsign, altitude, speed } = flight;

    return (
        <div style={{ borderRadius: '10px', overflow: 'hidden', border: '1px solid rgba(255,255,255,0.1)', marginBottom: '20px' }}>
            <MapContainer
                center={[latitude, longitude]}
                zoom={7}
                style={{ height: '320px', width: '100%', background: '#0f172a' }}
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
                <MapUpdater lat={latitude} lon={longitude} />
                <Marker position={[latitude, longitude]} icon={planeIcon(heading || 0)}>
                    <Popup>
                        <div style={{ fontFamily: 'monospace', fontSize: '13px', lineHeight: '1.6' }}>
                            <strong>{callsign}</strong><br />
                            Alt: {altitude?.toLocaleString()} ft<br />
                            Speed: {speed} kts<br />
                            Heading: {heading}°<br />
                            {artccName ? <>ATC: {artccName}</> : null}
                        </div>
                    </Popup>
                </Marker>
            </MapContainer>
        </div>
    );
}
