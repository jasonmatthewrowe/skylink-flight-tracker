import { useState, useEffect, useRef, useCallback } from 'react';
import FlightSearch from './components/FlightSearch';
import LiveRouteDashboard from './components/LiveRouteDashboard';

const AUTO_REFRESH_INTERVAL = 60; // seconds

function App() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [flightData, setFlightData] = useState(null);
  const [searchResults, setSearchResults] = useState(null);
  const [fetchedAt, setFetchedAt] = useState(null);
  const [sectorHistory, setSectorHistory] = useState([]); // [{sector, artcc, timestamp}]
  const [countdown, setCountdown] = useState(AUTO_REFRESH_INTERVAL);
  const [notifPermission, setNotifPermission] = useState(Notification.permission);

  const autoRefreshTimer = useRef(null);
  const countdownTimer = useRef(null);
  const lastSectorRef = useRef(null);
  const trackedCallsignRef = useRef(null);

  // Request notification permission on load
  useEffect(() => {
    if (Notification.permission === 'default') {
      Notification.requestPermission().then(p => setNotifPermission(p));
    }
  }, []);

  const fireSectorChangeNotif = useCallback((newSector, callsign) => {
    if (Notification.permission === 'granted') {
      new Notification(`✈️ ${callsign} — Sector Handoff`, {
        body: `Now in ${newSector}`,
        icon: '/favicon.ico',
        tag: 'sector-change'
      });
    }
  }, []);

  const doFetch = useCallback(async (flightNum, isRefresh = false) => {
    setLoading(true);
    setError(null);
    if (!isRefresh) {
      setFlightData(null);
      setSearchResults(null);
      setSectorHistory([]);
      lastSectorRef.current = null;
    }

    try {
      const response = await fetch(`http://localhost:3001/api/track?flight=${encodeURIComponent(flightNum)}`);
      const data = await response.json();

      if (!response.ok) throw new Error(data.error || 'Failed to fetch flight data');

      setFlightData(data);
      setFetchedAt(new Date().toLocaleTimeString());

      // Sector history + notification
      const newSector = data.atc?.activeSubSector;
      if (newSector && newSector !== lastSectorRef.current) {
        if (lastSectorRef.current !== null) {
          // Sector changed — fire notification
          fireSectorChangeNotif(newSector, data.flight?.callsign || flightNum);
        }
        lastSectorRef.current = newSector;
        setSectorHistory(prev => {
          // Avoid duplicate entries
          if (prev.length > 0 && prev[0].sector === newSector) return prev;
          return [
            { sector: newSector, artcc: data.atc?.artcc?.id || '', frequency: data.atc?.sectorFrequency || null, timestamp: new Date().toISOString() },
            ...prev
          ].slice(0, 20); // cap at 20 entries
        });
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [fireSectorChangeNotif]);

  // Auto-refresh engine
  const startAutoRefresh = useCallback((callsign) => {
    stopAutoRefresh();
    setCountdown(AUTO_REFRESH_INTERVAL);

    countdownTimer.current = setInterval(() => {
      setCountdown(prev => {
        if (prev <= 1) return AUTO_REFRESH_INTERVAL;
        return prev - 1;
      });
    }, 1000);

    autoRefreshTimer.current = setInterval(() => {
      doFetch(callsign, true);
      setCountdown(AUTO_REFRESH_INTERVAL);
    }, AUTO_REFRESH_INTERVAL * 1000);
  }, [doFetch]);

  const stopAutoRefresh = useCallback(() => {
    clearInterval(autoRefreshTimer.current);
    clearInterval(countdownTimer.current);
    autoRefreshTimer.current = null;
    countdownTimer.current = null;
  }, []);

  // Cleanup on unmount
  useEffect(() => () => stopAutoRefresh(), [stopAutoRefresh]);

  const handleSearch = useCallback(async (flightNum, isRefresh = false) => {
    trackedCallsignRef.current = flightNum;
    await doFetch(flightNum, isRefresh);
    if (!isRefresh) startAutoRefresh(flightNum);
  }, [doFetch, startAutoRefresh]);

  const handleClear = useCallback(() => {
    setFlightData(null);
    setSectorHistory([]);
    lastSectorRef.current = null;
    trackedCallsignRef.current = null;
    stopAutoRefresh();
  }, [stopAutoRefresh]);

  const handleAdvancedSearch = async (origin, destination, airline) => {
    setLoading(true);
    setError(null);
    setFlightData(null);
    setSearchResults(null);
    stopAutoRefresh();

    try {
      const response = await fetch(`http://localhost:3001/api/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ origin, destination, airline })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Search failed');
      setSearchResults(data.flights);
      if (data.flights.length === 0) {
        setError('No flights found matching those criteria in currently monitored airspace.');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ padding: '20px' }}>
      <header style={{ display: 'flex', justifyContent: 'center', margin: '20px 0 60px 0' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '15px' }}>
          <div style={{ width: '40px', height: '40px', background: 'var(--accent-color)', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 0 20px rgba(59,130,246,0.5)' }}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.2-1.1.6L3 8l6 5-4 4-3-1-2 2 5 5 2-2-1-3 4-4 5 6c.4-.2.7-.6.6-1.1z" />
            </svg>
          </div>
          <span style={{ fontSize: '1.5rem', fontWeight: '700', letterSpacing: '1px' }}>SKY<span style={{ color: 'var(--accent-color)' }}>LINK</span></span>
        </div>
      </header>

      {!flightData && (
        <FlightSearch
          onSearch={handleSearch}
          onAdvancedSearch={handleAdvancedSearch}
          isLoading={loading}
        />
      )}

      {error && (
        <div className="glass-panel" style={{ maxWidth: '600px', margin: '20px auto', borderLeft: '4px solid #ef4444' }}>
          <p style={{ margin: 0, color: '#ef4444' }}>{error}</p>
          <button onClick={() => setError(null)} style={{ background: 'none', border: 'none', color: '#fff', textDecoration: 'underline', marginTop: '10px', cursor: 'pointer', padding: 0 }}>Try Again</button>
        </div>
      )}

      {searchResults && searchResults.length > 0 && !flightData && (
        <div className="glass-panel" style={{ maxWidth: '800px', margin: '20px auto' }}>
          <h2 style={{ marginTop: 0, color: 'var(--accent-color)' }}>Found {searchResults.length} Flights</h2>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', textAlign: 'left', borderCollapse: 'collapse' }}>
              <thead>
                <tr>
                  <th style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>Callsign</th>
                  <th style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>Aircraft</th>
                  <th style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>Altitude</th>
                  <th style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.1)' }}>Route</th>
                  <th style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.1)' }}></th>
                </tr>
              </thead>
              <tbody>
                {searchResults.map((f, idx) => (
                  <tr key={idx} style={{ background: idx % 2 === 0 ? 'rgba(0,0,0,0.1)' : 'transparent' }}>
                    <td style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}><strong>{f.callsign || 'N/A'}</strong></td>
                    <td style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>{f.aircraft || '?'}</td>
                    <td style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>{f.altitude} ft</td>
                    <td style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>{f.origin || '?'} ➔ {f.destination || '?'}</td>
                    <td style={{ padding: '10px', borderBottom: '1px solid rgba(255,255,255,0.05)', textAlign: 'right' }}>
                      <button
                        className="btn-primary"
                        onClick={() => handleSearch(f.callsign)}
                        style={{ padding: '5px 10px', fontSize: '0.8rem' }}
                      >
                        Track
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {flightData && (
        <div style={{ position: 'relative' }}>
          {loading && (
            <div style={{ position: 'absolute', top: 10, right: 10, background: 'var(--accent-color)', padding: '5px 10px', borderRadius: '4px', fontSize: '0.8rem', zIndex: 10, boxShadow: '0 0 10px rgba(0,0,0,0.5)' }}>
              Updating...
            </div>
          )}
          <LiveRouteDashboard
            data={flightData}
            sectorHistory={sectorHistory}
            countdown={countdown}
            fetchedAt={fetchedAt}
            onClear={handleClear}
            onRefresh={() => { doFetch(trackedCallsignRef.current, true); startAutoRefresh(trackedCallsignRef.current); }}
          />
        </div>
      )}
    </div>
  );
}

export default App;
