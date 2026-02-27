'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { io } from 'socket.io-client';

// ─── Constants ────────────────────────────────────────────────────────────────

const RISK_CONFIG = {
  CRITICAL: { color: '#ff1744', fill: 'rgba(255,23,68,0.18)',  pulse: '#ff1744', label: 'CRITICAL', order: 4 },
  HIGH:     { color: '#ff6d00', fill: 'rgba(255,109,0,0.15)',  pulse: '#ff6d00', label: 'HIGH',     order: 3 },
  MEDIUM:   { color: '#ffd600', fill: 'rgba(255,214,0,0.13)',  pulse: '#ffd600', label: 'MEDIUM',   order: 2 },
  LOW:      { color: '#00e676', fill: 'rgba(0,230,118,0.10)',  pulse: '#00e676', label: 'LOW',      order: 1 },
};

const SERVER_URL = process.env.NEXT_PUBLIC_SERVER_URL || 'http://localhost:3000';

// ─── Component ────────────────────────────────────────────────────────────────

export default function PoliceDashboard() {
  const mapRef        = useRef(null);
  const leafletRef    = useRef(null);
  const circlesRef    = useRef(new Map()); // hotspotId → L.circle
  const socketRef     = useRef(null);

  const [hotspots,    setHotspots]    = useState([]);
  const [selected,    setSelected]    = useState(null);
  const [connected,   setConnected]   = useState(false);
  const [lastUpdate,  setLastUpdate]  = useState(null);
  const [filter,      setFilter]      = useState('ALL');
  const [token,       setToken]       = useState('');
  const [tokenInput,  setTokenInput]  = useState('');
  const [authError,   setAuthError]   = useState('');

  // ── Init Leaflet map ───────────────────────────────────────────────────────
  useEffect(() => {
    if (leafletRef.current) return;

    import('leaflet').then(L => {
      // Fix default marker icons
      delete L.Icon.Default.prototype._getIconUrl;
      L.Icon.Default.mergeOptions({
        iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon-2x.png',
        iconUrl:       'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-icon.png',
        shadowUrl:     'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/marker-shadow.png',
      });

      const map = L.map(mapRef.current, {
        center:          [12.9716, 77.5946],
        zoom:            13,
        zoomControl:     false,
        attributionControl: false,
      });

      L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
        maxZoom: 19,
      }).addTo(map);

      L.control.zoom({ position: 'bottomright' }).addTo(map);

      leafletRef.current = { L, map };
    });

    return () => {
      if (leafletRef.current?.map) {
        leafletRef.current.map.remove();
        leafletRef.current = null;
      }
    };
  }, []);

  // ── Render hotspot circles on map ──────────────────────────────────────────
  const renderHotspots = useCallback((data) => {
    if (!leafletRef.current) return;
    const { L, map } = leafletRef.current;

    const incoming = new Set(data.map(h => h.id));

    // Remove stale circles
    for (const [id, circle] of circlesRef.current) {
      if (!incoming.has(id)) {
        map.removeLayer(circle.ring);
        map.removeLayer(circle.fill);
        circlesRef.current.delete(id);
      }
    }

    // Add / update circles
    data.forEach(h => {
      const cfg = RISK_CONFIG[h.riskLevel] || RISK_CONFIG.LOW;

      if (circlesRef.current.has(h.id)) {
        // Update existing
        const { fill, ring } = circlesRef.current.get(h.id);
        fill.setLatLng([h.centerLat, h.centerLng]);
        fill.setRadius(h.radiusMeters);
        ring.setLatLng([h.centerLat, h.centerLng]);
        ring.setRadius(h.radiusMeters);
      } else {
        // Create new
        const fill = L.circle([h.centerLat, h.centerLng], {
          radius:      h.radiusMeters,
          color:       'transparent',
          fillColor:   cfg.fill,
          fillOpacity: 1,
          interactive: false,
        }).addTo(map);

        const ring = L.circle([h.centerLat, h.centerLng], {
          radius:      h.radiusMeters,
          color:       cfg.color,
          weight:      2,
          fillOpacity: 0,
          dashArray:   h.riskLevel === 'LOW' ? '6,6' : undefined,
        }).addTo(map);

        ring.on('click', () => setSelected(h));

        // Invisible click target (larger hit area)
        const hit = L.circle([h.centerLat, h.centerLng], {
          radius:      h.radiusMeters,
          color:       'transparent',
          fillColor:   'transparent',
          fillOpacity: 0.01,
        }).addTo(map);
        hit.on('click', () => setSelected(h));

        // Center dot
        const dot = L.circleMarker([h.centerLat, h.centerLng], {
          radius:    5,
          color:     cfg.color,
          fillColor: cfg.color,
          fillOpacity: 1,
          weight:    0,
        }).addTo(map);
        dot.on('click', () => setSelected(h));

        circlesRef.current.set(h.id, { fill, ring, dot, hit });
      }
    });
  }, []);

  // ── Fetch initial hotspots ─────────────────────────────────────────────────
  const fetchHotspots = useCallback(async (jwt) => {
    try {
      const res = await fetch(`${SERVER_URL}/api/hotspots`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      if (!res.ok) throw new Error('Unauthorized');
      const data = await res.json();
      setHotspots(data.hotspots);
      setLastUpdate(new Date());
      renderHotspots(data.hotspots);
    } catch (e) {
      setAuthError('Failed to fetch hotspots. Check your token.');
    }
  }, [renderHotspots]);

  // ── Socket.io connection ───────────────────────────────────────────────────
  const connect = useCallback((jwt) => {
    if (socketRef.current) socketRef.current.disconnect();

    const socket = io(SERVER_URL, { transports: ['websocket'] });

    socket.on('connect', () => {
      setConnected(true);
      setAuthError('');
      socket.emit('message', {
        type:    'REGISTER',
        payload: { role: 'POLICE', token: jwt },
      });
    });

    socket.on('disconnect', () => setConnected(false));

    socket.on('message', (msg) => {
      if (msg.type === 'HOTSPOT_UPDATE') {
        const { hotspots: updated } = msg.payload;
        setHotspots(updated);
        setLastUpdate(new Date());
        renderHotspots(updated);
      }
    });

    socketRef.current = socket;
  }, [renderHotspots]);

  const handleLogin = () => {
    if (!tokenInput.trim()) { setAuthError('Enter a JWT token'); return; }
    setToken(tokenInput.trim());
    fetchHotspots(tokenInput.trim());
    connect(tokenInput.trim());
  };

  useEffect(() => {
    return () => socketRef.current?.disconnect();
  }, []);

  // ── Filter ─────────────────────────────────────────────────────────────────
  const filtered = filter === 'ALL'
    ? hotspots
    : hotspots.filter(h => h.riskLevel === filter);

  const counts = hotspots.reduce((acc, h) => {
    acc[h.riskLevel] = (acc[h.riskLevel] || 0) + 1;
    return acc;
  }, {});

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;700&family=Syne:wght@400;600;700;800&display=swap');
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { background: #080b0f; }

        .dash { display: flex; height: 100vh; width: 100vw; font-family: 'JetBrains Mono', monospace; background: #080b0f; color: #e0e6ef; overflow: hidden; }

        /* ── Sidebar ── */
        .sidebar { width: 320px; min-width: 320px; background: #0c1017; border-right: 1px solid #1a2332; display: flex; flex-direction: column; z-index: 10; }

        .sidebar-header { padding: 24px 20px 16px; border-bottom: 1px solid #1a2332; }
        .logo { font-family: 'Syne', sans-serif; font-size: 22px; font-weight: 800; letter-spacing: -0.5px; color: #fff; }
        .logo span { color: #3b82f6; }
        .subtitle { font-size: 10px; color: #4a5568; letter-spacing: 2px; text-transform: uppercase; margin-top: 2px; }

        /* Status bar */
        .status-bar { display: flex; align-items: center; gap: 8px; padding: 10px 20px; border-bottom: 1px solid #1a2332; font-size: 11px; }
        .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
        .dot.live { background: #00e676; box-shadow: 0 0 8px #00e676; animation: blink 2s infinite; }
        .dot.offline { background: #4a5568; }
        @keyframes blink { 0%,100%{opacity:1} 50%{opacity:0.3} }
        .status-text { color: #6b7a8d; }
        .status-text strong { color: #a0aec0; }

        /* Token form */
        .token-form { padding: 16px 20px; border-bottom: 1px solid #1a2332; }
        .token-label { font-size: 10px; color: #4a5568; letter-spacing: 1.5px; text-transform: uppercase; margin-bottom: 8px; display: block; }
        .token-input { width: 100%; background: #111827; border: 1px solid #1a2332; border-radius: 6px; padding: 8px 10px; font-family: 'JetBrains Mono', monospace; font-size: 11px; color: #e0e6ef; outline: none; transition: border-color 0.2s; }
        .token-input:focus { border-color: #3b82f6; }
        .token-btn { margin-top: 8px; width: 100%; background: #3b82f6; border: none; border-radius: 6px; padding: 8px; font-family: 'JetBrains Mono', monospace; font-size: 11px; font-weight: 700; color: #fff; cursor: pointer; letter-spacing: 1px; transition: background 0.2s; }
        .token-btn:hover { background: #2563eb; }
        .auth-error { font-size: 10px; color: #fc8181; margin-top: 6px; }

        /* Stats */
        .stats { display: grid; grid-template-columns: 1fr 1fr; gap: 1px; background: #1a2332; border-bottom: 1px solid #1a2332; }
        .stat { background: #0c1017; padding: 12px 14px; }
        .stat-val { font-size: 22px; font-weight: 700; line-height: 1; }
        .stat-label { font-size: 9px; color: #4a5568; letter-spacing: 1.5px; text-transform: uppercase; margin-top: 4px; }

        /* Filters */
        .filters { display: flex; gap: 4px; padding: 12px 20px; border-bottom: 1px solid #1a2332; flex-wrap: wrap; }
        .filter-btn { font-family: 'JetBrains Mono', monospace; font-size: 9px; font-weight: 700; letter-spacing: 1px; padding: 4px 10px; border-radius: 4px; border: 1px solid transparent; cursor: pointer; transition: all 0.15s; background: transparent; color: #4a5568; border-color: #1a2332; }
        .filter-btn:hover { color: #e0e6ef; border-color: #2d3748; }
        .filter-btn.active { color: #fff; }
        .filter-btn.active.ALL      { background: #1a2332; border-color: #3b82f6; color: #3b82f6; }
        .filter-btn.active.CRITICAL { background: rgba(255,23,68,0.15); border-color: #ff1744; color: #ff1744; }
        .filter-btn.active.HIGH     { background: rgba(255,109,0,0.15); border-color: #ff6d00; color: #ff6d00; }
        .filter-btn.active.MEDIUM   { background: rgba(255,214,0,0.12); border-color: #ffd600; color: #ffd600; }
        .filter-btn.active.LOW      { background: rgba(0,230,118,0.12); border-color: #00e676; color: #00e676; }

        /* Hotspot list */
        .hotspot-list { flex: 1; overflow-y: auto; padding: 8px 0; }
        .hotspot-list::-webkit-scrollbar { width: 4px; }
        .hotspot-list::-webkit-scrollbar-track { background: transparent; }
        .hotspot-list::-webkit-scrollbar-thumb { background: #1a2332; border-radius: 4px; }

        .hotspot-item { padding: 12px 20px; cursor: pointer; border-left: 3px solid transparent; transition: all 0.15s; }
        .hotspot-item:hover { background: #111827; }
        .hotspot-item.active { background: #111827; }
        .hotspot-item-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
        .risk-badge { font-size: 9px; font-weight: 700; letter-spacing: 1.5px; padding: 2px 7px; border-radius: 3px; }
        .incident-count { font-size: 10px; color: #4a5568; }
        .hotspot-coords { font-size: 10px; color: #4a5568; margin-top: 2px; }
        .hotspot-score { font-size: 11px; font-weight: 700; color: #e0e6ef; }
        .trend-indicator { font-size: 10px; margin-left: 6px; }

        .empty-state { padding: 40px 20px; text-align: center; color: #2d3748; font-size: 11px; line-height: 1.8; }

        /* ── Map ── */
        .map-container { flex: 1; position: relative; }
        #map { width: 100%; height: 100%; }

        /* ── Detail panel ── */
        .detail-panel { position: absolute; top: 16px; right: 16px; width: 280px; background: #0c1017cc; backdrop-filter: blur(12px); border: 1px solid #1a2332; border-radius: 10px; padding: 16px; z-index: 1000; }
        .detail-close { position: absolute; top: 12px; right: 12px; background: transparent; border: none; color: #4a5568; cursor: pointer; font-size: 16px; line-height: 1; }
        .detail-close:hover { color: #e0e6ef; }
        .detail-title { font-family: 'Syne', sans-serif; font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 12px; padding-right: 20px; }
        .detail-row { display: flex; justify-content: space-between; align-items: center; padding: 5px 0; border-bottom: 1px solid #1a2332; font-size: 10px; }
        .detail-row:last-child { border-bottom: none; }
        .detail-key { color: #4a5568; letter-spacing: 1px; text-transform: uppercase; }
        .detail-val { color: #e0e6ef; font-weight: 500; }

        /* ── Last update ticker ── */
        .update-ticker { position: absolute; bottom: 16px; left: 16px; background: #0c1017cc; backdrop-filter: blur(8px); border: 1px solid #1a2332; border-radius: 6px; padding: 6px 12px; font-size: 10px; color: #4a5568; z-index: 1000; }
        .update-ticker strong { color: #3b82f6; }

        /* Pulse animation for critical zones */
        @keyframes pulse-ring { 0% { transform: scale(1); opacity: 0.8; } 100% { transform: scale(1.4); opacity: 0; } }
      `}</style>

      <div className="dash">
        {/* ── Sidebar ── */}
        <div className="sidebar">
          <div className="sidebar-header">
            <div className="logo">Echo<span>Safe</span></div>
            <div className="subtitle">Police Operations Center</div>
          </div>

          <div className="status-bar">
            <div className={`dot ${connected ? 'live' : 'offline'}`} />
            <span className="status-text">
              {connected
                ? <><strong>LIVE</strong> — receiving updates</>
                : 'Not connected'}
            </span>
          </div>

          {/* Token auth */}
          <div className="token-form">
            <label className="token-label">Police JWT Token</label>
            <input
              className="token-input"
              type="password"
              placeholder="eyJhbGciOiJIUzI1NiIs..."
              value={tokenInput}
              onChange={e => setTokenInput(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleLogin()}
            />
            <button className="token-btn" onClick={handleLogin}>
              CONNECT →
            </button>
            {authError && <div className="auth-error">{authError}</div>}
          </div>

          {/* Stats */}
          <div className="stats">
            <div className="stat">
              <div className="stat-val" style={{ color: '#3b82f6' }}>{hotspots.length}</div>
              <div className="stat-label">Active Zones</div>
            </div>
            <div className="stat">
              <div className="stat-val" style={{ color: '#ff1744' }}>{counts.CRITICAL || 0}</div>
              <div className="stat-label">Critical</div>
            </div>
            <div className="stat">
              <div className="stat-val" style={{ color: '#ff6d00' }}>{counts.HIGH || 0}</div>
              <div className="stat-label">High Risk</div>
            </div>
            <div className="stat">
              <div className="stat-val" style={{ color: '#ffd600' }}>{counts.MEDIUM || 0}</div>
              <div className="stat-label">Medium</div>
            </div>
          </div>

          {/* Filters */}
          <div className="filters">
            {['ALL', 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map(f => (
              <button
                key={f}
                className={`filter-btn ${filter === f ? `active ${f}` : ''}`}
                onClick={() => setFilter(f)}
              >
                {f}
              </button>
            ))}
          </div>

          {/* Hotspot list */}
          <div className="hotspot-list">
            {filtered.length === 0 ? (
              <div className="empty-state">
                {token ? 'No active hotspots\nin selected filter.' : 'Connect with a\npolice JWT to\nview live data.'}
              </div>
            ) : (
              filtered
                .sort((a, b) => (RISK_CONFIG[b.riskLevel]?.order || 0) - (RISK_CONFIG[a.riskLevel]?.order || 0))
                .map(h => {
                  const cfg = RISK_CONFIG[h.riskLevel] || RISK_CONFIG.LOW;
                  return (
                    <div
                      key={h.id}
                      className={`hotspot-item ${selected?.id === h.id ? 'active' : ''}`}
                      style={{ borderLeftColor: selected?.id === h.id ? cfg.color : 'transparent' }}
                      onClick={() => {
                        setSelected(h);
                        leafletRef.current?.map.flyTo([h.centerLat, h.centerLng], 15, { duration: 1 });
                      }}
                    >
                      <div className="hotspot-item-header">
                        <span
                          className="risk-badge"
                          style={{ background: cfg.fill, color: cfg.color, border: `1px solid ${cfg.color}` }}
                        >
                          {cfg.label}
                        </span>
                        <span className="incident-count">{h.incidentCount} incidents</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
                        <span className="hotspot-score">Score {h.riskScore.toFixed(2)}</span>
                        <span className="trend-indicator" style={{ color: h.trend > 0 ? '#ff1744' : '#00e676' }}>
                          {h.trend > 0.1 ? '↑' : h.trend < -0.1 ? '↓' : '→'}
                        </span>
                      </div>
                      <div className="hotspot-coords">
                        {h.centerLat.toFixed(4)}, {h.centerLng.toFixed(4)} · r{Math.round(h.radiusMeters)}m
                      </div>
                    </div>
                  );
                })
            )}
          </div>
        </div>

        {/* ── Map ── */}
        <div className="map-container">
          <div id="map" ref={mapRef} />

          {/* Detail panel */}
          {selected && (
            <div className="detail-panel">
              <button className="detail-close" onClick={() => setSelected(null)}>×</button>
              <div className="detail-title">Hotspot Detail</div>
              {[
                ['Risk Level',    <span style={{ color: RISK_CONFIG[selected.riskLevel]?.color }}>{selected.riskLevel}</span>],
                ['Risk Score',    selected.riskScore.toFixed(3)],
                ['Confidence',    `${(selected.confidence * 100).toFixed(0)}%`],
                ['Incidents',     selected.incidentCount],
                ['Radius',        `${Math.round(selected.radiusMeters)}m`],
                ['Trend',         selected.trend > 0.1 ? '↑ Worsening' : selected.trend < -0.1 ? '↓ Improving' : '→ Stable'],
                ['Predictive ×',  selected.predictiveFactor?.toFixed(2)],
                ['Expires',       new Date(selected.expiresAt).toLocaleTimeString()],
                ['Updated',       new Date(selected.lastCalculated).toLocaleTimeString()],
              ].map(([k, v]) => (
                <div className="detail-row" key={k}>
                  <span className="detail-key">{k}</span>
                  <span className="detail-val">{v}</span>
                </div>
              ))}
            </div>
          )}

          {/* Last update ticker */}
          {lastUpdate && (
            <div className="update-ticker">
              Last update <strong>{lastUpdate.toLocaleTimeString()}</strong>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
