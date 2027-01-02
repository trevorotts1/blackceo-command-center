/**
 * AFX-002 fix 2 (F57 joins F30/F52): the drop-off report counts saved answers
 * from podcast_speakers.answers_state, read only, when it is saved or
 * finished, without counting one guest twice.
 *
 * Runs with the repo's standard unit runner:
 *   node --import tsx --test tests/unit/afx002-dropoff-saved-answers.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-afx002-drop-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = dbPath;
process.env.PODCAST_CLIENT_ID = 'client-afx002';
process.env.MC_API_TOKEN = 'test-mc-token-afx002';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';

const db = new Database(dbPath);
db.exec(`
  CREATE TABLE podcast_journey (
    journey_id TEXT NOT NULL,
    client_id TEXT,
    show_name TEXT,
    contact_id TEXT,
    submission_ref TEXT,
    invitation_id TEXT,
    job_id TEXT,
    handoff INTEGER NOT NULL,
    state TEXT,
    evidence TEXT,
    happened_at TEXT,
    expected_next TEXT,
    deadline_at TEXT,
    owner TEXT,
    updated_at TEXT,
    PRIMARY KEY (journey_id, handoff)
  );
  CREATE TABLE podcast_jobs (
    job_id TEXT PRIMARY KEY,
    client_id TEXT,
    product TEXT,
    created_at TEXT
  );
  CREATE TABLE podcast_speakers (
    speaker_id TEXT PRIMARY KEY,
    job_id TEXT,
    contact_id TEXT,
    speaker_index INTEGER,
    role TEXT,
    display_name TEXT,
    answers_state TEXT,
    sample_state TEXT,
    included INTEGER
  );
`);

const insertJob = db.prepare('INSERT INTO podcast_jobs (job_id, client_id, product, created_at) VALUES (?,?,?,?)');
for (const [jobId, product] of [
  ['job_a', 'duo'],
  ['job_b', 'duo'],
  ['job_c', 'duo'],
  ['job_d', 'roundtable'],
  ['job_e', 'basic'],
  ['job_f', 'duo'],
  ['job_g', 'duo'],
] as const) {
  insertJob.run(jobId, 'client-afx002', product, '2027-01-01 00:00:00');
}

const insertJourney = db.prepare(
  'INSERT INTO podcast_journey (journey_id, client_id, job_id, contact_id, handoff, state, evidence, updated_at) VALUES (?,?,?,?,?,?,?,?)'
);
function journey(journeyId: string, jobId: string, contactId: string, evidence = '{"proof":"job_row"}') {
  insertJourney.run(journeyId, 'client-afx002', jobId, contactId, 4, 'ok', evidence, '2027-01-01 00:00:00');
}
journey('jrn-a', 'job_a', 'contact_a');
journey('jrn-b', 'job_b', 'contact_b');
journey('jrn-c', 'job_c', 'contact_c');
journey('jrn-d', 'job_d', 'host_d');
journey('jrn-e1', 'job_e', 'guest_e1');
journey('jrn-e2', 'job_e', 'guest_e2');
journey('jrn-f', 'job_f', 'contact_f', '{"proof":"answers_saved"}');
journey('jrn-g', 'job_g', 'host_g');

const insertSpeaker = db.prepare(
  'INSERT INTO podcast_speakers (speaker_id, job_id, contact_id, speaker_index, role, answers_state, sample_state, included) VALUES (?,?,?,?,?,?,?,?)'
);
function speaker(speakerId: string, jobId: string, contactId: string, role: string, answersState: string) {
  insertSpeaker.run(speakerId, jobId, contactId, 0, role, answersState, 'none', 1);
}
speaker('sp1', 'job_a', 'contact_a', 'guest', 'saved');
speaker('sp2', 'job_b', 'contact_b', 'guest', 'none');
speaker('sp3', 'job_c', 'contact_c', 'guest', 'finished');
// Two saved Roundtable guests on one job: the one journey counts once.
speaker('sp4', 'job_d', 'guest_d1', 'guest', 'saved');
speaker('sp5', 'job_d', 'guest_d2', 'guest', 'saved');
// Two guests on one job, only guest_e1 saved: guest_e1 is not counted on guest_e2's journey.
speaker('sp6', 'job_e', 'guest_e1', 'guest', 'saved');
speaker('sp7', 'job_e', 'guest_e2', 'guest', 'none');
// A host speaker row is never a guest answer.
speaker('sp8', 'job_g', 'host_g', 'host', 'saved');
db.close();

async function callRoute(withToken: boolean) {
  const mod = await import('../../src/app/api/podcast/dropoff/route');
  const req = new NextRequest('http://localhost/api/podcast/dropoff', {
    headers: withToken ? { authorization: `Bearer ${process.env.MC_API_TOKEN}` } : {},
  });
  return mod.GET(req);
}

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('drop-off report counts saved answers from podcast_speakers.answers_state once per guest', async () => {
  const res = await callRoute(true);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.dataAvailable, true);
  assert.equal(body.journeys, 8);

  const byProduct: Record<string, { journeys: number; savedAnswers: number }> = {};
  for (const g of body.byProduct) {
    byProduct[g.key] = { journeys: g.steps.starts.count, savedAnswers: g.steps.savedAnswers.count };
  }

  // duo: jrn-a saved, jrn-b no, jrn-c finished, jrn-f via journey evidence, jrn-g host only no.
  assert.deepEqual(byProduct.duo, { journeys: 5, savedAnswers: 3 });
  // roundtable: two saved guests on the one journey still count once.
  assert.deepEqual(byProduct.roundtable, { journeys: 1, savedAnswers: 1 });
  // basic: guest_e1 saved only; guest_e2's journey does not borrow that saved row.
  assert.deepEqual(byProduct.basic, { journeys: 2, savedAnswers: 1 });
});

test('drop-off report still refuses anyone who is not an operator', async () => {
  const res = await callRoute(false);
  assert.equal(res.status, 401);
});
