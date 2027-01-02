/**
 * AFX-002 fix 3 (F24/F52 join the engine): when a guest's phone refuses the
 * microphone on the voice page or an answer screen the app sends mic_refused,
 * the same way answers_saved is sent: through the guest answers door with the
 * identity fields from the guest session plus screen ('voice' or 'answer').
 * A malformed event is refused, an unsigned or non-interview session is
 * refused, and the invitation row is never changed.
 *
 * Runs with the repo's standard unit runner:
 *   node --import tsx --test tests/unit/afx002-guest-mic-refused.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-afx002-mic-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
const eventsDir = path.join(laneDir, 'events');
process.env.PODCAST_DB_PATH = dbPath;
process.env.HOME = laneDir;
process.env.GUEST_SESSION_SECRET = 'test-guest-session-secret-afx002-0123456789';
process.env.OPENCLAW_GATEWAY_URL = 'not-a-valid-url';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';

const db = new Database(dbPath);
db.exec(`
  CREATE TABLE podcast_invitations (
    invitation_id TEXT PRIMARY KEY,
    job_id TEXT,
    contact_id TEXT,
    show_name TEXT,
    product TEXT,
    purpose TEXT,
    token_hash TEXT,
    token_expires_at TEXT,
    state TEXT,
    question_set_version TEXT,
    created_at TEXT,
    updated_at TEXT
  )
`);
const insertInvitation = db.prepare(
  'INSERT INTO podcast_invitations (invitation_id, job_id, contact_id, show_name, product, purpose, token_hash, token_expires_at, state, question_set_version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
);
insertInvitation.run(
  'inv_interview_1', 'job_mic', 'contact_mic', 'Test Show', 'duo', 'interview',
  'hash_interview_1', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00'
);
insertInvitation.run(
  'inv_progress_1', 'job_mic', 'contact_mic', 'Test Show', 'duo', 'progress',
  'hash_progress_1', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00'
);
db.close();

function eventFiles(): string[] {
  try {
    return fs.readdirSync(eventsDir).sort();
  } catch {
    return [];
  }
}

function lastEvent(): Record<string, unknown> {
  const files = eventFiles();
  assert.ok(files.length > 0, 'an event file must exist');
  return JSON.parse(fs.readFileSync(path.join(eventsDir, files[files.length - 1]), 'utf8')) as Record<
    string,
    unknown
  >;
}

async function postAnswers(body: unknown, invitationId: string | null) {
  const route = await import('../../src/app/api/guest/answers/route');
  const session = await import('../../src/lib/guest/session');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (invitationId) {
    const signed = session.signGuestSession(invitationId);
    assert.ok(signed, 'the test session secret must sign');
    headers.cookie = `${session.GUEST_API_SESSION_COOKIE}=${signed}`;
  }
  const req = new NextRequest('http://localhost/api/guest/answers', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return route.POST(req);
}

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('voice page refusal sends mic_refused with the guest identity and screen voice', async () => {
  const res = await postAnswers({ action: 'mic_refused', screen: 'voice' }, 'inv_interview_1');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  assert.equal(eventFiles().length, 1);
  const record = lastEvent();
  assert.equal(record.source, 'podcast-event');
  assert.equal(record.event, 'mic_refused');
  assert.match(String(record.event_id), /^ge_/);
  assert.equal(record.job_id, 'job_mic');
  assert.equal(record.contact_id, 'contact_mic');
  assert.equal(record.invitation_id, 'inv_interview_1');
  assert.deepEqual(record.data, { screen: 'voice' });
});

test('answer screen refusal sends mic_refused with screen answer', async () => {
  const res = await postAnswers({ action: 'mic_refused', screen: 'answer' }, 'inv_interview_1');
  assert.equal(res.status, 200);
  assert.equal(eventFiles().length, 2);
  assert.deepEqual(lastEvent().data, { screen: 'answer' });
  assert.equal(lastEvent().event, 'mic_refused');
});

test('a malformed screen, missing session and non-interview session are refused and send nothing', async () => {
  const before = eventFiles().length;

  const badScreen = await postAnswers({ action: 'mic_refused', screen: 'clip' }, 'inv_interview_1');
  assert.equal(badScreen.status, 400);

  const noScreen = await postAnswers({ action: 'mic_refused' }, 'inv_interview_1');
  assert.equal(noScreen.status, 400);

  const missingSession = await postAnswers({ action: 'mic_refused', screen: 'voice' }, null);
  assert.equal(missingSession.status, 401);

  const progress = await postAnswers({ action: 'mic_refused', screen: 'voice' }, 'inv_progress_1');
  assert.equal(progress.status, 403);

  assert.equal(eventFiles().length, before, 'refused calls write no event');
});

test('the invitation row and episode state are never changed by a refusal event', async () => {
  const w = new Database(dbPath, { readonly: true });
  const row = w.prepare('SELECT state FROM podcast_invitations WHERE invitation_id = ?').get('inv_interview_1') as
    | { state: string }
    | undefined;
  w.close();
  assert.equal(row?.state, 'opened');
});
