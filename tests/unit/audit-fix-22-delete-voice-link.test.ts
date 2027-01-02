/**
 * Audit fix 22 (2): Delete my voice acts on the recording from the link the
 * guest opened, even when the browser still holds an older sign-in. The body
 * token wins over a session cookie left by an earlier guest, and a live
 * session is used only when it matches the address segment the page sent.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-22-delete-voice-link.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-022-delete-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_VOICE_RULES_PATH = path.join(SANDBOX, 'no-rules.json');
process.env.GUEST_SESSION_SECRET = 'cc-AFX-022-test-session-secret-0123456789';
delete process.env.OPENCLAW_GATEWAY_URL;
delete process.env.PODCAST_INTAKE_HOOK_SECRET;

const EVENTS_DIR = path.join(SANDBOX, 'events');

const TOKEN_A = 'tok_auditfix22_guest_a_link_0001';
const TOKEN_B = 'tok_auditfix22_guest_b_link_0002';
const TOKEN_E = 'tok_auditfix22_guest_e_expired_0003';
const TOKEN_UNKNOWN = 'tok_auditfix22_unknown_link_0004';

function future(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

function past(hours: number): string {
  return new Date(Date.now() - hours * 3600_000).toISOString();
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function insertGuest(
  db: Database.Database,
  suffix: string,
  token: string,
  expiresAt: string,
  state: string,
): void {
  db.prepare('INSERT INTO podcast_invitations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    `inv_auditfix22_${suffix}`,
    `job_auditfix22_${suffix}`,
    `contact_auditfix22_${suffix}`,
    'Test Show',
    'duo',
    'interview',
    tokenHash(token),
    expiresAt,
    state,
    null,
    past(1),
    past(1),
  );
  db.prepare('INSERT INTO podcast_speakers VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    `spk_auditfix22_${suffix}`,
    `job_auditfix22_${suffix}`,
    `contact_auditfix22_${suffix}`,
    'guest',
    0,
    `smp_auditfix22_${suffix}`,
    'saved',
    'ready',
  );
  db.prepare('INSERT INTO podcast_voice_samples VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    `smp_auditfix22_${suffix}`,
    `contact_auditfix22_${suffix}`,
    'stored',
    future(24 * 14),
    null,
    null,
    past(1),
  );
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
  insertGuest(db, 'a', TOKEN_A, future(24), 'opened');
  insertGuest(db, 'b', TOKEN_B, future(24), 'opened');
  insertGuest(db, 'e', TOKEN_E, past(1), 'expired');
  db.close();
}

buildDb(process.env.PODCAST_DB_PATH as string);

function savedEvents(): Array<Record<string, unknown>> {
  if (!fs.existsSync(EVENTS_DIR)) return [];
  return fs
    .readdirSync(EVENTS_DIR)
    .filter((name) => name.startsWith('ge_') && name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(EVENTS_DIR, name), 'utf8')) as Record<string, unknown>);
}

async function postDelete(body: Record<string, unknown>, sessionInvitationId?: string) {
  const { POST } = await import('../../src/app/api/guest/delete-voice/route');
  const { NextRequest } = await import('next/server');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (sessionInvitationId) {
    const { signGuestSession } = await import('../../src/lib/guest/session');
    headers.cookie = `pg_api_session=${signGuestSession(sessionInvitationId) as string}`;
  }
  const req = new NextRequest('http://localhost/api/guest/delete-voice', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return POST(req);
}

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('Delete my voice follows the link the guest opened', () => {
  it('deletes the link guest recording when the browser still holds an older session', async () => {
    const res = await postDelete({ token: TOKEN_B }, 'inv_auditfix22_a');
    assert.equal(res.status, 200);
    const events = savedEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'voice_delete_requested');
    assert.equal(events[0].invitation_id, 'inv_auditfix22_b');
    assert.equal(events[0].contact_id, 'contact_auditfix22_b');
    assert.equal(events[0].job_id, 'job_auditfix22_b');
  });

  it('still deletes an expired link guest recording when an older session is present', async () => {
    const res = await postDelete({ token: TOKEN_E }, 'inv_auditfix22_a');
    assert.equal(res.status, 200);
    const events = savedEvents();
    assert.equal(events.length, 2);
    assert.equal(events[1].invitation_id, 'inv_auditfix22_e');
    assert.equal(events[1].contact_id, 'contact_auditfix22_e');
  });

  it('refuses an unknown link instead of acting on the older session', async () => {
    const res = await postDelete({ token: TOKEN_UNKNOWN }, 'inv_auditfix22_a');
    assert.equal(res.status, 410);
    assert.equal(savedEvents().length, 2);
  });

  it('accepts a live session whose invitation id is the address segment the page sent', async () => {
    const res = await postDelete({ token: 'inv_auditfix22_b' }, 'inv_auditfix22_b');
    assert.equal(res.status, 200);
    const events = savedEvents();
    assert.equal(events.length, 3);
    assert.equal(events[2].invitation_id, 'inv_auditfix22_b');
  });
});
