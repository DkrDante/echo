'use strict';

/**
 * incidentIngestion.js
 *
 * Single entry point for creating incidents from any source:
 *  - SOS events (from your existing WebSocket handlers)
 *  - Harassment detection events
 *  - Manual reports via REST API
 *
 * Also handles abuse prevention:
 *  - Rate limiting per user (in-memory, swap for Redis in production)
 *  - Minimum verification threshold
 *  - Reporter reputation weighting
 */

const { computeBaseScore, incidentExpiryDate, REPORTER_WEIGHT } = require('./riskScoring');

// ─── Simple in-memory rate limiter (replace with Redis ioredis for prod) ──────
const reportCounts = new Map(); // userId → { count, windowStart }
const RATE_LIMIT   = { maxReports: 5, windowMs: 10 * 60 * 1000 }; // 5 per 10 min

function _checkRateLimit(userId) {
  const now  = Date.now();
  const entry = reportCounts.get(userId);

  if (!entry || now - entry.windowStart > RATE_LIMIT.windowMs) {
    reportCounts.set(userId, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= RATE_LIMIT.maxReports) return false;
  entry.count++;
  return true;
}

// Cleanup stale entries every 15 min
setInterval(() => {
  const cutoff = Date.now() - RATE_LIMIT.windowMs;
  for (const [k, v] of reportCounts) {
    if (v.windowStart < cutoff) reportCounts.delete(k);
  }
}, 15 * 60 * 1000);

// ─── Reporter role resolver ───────────────────────────────────────────────────

/**
 * Map your WS role strings to our reporter weight keys.
 *
 * @param {string} wsRole  - 'PASSENGER' | 'CAB_DEVICE' | 'POLICE'
 * @param {boolean} isVerifiedSos
 * @returns {string}
 */
function _resolveReporterRole(wsRole, isVerifiedSos) {
  if (isVerifiedSos) return 'VERIFIED_SOS';
  if (wsRole === 'CAB_DEVICE') return 'CAB_DEVICE';
  if (wsRole === 'PASSENGER')  return 'PASSENGER';
  return 'ANONYMOUS';
}

// ─── Core Create Function ─────────────────────────────────────────────────────

/**
 * Create an incident record.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{
 *   type: 'SOS_MANUAL'|'SOS_DISCONNECT'|'HARASSMENT_DETECTED'|'MANUAL_REPORT',
 *   lat: number,
 *   lng: number,
 *   rideId?: string,
 *   wsRole?: string,
 *   userId?: string,      // for rate limiting
 *   mlConfidence?: number // optional override from ML model (0–1)
 *   skipRateLimit?: boolean // set true for system-generated (SOS) events
 * }} params
 * @returns {Promise<import('@prisma/client').Incident|null>}
 */
async function createIncident(prisma, params) {
  const {
    type,
    lat,
    lng,
    rideId       = null,
    wsRole       = 'ANONYMOUS',
    userId       = null,
    mlConfidence = null,
    skipRateLimit = false,
  } = params;

  // Rate limiting – skip for system-generated events
  if (!skipRateLimit && userId) {
    if (!_checkRateLimit(userId)) {
      console.warn(`[Hotspot] Rate limit exceeded for user ${userId}`);
      return null;
    }
  }

  const isVerifiedSos  = type === 'SOS_MANUAL' || type === 'SOS_DISCONNECT';
  const reporterRole   = _resolveReporterRole(wsRole, isVerifiedSos);
  const { severity, confidence, reporterWeight, baseScore } =
    computeBaseScore(type, reporterRole, mlConfidence);

  const expiresAt = incidentExpiryDate(type);

  const incident = await prisma.incident.create({
    data: {
      type,
      status:         isVerifiedSos ? 'VERIFIED' : 'ACTIVE',
      lat,
      lng,
      severity,
      confidence,
      reporterWeight,
      baseScore,
      rideId,
      expiresAt,
    },
  });

  return incident;
}

// ─── Convenience wrappers (call these from your existing WS handlers) ─────────

/**
 * Called when SOS_RAISED message received.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ rideId: string, lat: number, lng: number, role: string }} ctx
 */
async function ingestSosEvent(prisma, ctx) {
  return createIncident(prisma, {
    type:          'SOS_MANUAL',
    lat:           ctx.lat,
    lng:           ctx.lng,
    rideId:        ctx.rideId,
    wsRole:        ctx.role,
    skipRateLimit: true,
  });
}

/**
 * Called when HARASSMENT_DETECTED message received.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ rideId: string, lat: number, lng: number, confidence: number }} ctx
 */
async function ingestHarassmentEvent(prisma, ctx) {
  return createIncident(prisma, {
    type:          'HARASSMENT_DETECTED',
    lat:           ctx.lat,
    lng:           ctx.lng,
    rideId:        ctx.rideId,
    wsRole:        'CAB_DEVICE',
    mlConfidence:  ctx.confidence,
    skipRateLimit: true,
  });
}

/**
 * Called when a cab or passenger disconnects unexpectedly mid-ride.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ rideId: string, lat: number, lng: number, role: string }} ctx
 */
async function ingestDisconnectEvent(prisma, ctx) {
  return createIncident(prisma, {
    type:          'SOS_DISCONNECT',
    lat:           ctx.lat,
    lng:           ctx.lng,
    rideId:        ctx.rideId,
    wsRole:        ctx.role,
    skipRateLimit: true,
  });
}

/**
 * Called from the REST API for manual "Report Unsafe Area".
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ userId: string, lat: number, lng: number, wsRole: string }} ctx
 */
async function ingestManualReport(prisma, ctx) {
  return createIncident(prisma, {
    type:   'MANUAL_REPORT',
    lat:    ctx.lat,
    lng:    ctx.lng,
    wsRole: ctx.wsRole ?? 'PASSENGER',
    userId: ctx.userId,
  });
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  createIncident,
  ingestSosEvent,
  ingestHarassmentEvent,
  ingestDisconnectEvent,
  ingestManualReport,
};
