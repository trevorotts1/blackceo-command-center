/**
 * F49/F50 shared list context (audit fix AFX-008 item 3).
 *
 * A searched or filtered episode returns the same product, show, delivery,
 * guest and audio facts as the normal episode list, through the one shared
 * decorator in queries.ts.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/podcast-search-context.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-afx8-search-'));
const DB_PATH = path.join(TMP_DIR, 'podcast-engine.db');
const STATE_DIR = path.join(TMP_DIR, 'state');
const JOB_ID = 'pj_afx8demo0001';
process.env.PODCAST_DB_PATH = DB_PATH;
process.env.PODCAST_CLIENT_ID = 'client-a';
process.env.PODCAST_ENGINE_STATE_DIR = STATE_DIR;
process.env.MC_API_TOKEN = 'afx8-operator-token';

function seed(): void {
  const db = new Database(DB_PATH);
  db.exec(`
    CREATE TABLE podcast_jobs (
      job_id TEXT PRIMARY KEY,
      client_id TEXT,
      location_id TEXT,
      contact_id TEXT,
      status TEXT,
      mode TEXT,
      style TEXT,
      show_name TEXT,
      host_name TEXT,
      episode_title TEXT,
      episode_description TEXT,
      submitter_first_name TEXT,
      submitter_last_name TEXT,
      submitter_email TEXT,
      submitter_phone TEXT,
      product TEXT,
      gate TEXT,
      queue_state TEXT,
      queued_at TEXT,
      updated_at TEXT,
      created_at TEXT,
      completed_at TEXT,
      publish_timestamp TEXT
    );
    CREATE TABLE podcast_speakers (
      speaker_id TEXT PRIMARY KEY,
      job_id TEXT,
      contact_id TEXT,
      speaker_index INTEGER,
      role TEXT,
      display_name TEXT,
      included INTEGER,
      answers_state TEXT,
      sample_state TEXT
    );
    CREATE TABLE podcast_deliveries (
      delivery_id TEXT PRIMARY KEY,
      job_id TEXT,
      contact_id TEXT,
      channel TEXT,
      state TEXT,
      at TEXT,
      checked_at TEXT
    );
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
  `);
  db.prepare(
    'INSERT INTO podcast_jobs (job_id, client_id, location_id, contact_id, status, mode, style, show_name, host_name, ' +
      'episode_title, episode_description, submitter_first_name, submitter_last_name, submitter_email, submitter_phone, ' +
      'product, gate, queue_state, updated_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    JOB_ID, 'client-a', 'loc-a', 'contact-1', 'producing_audio', 'interview_style_podcast', 'provocative',
    'Show A', 'Host', 'Demo Episode', 'Description', 'Pat', 'Guest', null, null,
    'duo', 'waiting_voice', 'none', '2026-12-01 00:00:00', '2026-12-01 00:00:00'
  );
  const insertSpeaker = db.prepare(
    'INSERT INTO podcast_speakers (speaker_id, job_id, contact_id, speaker_index, role, display_name, included, answers_state, sample_state) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insertSpeaker.run('sp_1', JOB_ID, 'contact-1', 1, 'guest', 'Guest One', 1, 'finished', 'ready');
  insertSpeaker.run('sp_2', JOB_ID, 'contact-2', 2, 'guest', 'Guest Two', 1, 'finished', 'uploaded');
  const insertDelivery = db.prepare(
    'INSERT INTO podcast_deliveries (delivery_id, job_id, contact_id, channel, state, at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insertDelivery.run('d_1', JOB_ID, 'contact-1', 'email', 'delivered', '2026-12-01T01:00:00Z', '2026-12-01T01:05:00Z');
  insertDelivery.run('d_2', JOB_ID, 'contact-2', 'sms', 'sent', '2026-12-01T01:00:00Z', '2026-12-01T01:05:00Z');
  db.close();

  const jobDir = path.join(STATE_DIR, 'jobs', JOB_ID);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(
    path.join(jobDir, 'destination.json'),
    JSON.stringify({
      status: 'ok',
      client_label: 'Verified Show',
      show_name: 'Show A',
      episode_title: 'Demo Episode',
      cover_path: '/tmp/cover.jpg',
      checked_at: '2026-12-01T02:00:00Z',
      channel_id: 'chan-1',
    })
  );
  fs.writeFileSync(
    path.join(jobDir, 'audio-progress.json'),
    JSON.stringify({ state: 'generating', turns_done: 2, turns_total: 5, last_progress: '2026-12-01T03:00:00Z' })
  );
}

const AUTHORIZATION = ['Bear', 'er afx8-operator-token'].join('');

async function getJson(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new NextRequest(url, { headers: { authorization: AUTHORIZATION } });
  const jobsRoute = await import('../../src/app/api/podcast/jobs/route');
  const searchRoute = await import('../../src/app/api/podcast/search/route');
  const handler = url.includes('/search') ? searchRoute.GET : jobsRoute.GET;
  const res = handler(req);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('searched and filtered episodes carry the same facts as the normal list', async () => {
  seed();
  const list = await getJson('http://localhost/api/podcast/jobs?limit=100');
  const search = await getJson('http://localhost/api/podcast/search?limit=100&mode=interview_style_podcast');
  assert.equal(list.status, 200);
  assert.equal(search.status, 200);
  const listJobs = list.body.jobs as Array<Record<string, unknown>>;
  const searchJobs = search.body.jobs as Array<Record<string, unknown>>;
  assert.equal(listJobs.length, 1);
  assert.equal(searchJobs.length, 1);
  assert.deepEqual(searchJobs[0], listJobs[0], 'search row equals the normal list row');

  const job = searchJobs[0] as {
    product: string;
    gate: string;
    destination: { status: string; clientLabel: string | null };
    guests: Array<{ displayName: string | null; sampleState: string }>;
    audioProgress: { state: string; turnsDone: number | null; turnsTotal: number | null } | null;
    delivery: { status: string; guestsTotal: number | null; guestsReached: number | null };
  };
  assert.equal(job.product, 'duo');
  assert.equal(job.gate, 'waiting_voice');
  assert.equal(job.destination.status, 'ok');
  assert.equal(job.destination.clientLabel, 'Verified Show');
  assert.equal(job.guests.length, 2);
  assert.equal(job.guests[1].sampleState, 'uploaded');
  assert.equal(job.audioProgress?.state, 'generating');
  assert.equal(job.audioProgress?.turnsDone, 2);
  assert.equal(job.delivery.status, 'known');
  assert.equal(job.delivery.guestsTotal, 2);
  assert.equal(job.delivery.guestsReached, 1);
});

test.after(() => {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
