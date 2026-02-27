'use strict';

/**
 * hotspotRoutes.js
 *
 * Mount in your Express app:
 *   const hotspotRoutes = require('./routes/hotspotRoutes');
 *   app.use('/api/hotspots', authenticateJWT, hotspotRoutes(prisma));
 *
 * Endpoints:
 *   GET  /api/hotspots                    → active hotspots (optionally filtered by bbox)
 *   GET  /api/hotspots/:id                → single hotspot + its incidents
 *   POST /api/hotspots/report             → manual unsafe area report
 *   GET  /api/hotspots/nearby?lat&lng&r   → hotspots within radius
 */

const { Router } = require('express');
const { ingestManualReport } = require('../services/incidentIngestion');

module.exports = function hotspotRoutes(prisma) {
  const router = Router();

  // ── GET /api/hotspots ──────────────────────────────────────────────────────
  // Query params:
  //   ?window=1h|6h|24h|7d   (default: 24h)
  //   ?level=LOW|MEDIUM|HIGH|CRITICAL
  //   ?bbox=minLng,minLat,maxLng,maxLat
  router.get('/', async (req, res) => {
    try {
      const { window: tw = '24h', level, bbox } = req.query;

      const windowMs = _parseWindow(tw);
      const since    = new Date(Date.now() - windowMs);

      const where = {
        active:    true,
        expiresAt: { gt: new Date() },
        lastCalculated: { gte: since },
      };

      if (level) where.riskLevel = level;

      // Bounding box filter (fast – no spatial index needed for simple float range)
      if (bbox) {
        const [minLng, minLat, maxLng, maxLat] = bbox.split(',').map(Number);
        if ([minLng, minLat, maxLng, maxLat].some(isNaN)) {
          return res.status(400).json({ error: 'Invalid bbox format. Use: minLng,minLat,maxLng,maxLat' });
        }
        where.centerLat = { gte: minLat, lte: maxLat };
        where.centerLng = { gte: minLng, lte: maxLng };
      }

      const hotspots = await prisma.hotspot.findMany({
        where,
        orderBy: { riskScore: 'desc' },
        select: {
          id:              true,
          riskLevel:       true,
          centerLat:       true,
          centerLng:       true,
          radiusMeters:    true,
          riskScore:       true,
          confidence:      true,
          incidentCount:   true,
          trend:           true,
          predictiveFactor: true,
          lastCalculated:  true,
          expiresAt:       true,
        },
      });

      return res.json({ hotspots, count: hotspots.length, generatedAt: new Date() });
    } catch (err) {
      console.error('[GET /hotspots]', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── GET /api/hotspots/nearby ───────────────────────────────────────────────
  // Query params: lat, lng, radius (metres, default 500)
  router.get('/nearby', async (req, res) => {
    try {
      const lat    = parseFloat(req.query.lat);
      const lng    = parseFloat(req.query.lng);
      const radius = parseFloat(req.query.radius ?? '500');

      if (isNaN(lat) || isNaN(lng)) {
        return res.status(400).json({ error: 'lat and lng are required' });
      }

      const hotspots = await prisma.$queryRaw`
        SELECT
          id, "riskLevel", "centerLat", "centerLng", "radiusMeters",
          "riskScore", confidence, "incidentCount", trend,
          "predictiveFactor", "lastCalculated", "expiresAt"
        FROM "Hotspot"
        WHERE
          active = true
          AND "expiresAt" > NOW()
          AND ST_DWithin(
            ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
            ST_SetSRID(ST_MakePoint("centerLng", "centerLat"), 4326)::geography,
            ${radius}
          )
        ORDER BY "riskScore" DESC
      `;

      return res.json({ hotspots, count: hotspots.length, generatedAt: new Date() });
    } catch (err) {
      console.error('[GET /hotspots/nearby]', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── GET /api/hotspots/:id ──────────────────────────────────────────────────
  router.get('/:id', async (req, res) => {
    try {
      const hotspot = await prisma.hotspot.findUnique({
        where: { id: req.params.id },
        include: {
          incidents: {
            where: { status: { not: 'EXPIRED' } },
            orderBy: { createdAt: 'desc' },
            take: 50,
            select: {
              id:         true,
              type:       true,
              status:     true,
              lat:        true,
              lng:        true,
              severity:   true,
              confidence: true,
              baseScore:  true,
              createdAt:  true,
            },
          },
        },
      });

      if (!hotspot) return res.status(404).json({ error: 'Hotspot not found' });

      return res.json(hotspot);
    } catch (err) {
      console.error('[GET /hotspots/:id]', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── POST /api/hotspots/report ──────────────────────────────────────────────
  // Body: { lat, lng }
  // Auth: req.user populated by your JWT middleware
  router.post('/report', async (req, res) => {
    try {
      const { lat, lng } = req.body;

      if (typeof lat !== 'number' || typeof lng !== 'number') {
        return res.status(400).json({ error: 'lat and lng (numbers) are required' });
      }

      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return res.status(400).json({ error: 'Invalid coordinates' });
      }

      const incident = await ingestManualReport(prisma, {
        userId: req.user?.id,
        lat,
        lng,
        wsRole: req.user?.role ?? 'PASSENGER',
      });

      if (!incident) {
        return res.status(429).json({ error: 'Rate limit exceeded. Try again later.' });
      }

      return res.status(201).json({
        message:    'Report received',
        incidentId: incident.id,
      });
    } catch (err) {
      console.error('[POST /hotspots/report]', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function _parseWindow(tw) {
  const map = { '1h': 3600000, '6h': 21600000, '24h': 86400000, '7d': 604800000 };
  return map[tw] ?? map['24h'];
}
