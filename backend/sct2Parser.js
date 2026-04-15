import fs from 'fs';
import * as turf from '@turf/turf';

function parseCoordinate(coordStr) {
    // Format: N041.00.00.000
    const parts = coordStr.split('.');
    if (parts.length < 3) return 0;
    
    let dir = parts[0][0]; // N, S, E, W
    let deg = parseInt(parts[0].substring(1), 10);
    let min = parseInt(parts[1], 10);
    let sec = parseInt(parts[2], 10);
    let frac = parts.length > 3 ? parseInt(parts[3], 10) : 0;
    
    // Frac length can vary, let's treat it safely as thousandths of a second
    let decimal = deg + (min / 60) + (sec / 3600) + (frac / 3600000);
    
    if (dir === 'S' || dir === 'W') {
        decimal = decimal * -1;
    }
    return decimal;
}

export function parseSct2File(filePath) {
    if (!fs.existsSync(filePath)) return null;

    const raw = fs.readFileSync(filePath, 'utf-8');
    const lines = raw.split(/\r?\n/);
    
    let parsingSection = false;
    let sectors = [];
    
    let currentSectorName = null;
    let currentLines = [];

    const flushSector = () => {
        if (currentSectorName && currentLines.length > 0) {
            // currentLines consists of [lat1, lon1, lat2, lon2] arrays representing line segments
            // To make a polygon in Turf, we need a closed ring: [lon, lat] points
            let coords = [];
            // We blindly connect the dots assuming they are ordered properly or form a continuous loop.
            // A perfect parser would trace the line segments precisely, but for the MVP:
            for (let segment of currentLines) {
                // segment = [lat1, lon1, lat2, lon2]
                coords.push([segment[1], segment[0]]);
            }
            // Add the final point to close the ring if needed
            let lastSegment = currentLines[currentLines.length - 1];
            coords.push([lastSegment[3], lastSegment[2]]);
            
            // Turf Polygons must be closed
            const first = coords[0];
            const last = coords[coords.length - 1];
            if (first[0] !== last[0] || first[1] !== last[1]) {
                coords.push([...first]); // Ensure closed ring
            }
            
            try {
                // GeoJSON Polygon
                const polygon = turf.polygon([[...coords]], { name: currentSectorName });
                sectors.push(polygon);
            } catch (e) {
                console.error(`Skipping invalid polygon for ${currentSectorName}:`, e.message);
            }
        }
        currentSectorName = null;
        currentLines = [];
    };

    for (let i = 0; i < lines.length; i++) {
        let line = lines[i].trim();
        if (line.startsWith(';')) continue; // Comment
        if (!line) continue; // Empty line
        
        if (line.startsWith('[')) {
            flushSector();
            // We only care about ARTCC HIGH/LOW
            if (line === '[ARTCC HIGH]' || line === '[ARTCC LOW]' || line === '[ARTCC]') {
                parsingSection = true;
            } else {
                parsingSection = false;
            }
            continue;
        }

        if (parsingSection) {
            // Is it a coordinate line or a name?
            // Coordinate lines start with N or S and have W or E
            if ((line.startsWith('N') || line.startsWith('S')) && line.includes(' ')) {
                // It's a Segment line: "N043.00.00.000 W093.00.00.000 N043.00.00.000 W089.00.00.000"
                const parts = line.split(/\s+/);
                if (parts.length >= 4) {
                    const lat1 = parseCoordinate(parts[0]);
                    const lon1 = parseCoordinate(parts[1]);
                    const lat2 = parseCoordinate(parts[2]);
                    const lon2 = parseCoordinate(parts[3]);
                    if (lat1 !== 0 && lon1 !== 0) {
                        currentLines.push([lat1, lon1, lat2, lon2]);
                    }
                }
            } else {
                // It's a Sector Name
                flushSector();
                currentSectorName = line;
            }
        }
    }
    flushSector(); // Final flush

    return turf.featureCollection(sectors);
}
