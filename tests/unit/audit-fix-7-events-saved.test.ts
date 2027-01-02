/**
 * Audit fix 7 (1): a guest event that could not be saved must never show as
 * received. sendEvent rejects when the event file cannot be written, so the
 * guest routes refuse the request (Delete my voice, Send it again, voice
 * upload) instead of returning a receipt.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-7-events-saved.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-007-events-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_VOICE_RULES_PATH = path.join(SANDBOX, 'no-rules.json');
process.env.GUEST_SESSION_SECRET = 'cc-AFX-007-test-session-secret-0123456789';
delete process.env.OPENCLAW_GATEWAY_URL;
delete process.env.PODCAST_INTAKE_HOOK_SECRET;

const EVENTS_DIR = path.join(SANDBOX, 'events');
const RAW_TOKEN = 'tok_auditfix7_delete_voice_0001';
const INVITATION_ID = 'inv_auditfix7_01';
const JOB_ID = 'job_auditfix7_01';
const CONTACT_ID = 'contact_auditfix7_01';

function future(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

function buildDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE podcast_invitations (
      invitation_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, show_name TEXT, product TEXT,
      purpose TEXT, token_hash TEXT, token_expires_at TEXT, state TEXT,
      question_set_version TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE podcast_speakers (
      speaker_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, role TEXT, speaker_index INTEGER,
      sample_id TEXT, answers_state TEXT, sample_state TEXT
    );
    CREATE TABLE podcast_voice_samples (
      sample_id TEXT PRIMARY KEY, contact_id TEXT, state TEXT, expires_at TEXT,
      delete_due_at TEXT, deleted_at TEXT, uploaded_at TEXT
    );
  `);
  db.prepare(
    'INSERT INTO podcast_invitations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    INVITATION_ID,
    JOB_ID,
    CONTACT_ID,
    'Test Show',
    'duo',
    'interview',
    createHash('sha256').update(RAW_TOKEN, 'utf8').digest('hex'),
    future(24),
    'opened',
    null,
    future(-1),
    future(-1),
  );
  db.prepare('INSERT INTO podcast_speakers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'spk_auditfix7_01',
    JOB_ID,
    CONTACT_ID,
    'guest',
    0,
    'smp_auditfix7_01',
    'none',
    'uploaded',
  );
  db.prepare('INSERT INTO podcast_voice_samples VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'smp_auditfix7_01',
    CONTACT_ID,
    'stored',
    future(24 * 14),
    null,
    null,
    future(-1),
  );
  db.close();
}

function blockEventsDir(): void {
  fs.rmSync(EVENTS_DIR, { recursive: true, force: true });
  fs.writeFileSync(EVENTS_DIR, 'a file where the events folder should be');
}

function unblockEventsDir(): void {
  fs.rmSync(EVENTS_DIR, { recursive: true, force: true });
}

function savedEvents(): Array<Record<string, unknown>> {
  if (!fs.existsSync(EVENTS_DIR)) return [];
  return fs
    .readdirSync(EVENTS_DIR)
    .filter((name) => name.startsWith('ge_') && name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(EVENTS_DIR, name), 'utf8')) as Record<string, unknown>);
}

buildDb(process.env.PODCAST_DB_PATH as string);

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('guest events are saved before they count as received', () => {
  it('sendEvent rejects when the event file cannot be saved', async () => {
    blockEventsDir();
    const { sendEvent } = await import('../../src/lib/guest/events');
    await assert.rejects(
      () => sendEvent('voice_delete_requested', { invitation_id: INVITATION_ID, contact_id: CONTACT_ID }),
      /could not be saved/,
    );
    unblockEventsDir();
  });

  it('Delete my voice returns a refusal, not a receipt, when the request cannot be saved', async () => {
    blockEventsDir();
    const { POST } = await import('../../src/app/api/guest/delete-voice/route');
    const { NextRequest } = await import('next/server');
    const req = new NextRequest('http://localhost/api/guest/delete-voice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: RAW_TOKEN }),
    });
    const res = await POST(req);
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error?: string; dueAt?: unknown };
    assert.equal(body.dueAt, undefined);
    assert.match(String(body.error), /try again/);
    unblockEventsDir();
  });

  it('Delete my voice returns a receipt only after the event file is saved', async () => {
    unblockEventsDir();
    const { POST } = await import('../../src/app/api/guest/delete-voice/route');
    const { NextRequest } = await import('next/server');
    const req = new NextRequest('http://localhost/api/guest/delete-voice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: RAW_TOKEN }),
    });
    const res = await POST(req);
    assert.equal(res.status, 200);
    const receipt = (await res.json()) as { dueAt?: string };
    assert.ok(receipt.dueAt);
    const events = savedEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'voice_delete_requested');
    assert.equal(events[0].invitation_id, INVITATION_ID);
    assert.equal(events[0].contact_id, CONTACT_ID);
  });

  it('Send it again reports success only once the request event file is saved', async () => {
    const { POST } = await import('../../src/app/api/guest/session/route');
    const { NextRequest } = await import('next/server');
    const makeReq = () =>
      new NextRequest('http://localhost/api/guest/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contact_id: CONTACT_ID, action: 'resend' }),
      });
    blockEventsDir();
    await assert.rejects(() => POST(makeReq()));
    unblockEventsDir();
    assert.equal(savedEvents().length, 0);
    const res = await POST(makeReq());
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok?: boolean };
    assert.equal(body.ok, true);
    const events = savedEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'invite_resend_requested');
    assert.equal(events[0].contact_id, CONTACT_ID);
  });

  it('a voice upload does not report uploaded when voice_uploaded cannot be saved', async () => {
    const { POST } = await import('../../src/app/api/guest/voice/route');
    const { signGuestSession } = await import('../../src/lib/guest/session');
    const { NextRequest } = await import('next/server');
    const cookie = `pg_api_session=${signGuestSession(INVITATION_ID) as string}`;
    const makeReq = () => {
      const form = new FormData();
      form.append('audio', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }), 'voice.webm');
      form.append('consent', 'yes');
      return new NextRequest('http://localhost/api/guest/voice', {
        method: 'POST',
        headers: { cookie },
        body: form,
      });
    };
    unblockEventsDir();
    blockEventsDir();
    await assert.rejects(() => POST(makeReq()));
    unblockEventsDir();
    const res = await POST(makeReq());
    assert.equal(res.status, 200);
    assert.ok(savedEvents().some((event) => event.event === 'voice_uploaded'));
  });
});
