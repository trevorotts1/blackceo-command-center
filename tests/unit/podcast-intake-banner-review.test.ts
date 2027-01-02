/**
 * F06/F07 survey check banner (audit fix AFX-008 item 6).
 *
 * When the survey check ran and some submissions need a person (ambiguous or
 * open cases with no missing surveys), the banner says what the check found
 * and never that the check failed.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/podcast-intake-banner-review.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readIntakeStatus } from '../../src/lib/podcast/intake-alarm';
import IntakeStatusBanner from '../../src/components/podcast/IntakeStatusBanner';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-afx8-intake-'));
process.env.PODCAST_DB_PATH = path.join(TMP_DIR, 'podcast-engine.db');
const RESULT_PATH = path.join(TMP_DIR, 'intake-reconcile.json');

function writeResult(overrides: Record<string, unknown>): void {
  const now = new Date().toISOString();
  fs.writeFileSync(
    RESULT_PATH,
    JSON.stringify({
      checked: true,
      status: 'healthy',
      window_days: 3,
      surveys: 5,
      jobs: 5,
      missing: [],
      ambiguous: [],
      last_attempt: now,
      last_success: now,
      coverage: 'full',
      last_confirmed_missing_count: 0,
      stale_after_minutes: 1560,
      reason: 'checked 5 survey(s); no missing jobs',
      ...overrides,
    })
  );
}

function renderBanner(intakeStatus: unknown): string {
  return renderToStaticMarkup(
    React.createElement(IntakeStatusBanner, { intakeStatus: intakeStatus as never })
  );
}

test('a finished check that flagged submissions for review is not reported as failed', () => {
  writeResult({
    status: 'needs_attention',
    missing: [],
    ambiguous: ['contact-1'],
    last_confirmed_missing_count: 0,
    reason: '1 ambiguous; 2 open cases',
  });
  const status = readIntakeStatus();
  assert.equal(status.status, 'needs_attention');
  assert.equal(status.missingCount, 0);
  assert.equal(status.reason, '1 ambiguous; 2 open cases');
  const html = renderBanner(status);
  assert.match(html, /Surveys need review: 1 ambiguous; 2 open cases\./);
  assert.match(html, /Checked /);
  assert.equal(html.includes('check survey intake'), false, 'must not say the check failed');
});

test('needs_attention with missing surveys still uses the count copy', () => {
  writeResult({ status: 'needs_attention', missing: ['contact-2'], reason: '1 missing' });
  const status = readIntakeStatus();
  assert.equal(status.missingCount, 1);
  const html = renderBanner(status);
  assert.match(html, /1 survey did not start a show\./);
  assert.equal(html.includes('check survey intake'), false);
});

test('needs_attention without a reason still says the check ran', () => {
  const html = renderBanner({
    status: 'needs_attention',
    missingCount: 0,
    lastSuccess: new Date().toISOString(),
    reason: null,
  });
  assert.match(html, /Surveys need review\./);
  assert.equal(html.includes('check survey intake'), false);
});

test('an unfinished or unreadable check stays unknown', () => {
  writeResult({ checked: false, status: 'unknown', reason: 'convert and flow unreachable' });
  assert.equal(readIntakeStatus().status, 'unknown');
  writeResult({ status: 'needs_attention', missing: null });
  const status = readIntakeStatus();
  assert.equal(status.status, 'unknown', 'needs_attention with no readable missing list is unknown');
  assert.equal(status.missingCount, null);
  const html = renderBanner(status);
  assert.equal(html.includes('check survey intake.'), true, 'unknown still reports the failed check');
});

test('a stale check reports the last successful check', () => {
  writeResult({ status: 'healthy', last_success: new Date(Date.now() - 2000 * 60 * 1000).toISOString() });
  assert.equal(readIntakeStatus().status, 'stale');
});

test.after(() => {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
