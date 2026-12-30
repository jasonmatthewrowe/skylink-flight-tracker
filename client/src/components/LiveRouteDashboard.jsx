import FlightMap from './FlightMap';

export default function LiveRouteDashboard({ data, sectorHistory, countdown, fetchedAt, onClear, onRefresh }) {
    if (!data) return null;

    const { flight, atc } = data;

    return (
      <div style={{ maxWidth: '860px', margin: '20px auto' }}>

        {/* Header */}
        <div className="glass-panel" style={{ marginBottom: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="live-indicator"></span>
              Flight {flight.callsign || flight.flight}
            </h2>
            <div style={{ display: 'flex', gap: '15px', alignItems: 'center' }}>
              <span style={{ fontSize: '0.8rem', color: '#6b7280' }}>
                Auto-refresh in <span style={{ color: '#10b981', fontWeight: 'bold' }}>{countdown}s</span>
              </span>
              {onRefresh && (
                <button onClick={onRefresh} style={{ background: 'transparent', border: 'none', color: '#10b981', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.9rem' }}>
                  🔄 Refresh Now
                </button>
              )}
              <button onClick={onClear} style={{ background: 'transparent', border: 'none', color: '#fff', cursor: 'pointer', opacity: 0.7 }}>
                ✕ Close Track
              </button>
            </div>
          </div>
        </div>

        {/* Radar Map — sector polygons, altitude band selector, predicted handoffs */}
        <FlightMap
          flight={flight}
          artccName={atc.artcc?.name}
          activeSubSector={atc.activeSubSector}
          nextSectors={atc.nextSectors}
          band={atc.band}
        />

        {/* Predicted next sector, from the observed handoff graph */}
        <NextSectorPanel nextSectors={atc.nextSectors} band={atc.band} />

        {/* Flight Stats */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px', marginBottom: '16px' }}>
          <div className="glass-panel">
            <p style={{ margin: '0 0 5px 0', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Status / Aircraft</p>
            <p style={{ margin: 0, fontWeight: 600 }}>{flight.aircraft || 'Unknown'} — {flight.altitude?.toLocaleString()} ft</p>
            <p style={{ margin: '5px 0 0 0', fontSize: '0.9rem' }}>{flight.speed} kts · Heading {flight.heading}°</p>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: '5px' }}>
              <p style={{ margin: 0, fontSize: '0.8rem', color: '#9ca3af' }}>GPS: {flight.latitude?.toFixed(4)}, {flight.longitude?.toFixed(4)}</p>
              <p style={{ margin: 0, fontSize: '0.75rem', color: '#6b7280' }}>Synced: {fetchedAt}</p>
            </div>
          </div>
          <div className="glass-panel">
            <p style={{ margin: '0 0 5px 0', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Route</p>
            <p style={{ margin: 0, fontWeight: 600, fontSize: '1.1rem' }}>{flight.origin || 'N/A'} → {flight.destination || 'N/A'}</p>
            {(atc.originSearch || atc.destinationSearch) && atc.phase !== 'Enroute Center' && (
              <div style={{ marginTop: '10px', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                {atc.originSearch && <a href={atc.originSearch} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-color)', textDecoration: 'none', fontSize: '0.85rem' }}>📡 Departure ({flight.origin})</a>}
                {atc.destinationSearch && <a href={atc.destinationSearch} target="_blank" rel="noreferrer" style={{ color: 'var(--accent-color)', textDecoration: 'none', fontSize: '0.85rem' }}>📡 Arrival ({flight.destination})</a>}
              </div>
            )}
          </div>
        </div>

        {/* ATC Panel */}
        <div className="glass-panel" style={{ marginBottom: '16px' }}>
          <h3 style={{ marginTop: 0, color: 'var(--accent-color)' }}>Current ATC Communication</h3>

          <div style={{ background: 'rgba(59, 130, 246, 0.08)', borderLeft: '4px solid var(--accent-color)', padding: '15px 20px', borderRadius: '4px' }}>

            {/* Phase + SWIM Rx */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h4 style={{ margin: 0, fontSize: '1.1rem' }}>Phase: {atc.phase}</h4>
              {atc.sectorTimestamp && (
                <span style={{ fontSize: '0.8rem', color: '#fbbf24', fontWeight: 'bold' }}>
                  SWIM Last Rx: {new Date(atc.sectorTimestamp).toLocaleTimeString()}
                </span>
              )}
            </div>

            {/* Active Sector + Listen Live + Frequency */}
            {atc.artcc ? (
              <div style={{ marginBottom: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                  <p style={{ margin: 0 }}>
                    <strong>Active Sector:</strong>{' '}
                    {atc.activeSubSector
                      ? <span style={{ color: '#fbbf24', fontWeight: 'bold' }}>{atc.activeSubSector} ({atc.artcc.id})</span>
                      : <>{atc.artcc.name} ({atc.artcc.id})</>
                    }
                  </p>
                  {atc.matchedLiveAtcUrl && (
                    <a
                      href={atc.matchedLiveAtcUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: '6px',
                        background: '#10b981', color: '#fff', fontWeight: 'bold',
                        padding: '4px 12px', borderRadius: '20px', fontSize: '0.82rem',
                        textDecoration: 'none', whiteSpace: 'nowrap',
                        boxShadow: '0 0 10px rgba(16,185,129,0.4)'
                      }}
                    >
                      🎧 Listen Live
                    </a>
                  )}
                </div>

                {/* Specific frequency if known */}
                {atc.sectorFrequency && (
                  <div style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '8px', background: 'rgba(251,191,36,0.1)', border: '1px solid rgba(251,191,36,0.3)', borderRadius: '6px', padding: '4px 10px' }}>
                    <span style={{ fontSize: '0.8rem', color: '#9ca3af' }}>Freq:</span>
                    <span style={{ color: '#fbbf24', fontWeight: 'bold', fontFamily: 'monospace', fontSize: '1rem' }}>{atc.sectorFrequency.freq} MHz</span>
                    <span style={{ fontSize: '0.75rem', color: '#6b7280' }}>({atc.sectorFrequency.name})</span>
                  </div>
                )}
              </div>
            ) : (
              <p style={{ margin: '0 0 12px 0' }}><strong>Active Sector:</strong> Oceanic / Uncharted</p>
            )}

            {/* Terminal frequencies, leading with the end of the route the
                aircraft is actually at. Showing both without saying which is
                which is how a flight on short final at Omaha came to be
                captioned with its departure airport's frequencies. */}
            {atc.traconInfo && (atc.traconInfo.origin || atc.traconInfo.destination) && (() => {
              const relevant = atc.traconInfo.relevant;
              const sides = [
                atc.traconInfo.origin && {
                  key: 'origin',
                  caption: `Departure (${flight.origin})`,
                  data: atc.traconInfo.origin,
                  order: ['Tower', 'Departure', 'Approach'],
                },
                atc.traconInfo.destination && {
                  key: 'destination',
                  caption: `Arrival (${flight.destination})`,
                  data: atc.traconInfo.destination,
                  order: ['Approach', 'Tower', 'Departure'],
                },
              ].filter(Boolean);

              // NASR has no tower frequency for most airports, so a row with
              // nothing in it is normal and must not render as "null MHz".
              const field = { Tower: 'tower', Departure: 'departure', Approach: 'approach' };
              for (const side of sides) {
                side.rows = side.order
                  .map((label) => ({
                    label,
                    freq: side.data[field[label]],
                    // NASR is the FAA's published data; the curated table is a
                    // hand-entered fallback that differs from NASR on dozens of
                    // fields. Tower only ever comes from the latter, so the two
                    // must not be shown as equally trustworthy.
                    curated: side.data.source?.[field[label]] === 'curated',
                  }))
                  .filter((r) => r.freq != null && r.freq !== '');
              }
              const shown = sides.filter((side) => side.rows.length > 0);
              if (!shown.length) return null;

              // The nearer airport first, so the useful one is read first.
              shown.sort((a, b) => (b.key === relevant) - (a.key === relevant));

              return (
                <div style={{ background: 'rgba(16,185,129,0.07)', border: '1px solid rgba(16,185,129,0.25)', borderRadius: '6px', padding: '12px', marginTop: '10px' }}>
                  <p style={{ margin: '0 0 10px 0', fontSize: '0.85rem', color: '#10b981', fontWeight: 'bold' }}>
                    📡 {atc.phase} — Radio Frequencies
                  </p>
                  <div style={{ display: 'grid', gridTemplateColumns: shown.length > 1 ? '1fr 1fr' : '1fr', gap: '12px' }}>
                    {shown.map((side) => {
                      const isHere = side.key === relevant;
                      return (
                        <div key={side.key} style={{
                          opacity: relevant && !isHere ? 0.55 : 1,
                          border: isHere ? '1px solid rgba(16,185,129,0.45)' : '1px solid transparent',
                          borderRadius: '4px',
                          padding: isHere ? '6px 8px' : '6px 0',
                        }}>
                          <p style={{ margin: '0 0 6px 0', fontSize: '0.75rem', color: isHere ? '#10b981' : '#6b7280', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                            {side.caption}
                            {isHere && (
                              <span style={{ marginLeft: '6px', textTransform: 'none', letterSpacing: 0 }}>
                                — nearest{side.data.distanceNm != null ? `, ${side.data.distanceNm} nm` : ''}
                              </span>
                            )}
                          </p>
                          {side.rows.map(({ label, freq, curated }) => (
                            <div key={label} style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                              <span style={{ fontSize: '0.8rem', color: '#9ca3af' }}>{label}</span>
                              <span
                                title={curated
                                  ? 'From the built-in table, not FAA NASR data \u2014 verify before use'
                                  : 'FAA NASR, current 28-day cycle'}
                                style={{ fontFamily: 'monospace', fontSize: '0.85rem', color: curated ? '#9ca3af' : '#fbbf24', fontWeight: 'bold' }}>
                                {freq} MHz{curated ? '\u202f*' : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                  {shown.some((side) => side.rows.some((r) => r.curated)) && (
                    <p style={{ margin: '8px 0 0 0', fontSize: '0.7rem', color: '#6b7280' }}>
                      * from the built-in table, not FAA NASR data — verify before use
                    </p>
                  )}
                </div>
              );
            })()}

            {/* Scraped feeds */}
            {atc.feeds && atc.feeds.length > 0 && (
              <div style={{ marginTop: '16px' }}>
                <h5 style={{ margin: '0 0 8px 0', fontSize: '0.9rem', color: '#fff' }}>Available Specific Sector Feeds:</h5>
                <ul style={{ listStyle: 'none', padding: 0, margin: 0, maxHeight: '200px', overflowY: 'auto', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '4px' }}>
                  {atc.feeds.map((feed, index) => (
                    <li key={index} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)', background: 'rgba(0,0,0,0.2)', padding: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.85rem', color: '#ccc', marginRight: '10px' }}>{feed.title}</span>
                      <a href={feed.listenUrl} target="_blank" rel="noreferrer" className="btn-primary" style={{ padding: '4px 12px', fontSize: '0.8rem', textDecoration: 'none', backgroundColor: '#3b82f6', flexShrink: 0 }}>▶ Listen</a>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>

        {/* Sector Handoff History */}
        {sectorHistory && sectorHistory.length > 0 && (
          <div className="glass-panel">
            <h3 style={{ marginTop: 0, color: 'var(--accent-color)', marginBottom: '12px' }}>Sector Handoff Log</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0' }}>
              {sectorHistory.map((entry, i) => (
                <div key={i} style={{
                  display: 'flex', alignItems: 'center', gap: '12px',
                  padding: '10px 0',
                  borderBottom: i < sectorHistory.length - 1 ? '1px solid rgba(255,255,255,0.06)' : 'none',
                  opacity: i === 0 ? 1 : 0.65
                }}>
                  <div style={{ width: '10px', height: '10px', borderRadius: '50%', background: i === 0 ? '#10b981' : '#4b5563', flexShrink: 0 }}></div>
                  <span style={{ fontWeight: i === 0 ? 'bold' : 'normal', color: i === 0 ? '#fbbf24' : '#9ca3af', fontFamily: 'monospace' }}>
                    {entry.sector}
                  </span>
                  {entry.frequency && (
                    <span style={{
                      fontSize: '0.75rem',
                      fontFamily: 'monospace',
                      color: i === 0 ? '#fbbf24' : '#9ca3af',
                      background: 'rgba(251,191,36,0.1)',
                      border: '1px solid rgba(251,191,36,0.25)',
                      borderRadius: '4px',
                      padding: '2px 6px'
                    }}>
                      {entry.frequency.freq} MHz
                      {entry.frequency.name ? ` · ${entry.frequency.name}` : ''}
                    </span>
                  )}
                  <span style={{ fontSize: '0.75rem', color: '#6b7280', marginLeft: 'auto' }}>
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
}

/**
 * Where this flight is most likely handed off next.
 *
 * Probabilities come from sector-to-sector handoffs actually observed in the
 * SWIM feed, not from geometry - so they already account for the real traffic
 * flows through a sector rather than merely which sectors touch it.
 *
 * `basis` says whether the ranking came from this aircraft's own altitude band
 * or had to fall back to all altitudes; that distinction matters because a
 * SUPER overflight and a HIGH descent leave the same sector in different
 * directions.
 */
function NextSectorPanel({ nextSectors, band }) {
  if (!nextSectors) return null;

  if (!nextSectors.available) {
    const why = {
      'graph-not-built': 'Handoff graph not built yet — run: node buildHandoffGraph.js',
      'sector-not-observed': `No handoffs observed yet out of ${nextSectors.from || 'this sector'}.`,
      'unparseable-sector': 'Current sector could not be matched to the handoff graph.',
    }[nextSectors.reason] || 'Next-sector prediction unavailable.';
    return (
      <div className="glass-panel" style={{ marginBottom: '16px', borderLeft: '3px solid #475569' }}>
        <p style={{ margin: 0, fontSize: '0.85rem', color: '#94a3b8' }}>🔮 Next Sector — {why}</p>
      </div>
    );
  }

  const { predictions, basis, totalHandoffs, fromLabel } = nextSectors;
  if (!predictions.length) return null;

  const bandNote = basis === 'all-altitudes'
    ? `all altitudes (too few ${band} samples)`
    : `${basis} band`;

  return (
    <div className="glass-panel" style={{ marginBottom: '16px', borderLeft: '3px solid #22c55e' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
        <p style={{ margin: 0, fontSize: '0.9rem', color: '#22c55e', fontWeight: 'bold' }}>
          🔮 Likely Next Sector
        </p>
        <span style={{ fontSize: '0.75rem', color: '#6b7280' }}>
          from {fromLabel} · {bandNote} · {totalHandoffs.toLocaleString()} observed handoffs
        </span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {predictions.map((p, i) => (
          <div key={p.sector} style={{
            display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
            background: i === 0 ? 'rgba(34,197,94,0.10)' : 'rgba(255,255,255,0.03)',
            border: `1px solid ${i === 0 ? 'rgba(34,197,94,0.35)' : 'rgba(255,255,255,0.08)'}`,
            borderRadius: '6px', padding: '8px 10px',
          }}>
            <span style={{
              fontFamily: 'monospace', fontWeight: 'bold', fontSize: '0.95rem',
              color: i === 0 ? '#22c55e' : '#cbd5e1', minWidth: '120px',
            }}>{p.label}</span>

            {/* Probability bar — relative likelihood at a glance */}
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: '130px' }}>
              <span style={{ width: '70px', height: '6px', background: 'rgba(255,255,255,0.08)', borderRadius: '3px', overflow: 'hidden' }}>
                <span style={{
                  display: 'block', height: '100%', borderRadius: '3px',
                  width: `${Math.round(p.probability * 100)}%`,
                  background: i === 0 ? '#22c55e' : '#64748b',
                }} />
              </span>
              <span style={{ fontFamily: 'monospace', fontSize: '0.8rem', color: '#94a3b8' }}>
                {(p.probability * 100).toFixed(0)}%
              </span>
            </span>

            {p.handoffToNewCenter && (
              <span style={{
                fontSize: '0.68rem', color: '#fbbf24', border: '1px solid rgba(251,191,36,0.4)',
                borderRadius: '4px', padding: '1px 6px', letterSpacing: '0.03em',
              }}>NEW CENTER</span>
            )}

            {/* Frequencies to pre-tune, nearest to that sector's own centroid.
                A terminal sector (TRACON, approach) gets its own approach and
                departure frequencies from NASR TWR data. Where even that finds
                nothing, the last resort is the overlying ARTCC: those cover the
                same airspace but are not the terminal controller's frequency, so
                they are drawn dimmer and dashed and say so on hover.
                The owning facility is appended whenever it differs from the
                sector's own code - SWIM says "ATL" where FAA data says "A80". */}
            {p.frequencies?.length > 0 && (
              <span style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' }}>
                {p.frequencies.map(f => {
                  const overlying = String(f.basis || '').startsWith('overlying-center');
                  const terminal = String(f.basis || '').startsWith('terminal-');
                  const where = f.site ? `${f.site}${f.center ? ` (${f.center})` : ''}` : f.center || '';
                  // Show the owning facility when it is not the sector's own.
                  const otherFacility = f.center && f.center !== p.facility ? f.center : null;
                  return (
                    <a key={f.freq}
                      href={`https://www.liveatc.net/search/f.php?freq=${encodeURIComponent(f.freq)}`}
                      target="_blank" rel="noopener noreferrer"
                      title={overlying
                        ? `${where} — overlying centre, not this sector's own frequency. Search LiveATC for ${f.freq} MHz`
                        : terminal
                          ? `${where} — approach/departure control. Search LiveATC for ${f.freq} MHz`
                          : `${where} — search LiveATC for ${f.freq} MHz`}
                      style={{
                        fontFamily: 'monospace', fontSize: '0.8rem',
                        color: overlying ? '#7dd3fc99' : '#38bdf8',
                        textDecoration: 'none',
                        border: `1px ${overlying ? 'dashed' : 'solid'} rgba(56,189,248,${overlying ? 0.2 : 0.3})`,
                        borderRadius: '4px', padding: '2px 7px',
                      }}>{f.freq}{otherFacility ? <span style={{ fontSize: '0.62rem', marginLeft: '4px', opacity: 0.75 }}>{otherFacility}</span> : null}</a>
                  );
                })}
              </span>
            )}
          </div>
        ))}
      </div>

      <p style={{ margin: '10px 0 0 0', fontSize: '0.7rem', color: '#6b7280' }}>
        Frequencies are the nearest same-stratum FAA transmitters to each predicted sector and may not be
        the working frequency. Terminal sectors show approach/departure frequencies whose transmitter
        sits inside that sector. A code beside a frequency is the facility that owns it, where that is
        not the sector's own. Dashed entries are the overlying ARTCC's, a last resort where FAA data
        gives the sector nothing — same airspace, different controller. Links search LiveATC; coverage
        there is volunteer-run and incomplete.
      </p>
    </div>
  );
}
