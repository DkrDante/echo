'use strict';

/**
 * clustering.js
 *
 * Implements DBSCAN-inspired geospatial clustering using PostGIS.
 * Each cluster → one Hotspot record.
 *
 * Algorithm:
 *  1. Pull all non-expired active incidents within the time window
 *  2. Use ST_ClusterDBSCAN (PostGIS native) to group them
 *  3. For each cluster: compute aggregate score, center, radius
 *  4. Upsert Hotspot records
 *  5. Deactivate hotspots whose underlying incidents have all expired
 */

const {
  incidentScore,
  aggregateScore,
  scoreToRiskLevel,
  hotspotConfidence,
  predictiveMultiplier,
  computeTrend,
} = require('./riskScoring');

// ─── Tuneable Parameters ─────────────────────────────────────────────────────

const CLUSTER_CONFIG = {
  /** Radius in metres used by ST_ClusterDBSCAN */
  epsMeters: 150,

  /** Minimum incidents to form a cluster (DBSCAN minPts) */
  minPts: 2,

  /**
   * How far back to look when pulling incidents.
   * Incidents decay in score but stay in window for clustering signal.
   */
  windowHours: 24,

  /**
   * Hotspot expiry: how long after last incident before zone auto-expires.
   * Prevents permanent labels.
   */
  hotspotTtlHours: 6,

  /**
   * Micro-hotspots: for high-risk single incidents that DBSCAN labels as noise.
   * Helps avoid sparse maps when incidents are spread out.
   */
  microHotspots: {
    enabled: true,
    maxPerCycle: 30,
    radiusMeters: 120,
    /**
     * Only create micro-hotspots for incidents scoring at/above this threshold.
     * (post-aggregation score, before predictive multiplier)
     */
    minIncidentScore: 1.25,
    /** Distance used to match/update an existing micro-hotspot */
    matchWithinMeters: 120,
  },
};

// ─── Main Export ─────────────────────────────────────────────────────────────

/**
 * Run a full cluster recalculation cycle.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @returns {Promise<{created: number, updated: number, deactivated: number}>}
 */
async function recalculateClusters(prisma) {
  const now = new Date();
  const windowStart = new Date(now - CLUSTER_CONFIG.windowHours * 3600000);

  // ── Step 1: Fetch and cluster active incidents via PostGIS ────────────────
  // ST_ClusterDBSCAN returns a cluster id per row (-1 = noise / unclustered)
  const rows = await prisma.$queryRaw`
    SELECT
      i.id,
      i.lat,
      i.lng,
      i.type,
      i.severity,
      i.confidence,
      i."reporterWeight",
      i."baseScore",
      i.status,
      i."createdAt",
      i."hotspotId",
      ST_ClusterDBSCAN(i.location, ${CLUSTER_CONFIG.epsMeters}, ${CLUSTER_CONFIG.minPts})
        OVER () AS cluster_id
    FROM "Incident" i
    WHERE
      i.status != 'EXPIRED'
      AND i."createdAt" >= ${windowStart}
      AND i."expiresAt"  > ${now}
  `;

  if (!rows.length) {
    const deactivated = await _deactivateStaleHotspots(prisma, now);
    return { created: 0, updated: 0, deactivated };
  }

  // ── Step 2: Group rows by cluster_id, skip noise (cluster_id = -1 or null) ─
  const clusters = new Map(); // cluster_id → [incident row]
  const noise = [];
  for (const row of rows) {
    if (row.cluster_id === null || row.cluster_id < 0) {
      noise.push(row);
      continue;
    }
    if (!clusters.has(row.cluster_id)) clusters.set(row.cluster_id, []);
    clusters.get(row.cluster_id).push(row);
  }

  let created = 0;
  let updated = 0;

  // ── Step 3: Upsert one Hotspot per cluster ────────────────────────────────
  for (const [, incidents] of clusters) {
    const hotspotData = _buildHotspotData(incidents, now);

    // Find existing hotspot that is spatially close to this cluster center
    const existing = await _findNearbyActiveHotspot(
      prisma,
      hotspotData.centerLat,
      hotspotData.centerLng,
      CLUSTER_CONFIG.epsMeters
    );

    if (existing) {
      await prisma.hotspot.update({
        where: { id: existing.id },
        data: {
          ...hotspotData,
          lastCalculated: now,
          updatedAt: now,
        },
      });
      // Re-link incidents to this hotspot
      await _linkIncidentsToHotspot(
        prisma,
        incidents.map(i => i.id),
        existing.id
      );
      updated++;
    } else {
      const newHotspot = await prisma.hotspot.create({ data: { ...hotspotData, lastCalculated: now } });
      await _linkIncidentsToHotspot(
        prisma,
        incidents.map(i => i.id),
        newHotspot.id
      );
      created++;
    }
  }

  // ── Step 4: Create micro-hotspots for high-risk noise incidents ────────────
  if (CLUSTER_CONFIG.microHotspots?.enabled && noise.length) {
    const scoredNoise = noise
      .map((i) => {
        const score = incidentScore(
          {
            severity: i.severity,
            confidence: i.confidence,
            reporterWeight: i.reporterWeight,
            createdAt: new Date(i.createdAt),
          },
          now
        );

        return { ...i, _incidentScore: score };
      })
      .filter((i) => i._incidentScore >= CLUSTER_CONFIG.microHotspots.minIncidentScore)
      .sort((a, b) => b._incidentScore - a._incidentScore)
      .slice(0, CLUSTER_CONFIG.microHotspots.maxPerCycle);

    for (const i of scoredNoise) {
      const hotspotData = _buildMicroHotspotData(i, now);

      const existing = await _findNearbyActiveHotspot(
        prisma,
        hotspotData.centerLat,
        hotspotData.centerLng,
        CLUSTER_CONFIG.microHotspots.matchWithinMeters
      );

      if (existing) {
        await prisma.hotspot.update({
          where: { id: existing.id },
          data: {
            ...hotspotData,
            lastCalculated: now,
            updatedAt: now,
          },
        });
        await _linkIncidentsToHotspot(prisma, [i.id], existing.id);
        updated++;
      } else {
        const newHotspot = await prisma.hotspot.create({
          data: { ...hotspotData, lastCalculated: now },
        });
        await _linkIncidentsToHotspot(prisma, [i.id], newHotspot.id);
        created++;
      }
    }
  }

  const deactivated = await _deactivateStaleHotspots(prisma, now);

  return { created, updated, deactivated };
}

// ─── Private Helpers ─────────────────────────────────────────────────────────

/**
 * Compute all derived fields for a hotspot from a set of incident rows.
 */
function _buildHotspotData(incidents, now) {
  // Effective scores (time-decayed)
  const scored = incidents.map(i => ({
    ...i,
    score: incidentScore(
      {
        severity:       i.severity,
        confidence:     i.confidence,
        reporterWeight: i.reporterWeight,
        createdAt:      new Date(i.createdAt),
      },
      now
    ),
  }));

  const scores        = scored.map(s => s.score);
  const riskScore     = aggregateScore(scores);
  const riskLevel     = scoreToRiskLevel(riskScore);
  const verifiedCount = incidents.filter(i => i.status === 'VERIFIED').length;
  const confidence    = hotspotConfidence(incidents.length, verifiedCount);
  const predFactor    = predictiveMultiplier(now);
  const trend         = computeTrend(scored, 6);

  // Geometric center (simple mean – good enough for ≤300m clusters)
  const centerLat = incidents.reduce((s, i) => s + i.lat, 0) / incidents.length;
  const centerLng = incidents.reduce((s, i) => s + i.lng, 0) / incidents.length;

  // Radius: max distance from center to any incident + 50m buffer
  const radiusMeters = _maxDistanceMeters(centerLat, centerLng, incidents) + 50;

  const expiresAt = new Date(
    now.getTime() + CLUSTER_CONFIG.hotspotTtlHours * 3600000
  );

  return {
    riskLevel,
    centerLat,
    centerLng,
    radiusMeters,
    riskScore: riskScore * predFactor,
    confidence,
    incidentCount: incidents.length,
    trend,
    predictiveFactor: predFactor,
    active: true,
    expiresAt,
  };
}

/**
 * Micro-hotspot for a single incident (noise point).
 */
function _buildMicroHotspotData(incident, now) {
  const score = incidentScore(
    {
      severity: incident.severity,
      confidence: incident.confidence,
      reporterWeight: incident.reporterWeight,
      createdAt: new Date(incident.createdAt),
    },
    now
  );

  const riskScore = aggregateScore([score]);
  const riskLevel = scoreToRiskLevel(riskScore);
  const verifiedCount = incident.status === 'VERIFIED' ? 1 : 0;
  const confidence = hotspotConfidence(1, verifiedCount);
  const predFactor = predictiveMultiplier(now);

  const expiresAt = new Date(
    now.getTime() + CLUSTER_CONFIG.hotspotTtlHours * 3600000
  );

  return {
    riskLevel,
    centerLat: incident.lat,
    centerLng: incident.lng,
    radiusMeters: CLUSTER_CONFIG.microHotspots.radiusMeters,
    riskScore: riskScore * predFactor,
    confidence,
    incidentCount: 1,
    trend: 0,
    predictiveFactor: predFactor,
    active: true,
    expiresAt,
  };
}

/**
 * Haversine distance in metres.
 */
function _haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function _maxDistanceMeters(centerLat, centerLng, incidents) {
  return incidents.reduce((max, i) => {
    const d = _haversineMeters(centerLat, centerLng, i.lat, i.lng);
    return d > max ? d : max;
  }, 0);
}

/**
 * Find an existing active hotspot within epsMeters of the given center.
 * Uses raw query for ST_DWithin performance.
 */
async function _findNearbyActiveHotspot(prisma, lat, lng, withinMeters) {
  const results = await prisma.$queryRaw`
    SELECT id FROM "Hotspot"
    WHERE active = true
      AND ST_DWithin(
        ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography,
        ST_SetSRID(ST_MakePoint("centerLng", "centerLat"), 4326)::geography,
        ${withinMeters}
      )
    ORDER BY "lastCalculated" DESC
    LIMIT 1
  `;
  return results[0] ?? null;
}

async function _linkIncidentsToHotspot(prisma, incidentIds, hotspotId) {
  await prisma.incident.updateMany({
    where: { id: { in: incidentIds } },
    data:  { hotspotId },
  });
}

/**
 * Deactivate hotspots whose expiresAt has passed or have no active incidents.
 * Returns count of deactivated.
 */
async function _deactivateStaleHotspots(prisma, now) {
  const result = await prisma.hotspot.updateMany({
    where: {
      active: true,
      OR: [
        { expiresAt: { lte: now } },
        { incidentCount: 0 },
      ],
    },
    data: { active: false },
  });
  return result.count;
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  recalculateClusters,
  CLUSTER_CONFIG,
};
