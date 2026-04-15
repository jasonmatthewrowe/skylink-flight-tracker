import { useState } from 'react';

export default function FlightSearch({ onSearch, onAdvancedSearch, isLoading }) {
  const [activeTab, setActiveTab] = useState('callsign');
  
  // Callsign state
  const [flightStr, setFlightStr] = useState('');
  
  // Advanced state
  const [origin, setOrigin] = useState('');
  const [destination, setDestination] = useState('');
  const [airline, setAirline] = useState('');

  const handleCallsignSubmit = (e) => {
    e.preventDefault();
    if (flightStr.trim() && !isLoading) {
      onSearch(flightStr.trim());
    }
  };

  const handleAdvancedSubmit = (e) => {
    e.preventDefault();
    if ((origin.trim() || destination.trim() || airline.trim()) && !isLoading) {
      onAdvancedSearch(origin.trim(), destination.trim(), airline.trim());
    }
  };

  return (
    <div className="glass-panel" style={{ maxWidth: '600px', margin: '40px auto', textAlign: 'center' }}>
      <h1 className="title-glow" style={{ fontSize: '2.5rem', marginBottom: '10px' }}>Flight ATC Tracker</h1>
      <p style={{ color: 'var(--text-secondary)', marginBottom: '20px' }}>
        Find a live commercial flight to locate its active ATC frequency.
      </p>

      <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', marginBottom: '30px' }}>
        <button 
          onClick={() => setActiveTab('callsign')} 
          style={{ 
            background: activeTab === 'callsign' ? 'var(--accent-color)' : 'rgba(255,255,255,0.1)',
            border: 'none', color: '#fff', padding: '8px 16px', borderRadius: '4px', cursor: 'pointer'
          }}
        >
          By Callsign
        </button>
        <button 
          onClick={() => setActiveTab('advanced')} 
          style={{ 
            background: activeTab === 'advanced' ? 'var(--accent-color)' : 'rgba(255,255,255,0.1)',
            border: 'none', color: '#fff', padding: '8px 16px', borderRadius: '4px', cursor: 'pointer'
          }}
        >
          Route / Airline
        </button>
      </div>
      
      {activeTab === 'callsign' ? (
        <form onSubmit={handleCallsignSubmit} style={{ display: 'flex', gap: '10px' }}>
          <input 
            type="text" 
            className="input-primary" 
            placeholder="e.g. DAL1951 or SWA2781" 
            value={flightStr}
            onChange={(e) => setFlightStr(e.target.value)}
            style={{ flexGrow: 1 }}
            required
          />
          <button type="submit" className="btn-primary" disabled={isLoading}>
            {isLoading ? 'Scanning...' : 'Track Flight'}
          </button>
        </form>
      ) : (
        <form onSubmit={handleAdvancedSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
          <div style={{ display: 'flex', gap: '10px' }}>
            <input 
              type="text" 
              className="input-primary" 
              placeholder="Origin (e.g. LAX)" 
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
              style={{ flexGrow: 1 }}
              maxLength={4}
            />
            <span style={{ display: 'flex', alignItems: 'center', color: '#aaa' }}>➔</span>
            <input 
              type="text" 
              className="input-primary" 
              placeholder="Dest (e.g. JFK)" 
              value={destination}
              onChange={(e) => setDestination(e.target.value)}
              style={{ flexGrow: 1 }}
              maxLength={4}
            />
          </div>
          
          <select 
            className="input-primary" 
            value={airline} 
            onChange={(e) => setAirline(e.target.value)}
            style={{ width: '100%', cursor: 'pointer' }}
          >
            <option value="" style={{ background: '#1e293b', color: '#fff' }}>-- Any Airline / Carrier --</option>
            <option value="AAL" style={{ background: '#1e293b', color: '#fff' }}>American Airlines (AAL)</option>
            <option value="DAL" style={{ background: '#1e293b', color: '#fff' }}>Delta Air Lines (DAL)</option>
            <option value="SWA" style={{ background: '#1e293b', color: '#fff' }}>Southwest Airlines (SWA)</option>
            <option value="UAL" style={{ background: '#1e293b', color: '#fff' }}>United Airlines (UAL)</option>
            <option value="JBU" style={{ background: '#1e293b', color: '#fff' }}>JetBlue Airways (JBU)</option>
            <option value="ASA" style={{ background: '#1e293b', color: '#fff' }}>Alaska Airlines (ASA)</option>
            <option value="SKS" style={{ background: '#1e293b', color: '#fff' }}>Spirit Airlines (NKS)</option>
            <option value="FFT" style={{ background: '#1e293b', color: '#fff' }}>Frontier Airlines (FFT)</option>
            <option value="AAY" style={{ background: '#1e293b', color: '#fff' }}>Allegiant Air (AAY)</option>
            <option value="UPS" style={{ background: '#1e293b', color: '#fff' }}>UPS Airlines (UPS)</option>
            <option value="FDX" style={{ background: '#1e293b', color: '#fff' }}>FedEx Express (FDX)</option>
          </select>

          <button 
            type="submit" 
            className="btn-primary" 
            disabled={isLoading || (!origin.trim() && !destination.trim() && !airline.trim())}
          >
            {isLoading ? 'Searching...' : 'Find Flights'}
          </button>
        </form>
      )}
    </div>
  );
}
