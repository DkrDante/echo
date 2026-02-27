'use strict';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * INTEGRATION GUIDE — EchoSafe Hotspot System
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * This file is DOCUMENTATION ONLY — it shows the exact changes to apply
 * to your existing server.js and WebSocket handler.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 1. DATABASE SETUP (run once)
 * ───────────────────────────────────────────────────────────────────────────
 *
 * 1a. Copy schema_additions.prisma content into your schema.prisma
 *     Add the Ride → Incident relation on your existing Ride model:
 *
 *       model Ride {
 *         // ... existing fields ...
 *         incidents  Incident[]    // ADD THIS LINE
 *       }
 *
 * 1b. Run the PostGIS SQL migration:
 *       psql $DATABASE_URL -f prisma/000_postgis_hotspots_setup.sql
 *
 * 1c. Run prisma migration:
 *       npx prisma migrate dev --name add_hotspot_system
 *
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 2. server.js / app.js changes
 * ───────────────────────────────────────────────────────────────────────────
 *
 *   // At top of file, add:
 *   const { startHotspotJob, stopHotspotJob } = require('./src/jobs/hotspotJob');
 *   const hotspotRoutes = require('./src/routes/hotspotRoutes');
 *
 *   // After your existing routes, add:
 *   app.use('/api/hotspots', authenticateJWT, hotspotRoutes(prisma));
 *
 *   // After io is initialised, start the job:
 *   startHotspotJob(prisma, io);
 *
 *   // In your graceful shutdown handler, add:
 *   stopHotspotJob();
 *
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 3. WebSocket handler changes
 * ───────────────────────────────────────────────────────────────────────────
 *
 * You need to:
 *  A. Track last known location per socket (for incident lat/lng)
 *  B. Join POLICE sockets to room 'police' on REGISTER
 *  C. Call ingest* functions at SOS_RAISED, HARASSMENT_DETECTED, disconnect
 *
 * Example diff for your existing ws handler:
 */

// ─── SAMPLE INTEGRATION CODE (copy into your WS handler) ─────────────────────

const {
  ingestSosEvent,
  ingestHarassmentEvent,
  ingestDisconnectEvent,
} = require('./services/incidentIngestion');

/**
 * Augment your existing REGISTER handler:
 *
 * case 'REGISTER': {
 *   // ... your existing registration logic ...
 *
 *   // ADD: join police room for hotspot broadcasts
 *   if (payload.role === 'POLICE') {
 *     socket.join('police');
 *   }
 *
 *   // ADD: seed last location from null (updated on LOCATION_UPDATE)
 *   socket.data.lastLocation = null;
 *   break;
 * }
 */

/**
 * Augment your existing LOCATION_UPDATE handler:
 *
 * case 'LOCATION_UPDATE': {
 *   // ... your existing logic (broadcast to police etc) ...
 *
 *   // ADD: cache location on socket for incident creation
 *   socket.data.lastLocation = { lat: payload.lat, lng: payload.lng };
 *   break;
 * }
 */

/**
 * Augment your existing SOS_RAISED handler:
 *
 * case 'SOS_RAISED': {
 *   // ... your existing SOS logic ...
 *
 *   // ADD: create hotspot incident if we have a location
 *   if (socket.data.lastLocation) {
 *     ingestSosEvent(prisma, {
 *       rideId: socket.data.rideId,
 *       lat:    socket.data.lastLocation.lat,
 *       lng:    socket.data.lastLocation.lng,
 *       role:   socket.data.role,
 *     }).catch(err => console.error('[Hotspot] ingestSosEvent failed:', err));
 *   }
 *   break;
 * }
 */

/**
 * Augment your existing HARASSMENT_DETECTED handler:
 *
 * case 'HARASSMENT_DETECTED': {
 *   // ... your existing logic ...
 *
 *   // ADD:
 *   if (socket.data.lastLocation) {
 *     ingestHarassmentEvent(prisma, {
 *       rideId:     socket.data.rideId,
 *       lat:        socket.data.lastLocation.lat,
 *       lng:        socket.data.lastLocation.lng,
 *       confidence: payload.confidence,
 *     }).catch(err => console.error('[Hotspot] ingestHarassmentEvent failed:', err));
 *   }
 *   break;
 * }
 */

/**
 * Augment your existing disconnect / SOS_DISCONNECT handler:
 *
 * // Where you currently send SOS_TRIGGERED with reason 'passenger_disconnect'
 * // or 'cab_disconnect', ADD:
 *
 *   if (socket.data.lastLocation && socket.data.rideId) {
 *     ingestDisconnectEvent(prisma, {
 *       rideId: socket.data.rideId,
 *       lat:    socket.data.lastLocation.lat,
 *       lng:    socket.data.lastLocation.lng,
 *       role:   socket.data.role,
 *     }).catch(err => console.error('[Hotspot] ingestDisconnectEvent failed:', err));
 *   }
 */

/**
 * ───────────────────────────────────────────────────────────────────────────
 * 4. New Socket.io message type: HOTSPOT_UPDATE (Server → POLICE)
 * ───────────────────────────────────────────────────────────────────────────
 *
 * Sent automatically by hotspotJob.js to the 'police' room every 30s
 * (only when hotspots change).
 *
 * {
 *   "type": "HOTSPOT_UPDATE",
 *   "payload": {
 *     "updatedAt": "2025-01-01T12:00:00.000Z",
 *     "hotspots": [
 *       {
 *         "id": "uuid",
 *         "riskLevel": "HIGH",
 *         "centerLat": 12.9716,
 *         "centerLng": 77.5946,
 *         "radiusMeters": 215.4,
 *         "riskScore": 6.32,
 *         "confidence": 0.87,
 *         "incidentCount": 3,
 *         "trend": 0.42,           // +ve = worsening, -ve = improving
 *         "predictiveFactor": 1.35, // time-of-day multiplier
 *         "lastCalculated": "...",
 *         "expiresAt": "..."
 *       }
 *     ]
 *   }
 * }
 *
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 5. REST API endpoints (require JWT auth)
 * ───────────────────────────────────────────────────────────────────────────
 *
 *   GET  /api/hotspots
 *        ?window=1h|6h|24h|7d
 *        ?level=LOW|MEDIUM|HIGH|CRITICAL
 *        ?bbox=minLng,minLat,maxLng,maxLat
 *
 *   GET  /api/hotspots/nearby?lat=12.97&lng=77.59&radius=500
 *
 *   GET  /api/hotspots/:id          (includes incident list)
 *
 *   POST /api/hotspots/report
 *        Body: { "lat": 12.97, "lng": 77.59 }
 *
 *
 * ───────────────────────────────────────────────────────────────────────────
 * 6. Environment variables (add to .env)
 * ───────────────────────────────────────────────────────────────────────────
 *
 *   DATABASE_URL=postgresql://...   (already exists, PostGIS must be enabled)
 *
 *   # Optional tuning (defaults shown):
 *   HOTSPOT_EPS_METERS=200          cluster radius
 *   HOTSPOT_MIN_PTS=2               min incidents to form cluster
 *   HOTSPOT_WINDOW_HOURS=24         incident lookback window
 *   HOTSPOT_TTL_HOURS=6             how long a hotspot lives after last incident
 *   HOTSPOT_JOB_INTERVAL_MS=30000   recalculation frequency
 */

module.exports = {}; // nothing to export – this file is docs + copy-paste code
