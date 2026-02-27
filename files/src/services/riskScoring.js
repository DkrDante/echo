'use strict';

/**
 * riskScoring.js
 *
 * Computes dynamic risk scores for individual incidents and aggregated hotspots.
 * All functions are pure (no DB calls) so they're easy to test.
 */

// ─── Constants ────────────────────────────────────────────────────────────────

/** Severity weight per incident type (0–1) */
const SEVERITY_MAP = {
  SOS_MANUAL:          1.0,
  SOS_DISCONNECT:      0.75,
  HARASSMENT_DETECTED: 0.85,
  MANUAL_REPORT:       0.40,
};

/** Reporter trust weight */
const REPORTER_WEIGHT = {
  VERIFIED_SOS:  1.0,   // came from real SOS event in our system
  CAB_DEVICE:    0.90,  // hardware-triggered
  PASSENGER:     0.75,  // authenticated user
  ANONYMOUS:     0.30,  // unauthenticated report
};

/**
 * Half-life for temporal decay in hours.
 * A score halves every HALF_LIFE_HOURS if no reinforcement occurs.
 */
const HALF_LIFE_HOURS = 4;

/** Risk thresholds (composite score) */
const RISK_THRESHOLDS = {
  CRITICAL: 8.0,
  HIGH:     5.0,
  MEDIUM:   2.5,
  LOW:      0.0,
};

/**
 * Minimum incident count before a hotspot is considered "confident".
 * Below this, confidence is reduced proportionally.
 */
const MIN_INCIDENTS_FOR_FULL_CONFIDENCE = 4;

// ─── Time-of-Day Predictive Multiplier ────────────────────────────────────────

/**
 * Empirical risk multipliers by hour (0–23).
 * Reflects higher risk in late night / early morning urban environments.
 * Replace with real learned weights after you collect enough data.
 */
const TIME_OF_DAY_MULTIPLIER = [
  // 00   01   02   03   04   05   06   07   08   09   10   11
  1.40, 1.50, 1.60, 1.55, 1.30, 1.10, 0.90, 0.80, 0.75, 0.70, 0.70, 0.72,
  // 12   13   14   15   16   17   18   19   20   21   22   23
  0.75, 0.80, 0.85, 0.90, 1.00, 1.10, 1.20, 1.30, 1.35, 1.40, 1.42, 1.40,
];

/**
 * Day-of-week multiplier. 0=Sunday, 6=Saturday.
 * Weekends (Fri night → Sun) carry slightly higher risk in most urban datasets.
 */
const DAY_OF_WEEK_MULTIPLIER = [1.15, 0.90, 0.90, 0.90, 0.95, 1.10, 1.20];

// ─── Core Functions ───────────────────────────────────────────────────────────

/**
 * Exponential decay factor.
 * Returns a value between 0–1 based on how old the incident is.
 *
 * @param {Date} createdAt
 * @param {Date} [now]
 * @returns {number}
 */
function decayFactor(createdAt, now = new Date()) {
  const ageHours = (now - createdAt) / (1000 * 60 * 60);
  return Math.pow(0.5, ageHours / HALF_LIFE_HOURS);
}

/**
 * Compute the current effective score for a single incident.
 *
 * @param {{
 *   type: string,
 *   severity: number,
 *   confidence: number,
 *   reporterWeight: number,
 *   createdAt: Date
 * }} incident
 * @param {Date} [now]
 * @returns {number}
 */
function incidentScore(incident, now = new Date()) {
  const base = incident.severity * incident.confidence * incident.reporterWeight;
  const decay = decayFactor(incident.createdAt, now);
  return base * decay;
}

/**
 * Compute base score at insert time (before decay).
 * Stored in `baseScore` column so we can quickly compare without recalculating.
 *
 * @param {string} type         - IncidentType enum value
 * @param {string} reporterRole - 'VERIFIED_SOS' | 'CAB_DEVICE' | 'PASSENGER' | 'ANONYMOUS'
 * @param {number} [confidenceOverride] - optional direct confidence (e.g. ML model output)
 * @returns {{ severity, confidence, reporterWeight, baseScore }}
 */
function computeBaseScore(type, reporterRole, confidenceOverride = null) {
  const severity = SEVERITY_MAP[type] ?? 0.40;
  const reporterWeight = REPORTER_WEIGHT[reporterRole] ?? REPORTER_WEIGHT.ANONYMOUS;
  const confidence = confidenceOverride !== null
    ? Math.min(1, Math.max(0, confidenceOverride))
    : reporterWeight; // fallback: derive confidence from reporter trust

  const baseScore = severity * confidence * reporterWeight;
  return { severity, confidence, reporterWeight, baseScore };
}

/**
 * Aggregate multiple incident scores into a hotspot risk score.
 * Uses a capped sum (diminishing returns after many incidents to prevent runaway scores).
 *
 * @param {Array<number>} scores  - array of current effective incident scores
 * @returns {number}
 */
function aggregateScore(scores) {
  if (!scores.length) return 0;

  // Sort descending so highest-weight incidents dominate
  const sorted = [...scores].sort((a, b) => b - a);

  // Diminishing returns: each additional incident contributes less
  // score = Σ s_i * (1 / i^0.5)  for i = 1..n
  return sorted.reduce((sum, s, i) => sum + s * (1 / Math.sqrt(i + 1)), 0);
}

/**
 * Map a numeric risk score to a RiskLevel enum string.
 *
 * @param {number} score
 * @returns {'LOW'|'MEDIUM'|'HIGH'|'CRITICAL'}
 */
function scoreToRiskLevel(score) {
  if (score >= RISK_THRESHOLDS.CRITICAL) return 'CRITICAL';
  if (score >= RISK_THRESHOLDS.HIGH)     return 'HIGH';
  if (score >= RISK_THRESHOLDS.MEDIUM)   return 'MEDIUM';
  return 'LOW';
}

/**
 * Compute a confidence value for a hotspot based on incident count and
 * verification status mix.
 *
 * @param {number} incidentCount
 * @param {number} verifiedCount  - how many are VERIFIED status
 * @returns {number} 0–1
 */
function hotspotConfidence(incidentCount, verifiedCount) {
  const countFactor = Math.min(
    1,
    incidentCount / MIN_INCIDENTS_FOR_FULL_CONFIDENCE
  );
  const verifiedRatio = incidentCount > 0 ? verifiedCount / incidentCount : 0;
  // Weighted blend: 60% count saturation, 40% verification ratio
  return 0.60 * countFactor + 0.40 * verifiedRatio;
}

/**
 * Predictive multiplier for a given moment in time.
 * Combines hour-of-day + day-of-week patterns.
 *
 * @param {Date} [at]
 * @returns {number}
 */
function predictiveMultiplier(at = new Date()) {
  const hour = at.getHours();
  const day  = at.getDay();
  return TIME_OF_DAY_MULTIPLIER[hour] * DAY_OF_WEEK_MULTIPLIER[day];
}

/**
 * Compute trend direction for a hotspot.
 * Compares score in the first vs second half of the lookback window.
 *
 * @param {Array<{createdAt: Date, score: number}>} incidents
 * @param {number} windowHours
 * @returns {number}  positive = worsening, negative = improving
 */
function computeTrend(incidents, windowHours = 6) {
  const now = Date.now();
  const mid = now - (windowHours / 2) * 3600000;
  const start = now - windowHours * 3600000;

  const recent = incidents.filter(i => i.createdAt.getTime() >= mid);
  const older  = incidents.filter(i => i.createdAt.getTime() >= start && i.createdAt.getTime() < mid);

  const recentSum = recent.reduce((s, i) => s + i.score, 0);
  const olderSum  = older.reduce((s, i) => s + i.score, 0);

  if (olderSum === 0) return recentSum > 0 ? 1 : 0;
  return (recentSum - olderSum) / olderSum; // normalised delta
}

/**
 * Compute expiry timestamp for a new incident based on its type.
 *
 * @param {string} type - IncidentType
 * @returns {Date}
 */
function incidentExpiryDate(type) {
  const ttlHours = {
    SOS_MANUAL:          48,
    SOS_DISCONNECT:      24,
    HARASSMENT_DETECTED: 24,
    MANUAL_REPORT:       12,
  };
  const hours = ttlHours[type] ?? 12;
  return new Date(Date.now() + hours * 3600000);
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  SEVERITY_MAP,
  REPORTER_WEIGHT,
  RISK_THRESHOLDS,
  decayFactor,
  incidentScore,
  computeBaseScore,
  aggregateScore,
  scoreToRiskLevel,
  hotspotConfidence,
  predictiveMultiplier,
  computeTrend,
  incidentExpiryDate,
};
