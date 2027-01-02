/**
 * AFX-011 fix 10 (F24 step 13): voice uploads accept only an interview link,
 * and the clip is written through a temporary file renamed into place so the
 * earlier good take survives a failed write.
 *
 * Runner: node --import tsx --test tests/unit/afx011-voice-upload-guard.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-AFX-011-upload-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
const eventsDir = path.join(laneDir, 'events');
process.env.PODCAST_DB_PATH = dbPath;
process.env.HOME = laneDir;
process.env.GUEST_SESSION_SECRET = 'test-guest-session-secret-afx011-upload-0123456789';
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
const inv = db.prepare(
  'INSERT INTO podcast_invitations (invitation_id, job_id, contact_id, show_name, product, purpose, token_hash, token_expires_at, state, question_set_version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
);
inv.run('inv_interview_upload', 'job_up', 'contact_up', 'Test Show', 'duo', 'interview', 'h_int', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
inv.run('inv_progress_upload', 'job_up', 'contact_up', 'Test Show', 'duo', 'progress', 'h_prog', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
db.close();

const voiceDir = path.join(laneDir, 'guest-voice-tmp', 'inv_interview_upload');

function eventFiles(): string[] {
  try {
    return fs.readdirSync(eventsDir).sort();
  } catch {
    return [];
  }
}

async function postVoice(invitationId: string, bytes: Buffer, mime: string, name: string) {
  const route = await import('../../src/app/api/guest/voice/route');
  const session = await import('../../src/lib/guest/session');
  const signed = session.signGuestSession(invitationId);
  assert.ok(signed, 'the test session secret must sign');
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(bytes)], { type: mime }), name);
  form.append('consent', 'yes');
  const req = new NextRequest('http://localhost/api/guest/voice', {
    method: 'POST',
    headers: { cookie: `${session.GUEST_API_SESSION_COOKIE}=${signed}` },
    body: form,
  });
  return route.POST(req);
}

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('a progress link never uploads a voice sample', async () => {
  const res = await postVoice('inv_progress_upload', Buffer.from('not-allowed'), 'audio/webm', 'voice.webm');
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'forbidden');
  assert.equal(fs.existsSync(path.join(laneDir, 'guest-voice-tmp', 'inv_progress_upload')), false);
  assert.equal(eventFiles().length, 0);
});

test('an interview link saves the clip and meta through rename, mode 600, and sends voice_uploaded', async () => {
  const bytes = Buffer.from('first-take-bytes');
  const res = await postVoice('inv_interview_upload', bytes, 'audio/webm', 'voice.webm');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, state: 'uploaded' });

  const entries = fs.readdirSync(voiceDir).sort();
  assert.deepEqual(entries, ['meta.json', 'voice.webm'], 'no temporary file is left behind');
  assert.equal(fs.statSync(path.join(voiceDir, 'voice.webm')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(voiceDir, 'meta.json')).mode & 0o777, 0o600);
  assert.deepEqual(fs.readFileSync(path.join(voiceDir, 'voice.webm')), bytes);

  const meta = JSON.parse(fs.readFileSync(path.join(voiceDir, 'meta.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(meta.file, 'voice.webm');
  assert.equal(meta.invitation_id, 'inv_interview_upload');
  assert.equal(meta.consented, true);
  assert.equal(meta.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(meta.bytes, bytes.length);

  const events = eventFiles();
  assert.equal(events.length, 1);
  const event = JSON.parse(fs.readFileSync(path.join(eventsDir, events[0]), 'utf8')) as Record<string, unknown>;
  assert.equal(event.event, 'voice_uploaded');
  assert.equal(event.invitation_id, 'inv_interview_upload');
});

test('a retry under another extension replaces the earlier take only after the new one lands', async () => {
  const ogg = Buffer.from('second-take-ogg');
  const res = await postVoice('inv_interview_upload', ogg, 'audio/ogg', 'voice.ogg');
  assert.equal(res.status, 200);

  const entries = fs.readdirSync(voiceDir).sort();
  assert.deepEqual(entries, ['meta.json', 'voice.ogg']);
  assert.deepEqual(fs.readFileSync(path.join(voiceDir, 'voice.ogg')), ogg);
  const meta = JSON.parse(fs.readFileSync(path.join(voiceDir, 'meta.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(meta.file, 'voice.ogg');
  assert.equal(meta.sha256, crypto.createHash('sha256').update(ogg).digest('hex'));
});

test('a failed write keeps the earlier good take and leaves no temporary file behind', async () => {
  const goodClip = fs.readFileSync(path.join(voiceDir, 'voice.ogg'));
  const goodMeta = fs.readFileSync(path.join(voiceDir, 'meta.json'), 'utf8');
  const eventsBefore = eventFiles().length;

  // Pin Date.now so the temporary name is known, then occupy it so the
  // exclusive temp write fails before any rename can happen.
  const fixedNow = 1700000000000;
  const realNow = Date.now;
  Date.now = () => fixedNow;
  const blocker = path.join(voiceDir, `.voice.ogg.${process.pid}.${fixedNow}.tmp`);
  fs.writeFileSync(blocker, 'blocker', { mode: 0o600 });
  let res: Awaited<ReturnType<typeof postVoice>>;
  try {
    res = await postVoice('inv_interview_upload', Buffer.from('third-take'), 'audio/ogg', 'voice.ogg');
  } finally {
    Date.now = realNow;
  }
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'save_failed');

  assert.deepEqual(fs.readFileSync(path.join(voiceDir, 'voice.ogg')), goodClip, 'the earlier good clip is untouched');
  assert.equal(fs.readFileSync(path.join(voiceDir, 'meta.json'), 'utf8'), goodMeta, 'the earlier meta is untouched');
  assert.equal(fs.existsSync(blocker), false, 'the temporary file is cleaned up');
  assert.deepEqual(fs.readdirSync(voiceDir).sort(), ['meta.json', 'voice.ogg']);
  assert.equal(eventFiles().length, eventsBefore, 'a failed save sends no event');
});

test('the route writes a temporary file and renames it into place', () => {
  const source = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'api', 'guest', 'voice', 'route.ts'),
    'utf8',
  );
  assert.match(source, /if \(invitation\.purpose !== 'interview'\) return json\(\{ ok: false, error: 'forbidden' \}, 403\)/);
  assert.match(source, /fs\.writeFileSync\(tmpClip, bytes, \{ mode: 0o600, flag: 'wx' \}\)/);
  assert.match(source, /fs\.renameSync\(tmpClip, clipPath\)/);
  assert.match(source, /fs\.renameSync\(tmpMeta, metaPath\)/);
});
