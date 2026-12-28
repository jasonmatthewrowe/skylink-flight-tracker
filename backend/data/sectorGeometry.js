/**
 * sectorGeometry.js — single owner of data/sectors.geojson.
 *
 * The observed sector polygons are wanted in three places (the map API, the
 * handoff predictor's centroids, and frequency matching), and the file is
 * 1.2 MB, so it is parsed once here and shared.
 *
 * Sectors are keyed by (facility, sector, band) because they overlap
 * vertically — "ZAU/76" is a different shape at LOW than at SUPER.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as turf from '@turf/turf';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// In a container the artifacts live on the mounted volume so rebuilds persist
// across image updates; in dev they sit next to this module.
const DATA_DIR = process.env.SKYLINK_DATA_DIR || __dirname;
const GEO_PATH = process.env.SECTORS_GEOJSON || path.join(DATA_DIR, 'sectors.geojson');

let geo = null;
let loadError = null;
const byKey = new Map();        // "FAC/SEC|BAND" -> feature
const byBand = new Map();       // "BAND" and "BAND|FAC" -> [features]
const centroidCache = new Map();

function load() {
    if (geo || loadError) return geo;
    try {
        geo = JSON.parse(fs.readFileSync(GEO_PATH, 'utf8'));
        for (const f of geo.features) {
            const { facility, sector, band } = f.properties;
            byKey.set(`${facility}/${sector}|${band}`, f);
            for (const k of [band, `${band}|${facility}`]) {
                if (!byBand.has(k)) byBand.set(k, []);
                byBand.get(k).push(f);
            }
        }
        console.log(`[Sectors] Loaded ${geo.features.length} observed sector polygons`);
    } catch (e) {
        loadError = e;
        console.warn(`[Sectors] No sector polygons (${e.code || e.message}). Run: node buildSectorMap.js`);
    }
    return geo;
}

/**
 * Drop the cached polygons so the next call re-reads sectors.geojson.
 * Used after a scheduled rebuild, so a long-running collector picks up fresh
 * boundaries without a restart.
 */
export function reload() {
    geo = null;
    loadError = null;
    byKey.clear();
    byBand.clear();
    centroidCache.clear();
    return !!load();
}

export function available() {
    return !!load();
}

export function allFeatures() {
    return load() ? geo.features : [];
}

/** Features for a band, optionally narrowed to one facility. */
export function featuresFor(band, facility) {
    load();
    if (!band) return allFeatures();
    return byBand.get(facility ? `${band}|${facility}` : band) || [];
}

/**
 * The polygon for a sector. Falls back to another band's shape when the
 * requested band was never observed, since an approximate footprint beats
 * none for containment tests.
 */
export function getPolygon(facility, sector, band) {
    load();
    if (!geo) return null;
    if (band) {
        const exact = byKey.get(`${facility}/${sector}|${band}`);
        if (exact) return exact;
    }
    for (const b of ['HIGH', 'SUPER', 'LOW']) {
        const f = byKey.get(`${facility}/${sector}|${b}`);
        if (f) return f;
    }
    return null;
}

/** Centroid [lon, lat] for a sector, band-specific where available. */
export function getCentroid(facility, sector, band) {
    const cacheKey = `${facility}/${sector}|${band || '*'}`;
    if (centroidCache.has(cacheKey)) return centroidCache.get(cacheKey);
    const poly = getPolygon(facility, sector, band);
    let c = null;
    if (poly) {
        try { c = turf.centroid(poly).geometry.coordinates; } catch { c = null; }
    }
    centroidCache.set(cacheKey, c);
    return c;
}

/** Is this point inside this sector's polygon? */
export function containsPoint(polygon, lon, lat) {
    if (!polygon) return false;
    try {
        return turf.booleanPointInPolygon(turf.point([lon, lat]), polygon);
    } catch {
        return false;
    }
}

/**
 * Which ARTCC's observed airspace contains this point.
 *
 * Terminal facilities (TRACONs, approach controls) have observed polygons of
 * their own but no rows in the NASR ARTCC frequency table, so they would
 * otherwise get an empty candidate list. The overlying centre is a real,
 * checkable answer for the same airspace at the same altitude - not the
 * terminal controller's own frequency, and labelled as such by the caller.
 *
 * Prefers a polygon in the same altitude band, then any band, since a terminal
 * sector's band does not always have an exact centre counterpart.
 */
export function overlyingCenter(lon, lat, band) {
    if (lat == null || lon == null) return null;
    load();
    const isCenter = f => /^Z[A-Z]{2}$/.test(f);
    for (const key of [band, null]) {
        const pool = key ? (byBand.get(key) || []) : (geo?.features || []);
        for (const f of pool) {
            if (!isCenter(f.properties.facility)) continue;
            if (containsPoint(f, lon, lat)) return f.properties.facility;
        }
    }
    return null;
}

/** Coverage summary, for /api/sectors/meta. */
export function summary() {
    load();
    const facilities = new Map();
    for (const f of allFeatures()) {
        const { facility, sector, band } = f.properties;
        if (!facilities.has(facility)) facilities.set(facility, { sectors: new Set(), bands: new Set() });
        facilities.get(facility).sectors.add(sector);
        facilities.get(facility).bands.add(band);
    }
    return {
        polygons: allFeatures().length,
        error: loadError ? (loadError.code || loadError.message) : null,
        facilities: [...facilities]
            .map(([id, v]) => ({ id, sectors: v.sectors.size, bands: [...v.bands].sort() }))
            .sort((a, b) => b.sectors - a.sectors)
    };
}
