/**
 * F50 recovery case choice and pending action (audit fix AFX-008 item 5).
 *
 * An open case shows before a newer resolved one, and the recovery button
 * stays off while an action is pending (journey.py writes outcome 'pending'
 * while the action runs).
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/podcast-recovery-open-pending.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { getRecoverySnapshot } from '../../src/lib/podcast/queries';
import RecoveryPanel, { isRecoveryActionRunning } from '../../src/components/podcast/RecoveryPanel';
import type { PodcastJobRow, RecoverySnapshot } from '../../src/lib/podcast/types';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-afx8-recovery-'));
let seq = 0;

function buildDb(openPending: boolean): Database.Database {
  seq += 1;
  const db = new Database(path.join(TMP_DIR, `recovery-${seq}.db`));
  db.exec(`
    CREATE TABLE podcast_cases (
      case_id TEXT PRIMARY KEY,
      journey_id TEXT,
      client_id TEXT,
      show_name TEXT,
      contact_id TEXT,
      job_id TEXT,
      handoff INTEGER,
      kind TEXT,
      state TEXT,
      owner TEXT,
      opened_at TEXT,
      acknowledged_by TEXT,
      acknowledged_at TEXT,
      last_checked_at TEXT,
      last_action TEXT,
      last_action_by TEXT,
      last_action_at TEXT,
      outcome TEXT,
      resolved_at TEXT
    );
  `);
  const insert = db.prepare(
    'INSERT INTO podcast_cases (case_id, job_id, handoff, kind, state, opened_at, last_action, last_action_by, last_action_at, outcome, resolved_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insert.run(
    'case-open', 'pj_1', 6, 'failed', 'open', '2026-12-01 00:00:00',
    openPending ? 'resume_upload' : null,
    openPending ? 'operator' : null,
    openPending ? '2026-12-02 00:00:00' : null,
    openPending ? 'pending' : null,
    null
  );
  // A newer resolved case must not hide the older open one.
  insert.run(
    'case-resolved', 'pj_1', 6, 'failed', 'resolved', '2026-12-10 00:00:00',
    'resolved', 'journey.py sweep', '2026-12-10 00:01:00', 'handoff 6 confirmed ok', '2026-12-10 00:01:00'
  );
  return db;
}

function jobRow(): PodcastJobRow {
  return {
    job_id: 'pj_1',
    failed_step: 'step_11_audio',
    last_error: 'audio render timed out',
  } as PodcastJobRow;
}

test('an open case shows before a newer resolved one', () => {
  const db = buildDb(false);
  try {
    const snapshot = getRecoverySnapshot(db, jobRow());
    assert.equal(snapshot.caseId, 'case-open');
    assert.equal(snapshot.action, 'resume_upload');
  } finally {
    db.close();
  }
});

test('a pending action keeps the recovery button off', () => {
  const db = buildDb(true);
  try {
    const snapshot: RecoverySnapshot = getRecoverySnapshot(db, jobRow());
    assert.equal(snapshot.caseId, 'case-open');
    assert.equal(snapshot.lastAction?.result, 'pending');
    assert.equal(isRecoveryActionRunning(snapshot.lastAction), true);
    assert.equal(isRecoveryActionRunning({ action: 'resume_upload', by: 'op', at: '2026-12-02 00:00:00', result: null }), true);
    assert.equal(isRecoveryActionRunning({ action: 'resume_upload', by: 'op', at: '2026-12-02 00:00:00', result: '' }), true);
    assert.equal(isRecoveryActionRunning({ action: 'resume_upload', by: 'op', at: '2026-12-02 00:00:00', result: 'resumed' }), false);
    assert.equal(isRecoveryActionRunning(null), false);

    const html = renderToStaticMarkup(
      React.createElement(RecoveryPanel, { jobId: 'pj_1', recovery: snapshot })
    );
    assert.match(html, /<button[^>]*disabled=""[^>]*>/, 'the recovery button renders disabled while pending');
    assert.match(html, /Resume upload/);
    assert.match(html, /running/, 'the last action reads as running, not pending or unknown');
  } finally {
    db.close();
  }
});

test.after(() => {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
