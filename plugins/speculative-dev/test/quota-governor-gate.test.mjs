import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isQuotaGovernorConstrained } from '../scripts/speculative-server.mjs';

test('isQuotaGovernorConstrained fails open on missing/symlink/stale/expired caches and catches AMBER/RED', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-quota-test-'));
  const now = Date.parse('2026-12-19T10:00:00Z');
  const writeSnap = (name, obj) => {
    const fp = path.join(tmp, name);
    fs.writeFileSync(fp, JSON.stringify(obj), 'utf8');
    return fp;
  };

  // Missing cache -> false (fail-open)
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: path.join(tmp, 'nope.json'), nowMs: now }), false);

  // Stale (>30m) cache -> false
  const stale = writeSnap('stale.json', {
    fetchedAt: new Date(now - 31 * 60_000).toISOString(),
    groups: [{ name: 'G', models: ['gemini-helium'], buckets: [{ remainingFraction: 0.01, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] }],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: stale, nowMs: now }), false);

  // Fresh GREEN -> false
  const green = writeSnap('green.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    groups: [{ name: 'G', models: ['Gemini Helium (Low)'], buckets: [{ remainingFraction: 0.90, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] }],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: green, nowMs: now }), false);

  // Fresh AMBER (25% with 80% window left -> pace 0.3125) matched via base ID -> true
  const amber = writeSnap('amber.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    groups: [
      { name: 'Primary', models: ['Gemini Helium'], buckets: [{ remainingFraction: 0.95, windowSec: 18000, resetTime: '2026-12-19T14:00:00Z' }] },
      { name: 'Weekly', models: ['Gemini Helium'], buckets: [{ remainingFraction: 0.25, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] },
    ],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium-low', { statePath: amber, nowMs: now }), true);

  // Symlink pointing to AMBER file -> ignored (false)
  const sym = path.join(tmp, 'link.json');
  fs.symlinkSync(amber, sym);
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: sym, nowMs: now }), false);

  // Null fraction & expired durationless bucket -> false
  const bad = writeSnap('bad.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    groups: [{
      name: 'G',
      models: ['gemini-helium'],
      buckets: [
        { remainingFraction: null, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' },
        { remainingFraction: 0.01, windowSec: null, resetTime: '2026-12-19T09:59:00Z' },
      ],
    }],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: bad, nowMs: now }), false);

  // Near-reset (20% left, 5% window left -> pace 4.0) -> false
  const nearReset = writeSnap('near.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    groups: [{ name: 'G', models: ['gemini-helium'], buckets: [{ remainingFraction: 0.20, windowSec: 72000, resetTime: '2026-12-19T11:00:00Z' }] }],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: nearReset, nowMs: now }), false);

  // Unrelated model in different group -> false
  assert.equal(isQuotaGovernorConstrained('gpt-6.2-sol-high', { statePath: amber, nowMs: now }), false);

  // Exact effort match takes precedence over base match: Low GREEN vs High RED
  const split = writeSnap('split.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    groups: [
      { name: 'Helium Low', models: ['Gemini Helium (Low)'], buckets: [{ remainingFraction: 0.90, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] },
      { name: 'Helium High', models: ['Gemini Helium (High)'], buckets: [{ remainingFraction: 0.02, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] },
    ],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium-low', { statePath: split, nowMs: now }), false);
  assert.equal(isQuotaGovernorConstrained('gemini-helium-high', { statePath: split, nowMs: now }), true);
  // Bare/medium has no exact match -> falls back to base groups (worst-case RED)
  assert.equal(isQuotaGovernorConstrained('gemini-helium-medium', { statePath: split, nowMs: now }), true);

  // Catalog alias without effort suffix ("Gemini Helium") does NOT leak into exactKeys for "gemini-helium-low"
  const aliasLeak = writeSnap('alias-leak.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    models: [{ slug: 'gemini-helium-low', display: 'Gemini Helium' }],
    groups: [
      { name: 'Helium Base RED', models: ['Gemini Helium'], buckets: [{ remainingFraction: 0.01, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] },
      { name: 'Helium Low GREEN', models: ['gemini-helium-low'], buckets: [{ remainingFraction: 0.90, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] },
    ],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium-low', { statePath: aliasLeak, nowMs: now }), false);

  // Arbitrarily future fetchedAt (>60s skew) -> fail open (false)
  const future = writeSnap('future.json', {
    fetchedAt: new Date(now + 10 * 60_000).toISOString(),
    groups: [{ name: 'G', models: ['gemini-helium'], buckets: [{ remainingFraction: 0.01, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' }] }],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: future, nowMs: now }), false);

  // Non-number fractions (" ", [], 1.5, -0.1) never coerce to 0
  const weird = writeSnap('weird.json', {
    fetchedAt: new Date(now - 10_000).toISOString(),
    groups: [{
      name: 'G',
      models: ['gemini-helium'],
      buckets: [
        { remainingFraction: ' ', windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' },
        { remainingFraction: [], windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' },
        { remainingFraction: 1.5, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' },
        { remainingFraction: -0.1, windowSec: 72000, resetTime: '2026-12-20T02:00:00Z' },
      ],
    }],
  });
  assert.equal(isQuotaGovernorConstrained('gemini-helium', { statePath: weird, nowMs: now }), false);
});
