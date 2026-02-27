'use strict';

/**
 * hotspotJob.js
 *
 * Background job: runs every 30s, recalculates clusters, broadcasts
 * HOTSPOT_UPDATE to all connected POLICE clients via your existing Socket.io instance.
 *
 * Usage (in your server.js / app.js):
 *
 *   const { startHotspotJob } = require('./jobs/hotspotJob');
 *   startHotspotJob(prisma, io);
 */

const { recalculateClusters } = require('../services/clustering');

const JOB_INTERVAL_MS = 30_000; // 30 seconds

let _jobTimer   = null;
let _isRunning  = false;

/**
 * Start the background job.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {import('socket.io').Server} io  - your existing Socket.io instance
 */
function startHotspotJob(prisma, io) {
  if (_jobTimer) {
    console.warn('[HotspotJob] Already running. Call stopHotspotJob() first.');
    return;
  }

  console.log('[HotspotJob] Starting – interval:', JOB_INTERVAL_MS / 1000, 's');

  // Run immediately on start
  _runCycle(prisma, io);

  _jobTimer = setInterval(() => _runCycle(prisma, io), JOB_INTERVAL_MS);
}

/**
 * Stop the background job (useful for graceful shutdown).
 */
function stopHotspotJob() {
  if (_jobTimer) {
    clearInterval(_jobTimer);
    _jobTimer = null;
    console.log('[HotspotJob] Stopped.');
  }
}

// ─── Private ──────────────────────────────────────────────────────────────────

async function _runCycle(prisma, io) {
  if (_isRunning) {
    // Previous cycle still executing – skip to avoid overlap
    return;
  }

  _isRunning = true;
  const start = Date.now();

  try {
    const stats = await recalculateClusters(prisma);

    const elapsed = Date.now() - start;
    console.log(
      `[HotspotJob] Cycle done in ${elapsed}ms — ` +
      `created: ${stats.created}, updated: ${stats.updated}, deactivated: ${stats.deactivated}`
    );

    // Only broadcast if something changed
    if (stats.created > 0 || stats.updated > 0 || stats.deactivated > 0) {
      await _broadcastUpdate(prisma, io);
    }
  } catch (err) {
    console.error('[HotspotJob] Error during cycle:', err);
  } finally {
    _isRunning = false;
  }
}

/**
 * Fetch all active hotspots and push HOTSPOT_UPDATE to every POLICE socket.
 *
 * This reuses your existing Socket.io room pattern.
 * You should join POLICE clients to room 'police' on REGISTER.
 */
async function _broadcastUpdate(prisma, io) {
  const hotspots = await prisma.hotspot.findMany({
    where: { active: true },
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

  io.to('police').emit('message', {
    type:    'HOTSPOT_UPDATE',
    payload: {
      hotspots,
      updatedAt: new Date().toISOString(),
    },
  });
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = { startHotspotJob, stopHotspotJob };
