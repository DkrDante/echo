'use strict';

/**
 * riskScoring.test.js
 *
 * Run with: node --test src/services/riskScoring.test.js
 * (Node 18+ native test runner, no extra deps)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  decayFactor,
  incidentScore,
  computeBaseScore,
  aggregateScore,
  scoreToRiskLevel,
  hotspotConfidence,
  predictiveMultiplier,
  computeTrend,
  incidentExpiryDate,
} = require('./riskScoring');

// ── decayFactor ───────────────────────────────────────────────────────────────

describe('decayFactor', () => {
  it('returns 1.0 for brand new incident', () => {
    const now = new Date();
    assert.ok(Math.abs(decayFactor(now, now) - 1.0) < 0.001);
  });

  it('returns ~0.5 after one half-life (4h)', () => {
    const created = new Date(Date.now() - 4 * 3600 * 1000);
    const f = decayFactor(created);
    assert.ok(Math.abs(f - 0.5) < 0.01, `Expected ~0.5, got ${f}`);
  });

  it('returns ~0.25 after two half-lives (8h)', () => {
    const created = new Date(Date.now() - 8 * 3600 * 1000);
    const f = decayFactor(created);
    assert.ok(Math.abs(f - 0.25) < 0.01, `Expected ~0.25, got ${f}`);
  });

  it('is monotonically decreasing', () => {
    const f1 = decayFactor(new Date(Date.now() - 1 * 3600000));
    const f2 = decayFactor(new Date(Date.now() - 5 * 3600000));
    assert.ok(f1 > f2);
  });
});

// ── computeBaseScore ──────────────────────────────────────────────────────────

describe('computeBaseScore', () => {
  it('SOS_MANUAL + VERIFIED_SOS has highest base score', () => {
    const { baseScore } = computeBaseScore('SOS_MANUAL', 'VERIFIED_SOS');
    assert.ok(baseScore > 0.9, `Expected > 0.9, got ${baseScore}`);
  });

  it('MANUAL_REPORT + ANONYMOUS has lower score than SOS', () => {
    const { baseScore: sos }    = computeBaseScore('SOS_MANUAL', 'VERIFIED_SOS');
    const { baseScore: manual } = computeBaseScore('MANUAL_REPORT', 'ANONYMOUS');
    assert.ok(sos > manual);
  });

  it('honours mlConfidence override', () => {
    const { confidence } = computeBaseScore('HARASSMENT_DETECTED', 'CAB_DEVICE', 0.42);
    assert.ok(Math.abs(confidence - 0.42) < 0.001);
  });
});

// ── aggregateScore ────────────────────────────────────────────────────────────

describe('aggregateScore', () => {
  it('returns 0 for empty array', () => {
    assert.equal(aggregateScore([]), 0);
  });

  it('single score equals base / sqrt(1)', () => {
    const result = aggregateScore([2.0]);
    assert.ok(Math.abs(result - 2.0) < 0.001);
  });

  it('more incidents → higher score with diminishing returns', () => {
    const s1 = aggregateScore([1, 1, 1, 1]);
    const s2 = aggregateScore([1, 1, 1, 1, 1, 1, 1, 1]);
    assert.ok(s2 > s1);
    // But not 2× for 2× incidents (diminishing returns)
    assert.ok(s2 < s1 * 2);
  });
});

// ── scoreToRiskLevel ──────────────────────────────────────────────────────────

describe('scoreToRiskLevel', () => {
  it('correctly categorises boundaries', () => {
    assert.equal(scoreToRiskLevel(0),   'LOW');
    assert.equal(scoreToRiskLevel(2.4), 'LOW');
    assert.equal(scoreToRiskLevel(2.5), 'MEDIUM');
    assert.equal(scoreToRiskLevel(5.0), 'HIGH');
    assert.equal(scoreToRiskLevel(8.0), 'CRITICAL');
    assert.equal(scoreToRiskLevel(99),  'CRITICAL');
  });
});

// ── hotspotConfidence ─────────────────────────────────────────────────────────

describe('hotspotConfidence', () => {
  it('returns 0 for zero incidents', () => {
    assert.equal(hotspotConfidence(0, 0), 0);
  });

  it('reaches 1.0 with 4 verified incidents', () => {
    const c = hotspotConfidence(4, 4);
    assert.ok(Math.abs(c - 1.0) < 0.001, `Expected 1.0, got ${c}`);
  });

  it('partial confidence for 2/4 incidents, none verified', () => {
    const c = hotspotConfidence(2, 0);
    assert.ok(c > 0 && c < 1, `Expected between 0 and 1, got ${c}`);
  });
});

// ── predictiveMultiplier ──────────────────────────────────────────────────────

describe('predictiveMultiplier', () => {
  it('returns a positive number', () => {
    const m = predictiveMultiplier(new Date());
    assert.ok(m > 0);
  });

  it('3 AM is riskier than 10 AM', () => {
    const date3am  = new Date('2025-01-10T03:00:00');
    const date10am = new Date('2025-01-10T10:00:00');
    assert.ok(predictiveMultiplier(date3am) > predictiveMultiplier(date10am));
  });
});

// ── computeTrend ──────────────────────────────────────────────────────────────

describe('computeTrend', () => {
  it('returns 0 for empty array', () => {
    assert.equal(computeTrend([], 6), 0);
  });

  it('positive trend when recent incidents are heavier', () => {
    const now = Date.now();
    const incidents = [
      { createdAt: new Date(now - 1 * 3600000), score: 2.0 }, // recent
      { createdAt: new Date(now - 1 * 3600000), score: 2.0 }, // recent
      { createdAt: new Date(now - 5 * 3600000), score: 0.5 }, // older
    ];
    assert.ok(computeTrend(incidents, 6) > 0);
  });

  it('negative trend when older incidents are heavier', () => {
    const now = Date.now();
    const incidents = [
      { createdAt: new Date(now - 5 * 3600000), score: 3.0 }, // older
      { createdAt: new Date(now - 5 * 3600000), score: 3.0 }, // older
      { createdAt: new Date(now - 1 * 3600000), score: 0.2 }, // recent (quiet)
    ];
    assert.ok(computeTrend(incidents, 6) < 0);
  });
});

// ── incidentExpiryDate ────────────────────────────────────────────────────────

describe('incidentExpiryDate', () => {
  it('SOS_MANUAL expires in 48h', () => {
    const expiry = incidentExpiryDate('SOS_MANUAL');
    const diffH  = (expiry - Date.now()) / 3600000;
    assert.ok(Math.abs(diffH - 48) < 0.1);
  });

  it('MANUAL_REPORT expires in 12h', () => {
    const expiry = incidentExpiryDate('MANUAL_REPORT');
    const diffH  = (expiry - Date.now()) / 3600000;
    assert.ok(Math.abs(diffH - 12) < 0.1);
  });
});
