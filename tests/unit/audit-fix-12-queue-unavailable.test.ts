/**
 * Audit fix 12 (2): the publishing queue says its data is not available when
 * the podcast database is missing or cannot be read, instead of showing an
 * empty queue.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/audit-fix-12-queue-unavailable.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'operator-AFX-012-queue-'));
const DB_PATH = path.join(TMP_DIR, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = DB_PATH;
process.env.PODCAST_CLIENT_ID = 'client-a';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
const OLD_MC_TOKEN = process.env.MC_API_TOKEN;
process.env.MC_API_TOKEN = 'test-mc-token-audit-fix-12';

const ROUTE_MODULE = '../../src/app/api/podcast/queue/route';

function operatorRequest(): NextRequest {
  return new NextRequest('http://localhost/api/podcast/queue', {
    headers: { authorization: `Bearer ${process.env.MC_API_TOKEN}` },
  });
}

function createQueueDb(): Database.Database {
  const db = new Database(DB_PATH);
  db.exec(`
    CREATE TABLE podcast_jobs (
      job_id TEXT PRIMARY KEY,
      client_id TEXT,
      status TEXT,
      mode TEXT,
      style TEXT,
      submitter_first_name TEXT,
      submitter_last_name TEXT,
      episode_title TEXT,
      queue_state TEXT,
      queued_at TEXT,
      aged_out_at TEXT,
      created_at TEXT,
      queued_service TEXT,
      queue_deadline TEXT,
      resume_stage TEXT
    );
    CREATE TABLE podcast_job_payloads (job_id TEXT PRIMARY KEY);
  `);
  const insert = db.prepare(
    'INSERT INTO podcast_jobs (job_id, client_id, status, mode, style, submitter_first_name, submitter_last_name, ' +
      'episode_title, queue_state, queued_at, aged_out_at, created_at, queued_service, queue_deadline, resume_stage) ' +
      'VALUES (@jobId, @clientId, @status, @mode, @style, @first, @last, @title, @queueState, @queuedAt, @agedOutAt, ' +
      '@createdAt, @service, @deadline, @resumeStage)'
  );
  insert.run({
    jobId: 'pj_held1',
    clientId: 'client-a',
    status: 'queued_credit_out',
    mode: 'interview',
    style: 'conversational',
    first: 'Test',
    last: 'Guest',
    title: 'Held episode',
    queueState: 'held',
    queuedAt: '2027-01-01 10:00:00',
    agedOutAt: null,
    createdAt: '2027-01-01 09:00:00',
    service: 'elevenlabs',
    deadline: '2027-02-01 10:00:00',
    resumeStage: 'producing_audio',
  });
  insert.run({
    jobId: 'pj_active1',
    clientId: 'client-a',
    status: 'producing_audio',
    mode: 'interview',
    style: 'conversational',
    first: 'Test',
    last: 'Guest',
    title: 'Active episode',
    queueState: null,
    queuedAt: null,
    agedOutAt: null,
    createdAt: '2027-01-01 09:00:00',
    service: null,
    deadline: null,
    resumeStage: null,
  });
  return db;
}

test('queue says data is not available when the podcast database is missing', async () => {
  const mod = await import(ROUTE_MODULE);
  const res = await mod.GET(operatorRequest());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.dataAvailable, false);
  assert.deepEqual(body.held, []);
  assert.deepEqual(body.agedOut, []);
});

test('queue returns dataAvailable true and the held rows when the database reads', async () => {
  const db = createQueueDb();
  try {
    const mod = await import(ROUTE_MODULE);
    const res = await mod.GET(operatorRequest());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dataAvailable, true);
    assert.equal(body.held.length, 1);
    assert.equal(body.held[0].jobId, 'pj_held1');
    assert.equal(body.held[0].queueState, 'held');
  } finally {
    db.close();
  }
});

test('queue says data is not available when the episode tables cannot be read', async () => {
  const db = new Database(DB_PATH);
  try {
    db.exec('DROP TABLE podcast_jobs');
  } finally {
    db.close();
  }
  const mod = await import(ROUTE_MODULE);
  const res = await mod.GET(operatorRequest());
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.dataAvailable, false);
  assert.deepEqual(body.held, []);
});

test('queue unauthorized answers still carry dataAvailable false', async () => {
  delete process.env.MC_API_TOKEN;
  try {
    const mod = await import(ROUTE_MODULE);
    const res = await mod.GET(new NextRequest('http://localhost/api/podcast/queue'));
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.dataAvailable, false);
  } finally {
    if (OLD_MC_TOKEN === undefined) delete process.env.MC_API_TOKEN;
    else process.env.MC_API_TOKEN = OLD_MC_TOKEN;
  }
});

test('QueueView shows the unavailable state instead of the empty queue', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'podcast', 'QueueView.tsx'), 'utf8');
  assert.ok(src.includes('dataAvailable?: boolean'), 'response type carries dataAvailable');
  assert.ok(src.includes('data.dataAvailable === false'), 'view branches on dataAvailable false');
  assert.ok(src.includes('Queue data is not available.'), 'view says the data is not available');
  const unavailableAt = src.indexOf('data.dataAvailable === false');
  const emptyAt = src.indexOf('Nothing is on hold right now.');
  assert.ok(unavailableAt !== -1 && emptyAt !== -1 && unavailableAt < emptyAt, 'unavailable check comes before the empty copy');
});

test.after(() => {
  if (OLD_MC_TOKEN === undefined) delete process.env.MC_API_TOKEN;
  else process.env.MC_API_TOKEN = OLD_MC_TOKEN;
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
