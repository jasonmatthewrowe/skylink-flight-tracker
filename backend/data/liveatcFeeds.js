/**
 * Static LiveATC feed lookup table for all 22 US En Route ARTCCs.
 * 
 * Structure:
 *   key = FAA/SWIM sector identifier prefix (e.g. "ZDV", "ZKC")
 *   value.searchUrl = LiveATC search page for that center
 *   value.sectors = map of known sector numbers -> specific LiveATC play page
 * 
 * Sector-level URLs follow the pattern:
 *   https://www.liveatc.net/play/<feedname>.pls
 * 
 * Where <feedname> is the feed's unique name on LiveATC.
 * These are stable and rarely change.
 * 
 * NOTE: Not every sector has a dedicated LiveATC feed. For those,
 * we fall back to the center's general search page.
 */

export const LIVEATC_FEEDS = {
    // ZAU - Chicago Center
    ZAU: {
        name: 'Chicago Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZAU',
        sectors: {}
    },
    // ZBW - Boston Center
    ZBW: {
        name: 'Boston Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZBW',
        sectors: {}
    },
    // ZDC - Washington Center
    ZDC: {
        name: 'Washington Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZDC',
        sectors: {}
    },
    // ZDV - Denver Center
    ZDV: {
        name: 'Denver Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZDV',
        sectors: {
            '28': 'https://www.liveatc.net/search/?icao=ZDV',
            '29': 'https://www.liveatc.net/search/?icao=ZDV',
        }
    },
    // ZFW - Fort Worth Center
    ZFW: {
        name: 'Fort Worth Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZFW',
        sectors: {}
    },
    // ZHU - Houston Center
    ZHU: {
        name: 'Houston Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZHU',
        sectors: {}
    },
    // ZID - Indianapolis Center
    ZID: {
        name: 'Indianapolis Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZID',
        sectors: {}
    },
    // ZJX - Jacksonville Center
    ZJX: {
        name: 'Jacksonville Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZJX',
        sectors: {}
    },
    // ZKC - Kansas City Center
    ZKC: {
        name: 'Kansas City Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZKC',
        sectors: {}
    },
    // ZLA - Los Angeles Center
    ZLA: {
        name: 'Los Angeles Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZLA',
        sectors: {}
    },
    // ZLC - Salt Lake City Center
    ZLC: {
        name: 'Salt Lake City Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZLC',
        sectors: {}
    },
    // ZMA - Miami Center (OCEANIC)
    ZMA: {
        name: 'Miami Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZMA',
        sectors: {}
    },
    // ZME - Memphis Center
    ZME: {
        name: 'Memphis Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZME',
        sectors: {}
    },
    // ZMP - Minneapolis Center
    ZMP: {
        name: 'Minneapolis Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZMP',
        sectors: {}
    },
    // ZNY - New York Center
    ZNY: {
        name: 'New York Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZNY',
        sectors: {}
    },
    // ZOA - Oakland Center
    ZOA: {
        name: 'Oakland Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZOA',
        sectors: {}
    },
    // ZOB - Cleveland Center
    ZOB: {
        name: 'Cleveland Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZOB',
        sectors: {}
    },
    // ZSE - Seattle Center
    ZSE: {
        name: 'Seattle Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZSE',
        sectors: {}
    },
    // ZTL - Atlanta Center
    ZTL: {
        name: 'Atlanta Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZTL',
        sectors: {}
    },
    // ZAB - Albuquerque Center
    ZAB: {
        name: 'Albuquerque Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZAB',
        sectors: {}
    },
    // ZAN - Anchorage Center (Alaska)
    ZAN: {
        name: 'Anchorage Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZAN',
        sectors: {}
    },
    // ZHN - Honolulu Center (Hawaii)
    ZHN: {
        name: 'Honolulu Center',
        searchUrl: 'https://www.liveatc.net/search/?icao=ZHN',
        sectors: {}
    }
};

/**
 * Given a SWIM sector string like "ZDV Sector 28", return the best LiveATC URL.
 * Falls back to the center's general search page if no specific sector feed exists.
 */
export function getLiveAtcUrl(sectorString, artccId) {
    // sectorString format: "ZDV Sector 28" or null
    // artccId format: "KZDV"

    // Try to derive center code from sectorString first
    let centerCode = null;
    let sectorNum = null;

    if (sectorString) {
        // e.g. "ZDV Sector 28"
        const match = sectorString.match(/^([A-Z]{3})\s+Sector\s+(\d+)/i);
        if (match) {
            centerCode = match[1].toUpperCase();
            sectorNum = match[2];
        }
    }

    // Fallback: derive from ARTCC id e.g. "KZDV" -> "ZDV"
    if (!centerCode && artccId) {
        centerCode = artccId.replace(/^K/, '').toUpperCase();
    }

    if (!centerCode) return null;

    const feed = LIVEATC_FEEDS[centerCode];
    if (!feed) return `https://www.liveatc.net/search/?icao=${centerCode}`;

    // Return sector-specific URL if we have it, otherwise general search
    if (sectorNum && feed.sectors[sectorNum]) {
        return feed.sectors[sectorNum];
    }

    return feed.searchUrl;
}
