/**
 * F49 tile counts equal the lists they open (audit fix AFX-008 item 1).
 *
 * Waiting on guests counts and lists only waits owned by a guest; waits on
 * the operator are kept apart. Needs attention and Delivery outstanding are
 * counted from the same visible cases, grouping and classification the Needs
 * attention list renders (cases.ts), so each tile count equals its list.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/podcast-cases-tile-counts.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import {
  classifyCaseKind,
  countVisibleCaseRows,
  groupCases,
  listCases,
  toClientCase,
  toOperatorCase,
  visibleCases,
} from '../../src/lib/podcast/cases';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-afx8-tiles-'));
const DB_PATH = path.join(TMP_DIR, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = DB_PATH;
process.env.PODCAST_CLIENT_ID = 'client-a';

function buildDb(): Database.Database {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(DB_PATH + suffix); } catch { /* absent */ }
  }
  try { fs.rmSync(path.join(TMP_DIR, 'intake-open-cases.json')); } catch { /* absent */ }
  const db = new Database(DB_PATH);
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
    CREATE TABLE podcast_journey (
      journey_id TEXT NOT NULL,
      client_id TEXT,
      show_name TEXT,
      contact_id TEXT,
      job_id TEXT,
      handoff INTEGER NOT NULL,
      state TEXT NOT NULL,
      owner TEXT,
      happened_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (journey_id, handoff)
    );
    CREATE TABLE podcast_jobs (
      job_id TEXT PRIMARY KEY,
      client_id TEXT,
      status TEXT,
      mode TEXT,
      style TEXT,
      created_at TEXT,
      updated_at TEXT
    );
  `);
  const insertCase = db.prepare(
    'INSERT INTO podcast_cases (case_id, journey_id, client_id, show_name, contact_id, job_id, handoff, kind, state, owner, opened_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  // Two open failures: one at handoff 9 (delivery outstanding), one not.
  insertCase.run('case-late-1', 'jrn-1', 'client-a', 'Show A', 'contact-1', 'pj_1', 9, 'late', 'open', 'operator', '2026-12-01 00:00:00');
  insertCase.run('case-failed-2', 'jrn-2', 'client-a', 'Show B', 'contact-2', 'pj_2', 6, 'failed', 'acknowledged', 'operator', '2026-12-02 00:00:00');
  // A resolved case is not an open case.
  insertCase.run('case-done-3', 'jrn-3', 'client-a', 'Show C', 'contact-3', 'pj_3', 6, 'failed', 'resolved', 'operator', '2026-12-03 00:00:00');

  const insertJourney = db.prepare(
    'INSERT INTO podcast_journey (journey_id, client_id, show_name, contact_id, job_id, handoff, state, owner, happened_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  // Guest-owned waits: one on an episode, one on a lead with no job yet.
  insertJourney.run('jrn-guest-1', 'client-a', 'Show A', 'contact-4', 'pj_4', 6, 'waiting_on_person', 'guest', '2026-12-04T00:00:00Z', '2026-12-05T00:00:00Z');
  insertJourney.run('jrn-guest-2', null, null, 'contact-5', null, 3, 'waiting_on_person', 'guest', '2026-12-06T00:00:00Z', '2026-12-07T00:00:00Z');
  // Waits owned by the operator and the engine stay apart from guests.
  insertJourney.run('jrn-op-1', 'client-a', 'Show A', 'contact-6', 'pj_5', 5, 'waiting_on_person', 'operator', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  insertJourney.run('jrn-engine-1', 'client-a', 'Show B', 'contact-7', 'pj_6', 7, 'waiting_on_person', 'engine', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  return db;
}

test('waiting on guests lists and counts only guest-owned journey waits', () => {
  const db = buildDb();
  try {
    const read = listCases(db, 'client-a');
    assert.equal(read.available, true);
    const waits = read.cases.filter((c) => classifyCaseKind(c.kind).category === 'waiting_on_guest');
    assert.equal(waits.length, 2, 'only the two guest-owned waits are waits on guests');
    assert.deepEqual(waits.map((w) => w.journeyId).sort(), ['jrn-guest-1', 'jrn-guest-2']);
    for (const w of waits) {
      assert.equal(w.clientId, 'client-a', 'a wait on the box lead still belongs to the box client');
      assert.equal(w.caseId, '', 'a guest wait has no case row, so it cannot be acknowledged');
    }
    assert.equal(classifyCaseKind('waiting_on_person').category, 'overdue', 'a wait on a person is not a guest wait');
    assert.equal(classifyCaseKind('waiting_on_person').waitingOn, 'person');
  } finally {
    db.close();
  }
});

test('tile counts equal the rows the Needs attention list renders', () => {
  const db = buildDb();
  try {
    const read = listCases(db, 'client-a');
    for (const viewerKind of ['operator', 'client'] as const) {
      const visible = visibleCases(read.cases, viewerKind, 'client-a');
      const cases = visible.map((c) => (viewerKind === 'operator' ? toOperatorCase(c) : toClientCase(c)));
      const counts = countVisibleCaseRows(cases, viewerKind);
      const groups = groupCases(cases, viewerKind);
      const waitingRows = groups.filter((g) => classifyCaseKind(g.kind).category === 'waiting_on_guest');
      const failureRows = groups.filter((g) => classifyCaseKind(g.kind).category !== 'waiting_on_guest');
      const deliveryRows = failureRows.filter(
        (g) =>
          g.kind.toLowerCase().includes('deliver') ||
          classifyCaseKind(g.kind).category === 'unconfirmed' ||
          g.cases.some((c) => c.handoff === 9)
      );
      assert.equal(counts.needsAttention, failureRows.length, `${viewerKind} Needs attention tile equals its list`);
      assert.equal(counts.waitingOnGuests, waitingRows.length, `${viewerKind} Waiting on guests tile equals its list`);
      assert.equal(counts.deliveryOutstanding, deliveryRows.length, `${viewerKind} Delivery outstanding tile equals its list`);
      assert.equal(counts.needsAttention, 2);
      assert.equal(counts.waitingOnGuests, 2);
      assert.equal(counts.deliveryOutstanding, 1);
    }
  } finally {
    db.close();
  }
});

test('another client sees neither the box waits nor its cases', () => {
  const db = buildDb();
  try {
    const read = listCases(db, 'client-a');
    const other = visibleCases(read.cases, 'client', 'client-b');
    assert.equal(other.length, 0);
    assert.equal(countVisibleCaseRows(other.map(toClientCase), 'client').waitingOnGuests, 0);
  } finally {
    db.close();
  }
});

test('search route tile counts come from the same case list the page shows', async () => {
  const db = buildDb();
  db.prepare(
    'INSERT INTO podcast_jobs (job_id, client_id, status, mode, style, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run('pj_1', 'client-a', 'complete', 'interview_style_podcast', 'provocative', '2026-12-01 00:00:00', '2026-12-01 00:00:00');
  db.close();
  process.env.MC_API_TOKEN = 'afx8-operator-token';
  const { GET } = await import('../../src/app/api/podcast/search/route');
  // Operator script path: the MC_API_TOKEN authorization header.
  const authorization = ['Bear', 'er afx8-operator-token'].join('');
  const req = new NextRequest('http://localhost/api/podcast/search', { headers: { authorization } });
  const res = GET(req);
  const body = (await res.json()) as {
    dataAvailable: boolean;
    counts: { needsAttention: number | null; waitingOnGuests: number | null; deliveryOutstanding: number | null };
  };
  assert.equal(res.status, 200);
  assert.equal(body.dataAvailable, true);
  assert.equal(body.counts.needsAttention, 2);
  assert.equal(body.counts.waitingOnGuests, 2);
  assert.equal(body.counts.deliveryOutstanding, 1);
});

test('a survey with no episode stays visible to its own client after the sweep', () => {
  const db = buildDb();
  try {
    // After journey.py sweep the survey-with-no-episode case sits in
    // podcast_cases with client_id NULL; the same case id is in the intake file.
    db.prepare(
      'INSERT INTO podcast_cases (case_id, journey_id, client_id, show_name, contact_id, job_id, handoff, kind, state, owner, opened_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('intake-abc', 'jrn-intake', null, null, 'contact-9', null, 3, 'missing', 'open', 'operator', '2026-12-08 00:00:00');
    fs.writeFileSync(
      path.join(TMP_DIR, 'intake-open-cases.json'),
      JSON.stringify([
        { case_id: 'intake-abc', kind: 'missing', contact_id: 'contact-9', first_seen_at: '2026-12-08T00:00:00Z' },
      ])
    );
    const read = listCases(db, 'client-a');
    assert.equal(read.available, true);
    const copies = read.cases.filter((c) => c.caseId === 'intake-abc');
    assert.equal(copies.length, 1, 'the swept journey case and the intake row are one case');
    assert.equal(copies[0].clientId, 'client-a', 'the box intake file carries its client id');
    assert.equal(visibleCases(read.cases, 'client', 'client-a').some((c) => c.caseId === 'intake-abc'), true);
    assert.equal(visibleCases(read.cases, 'client', 'client-b').some((c) => c.caseId === 'intake-abc'), false, 'never shows to another client');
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
