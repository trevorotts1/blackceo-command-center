/**
 * Audit fix 22 (3): turning a spoken answer into text checks that the
 * interview is still open, not only the sign-in. A session whose invitation
 * was replaced, expired or belongs to a progress link is refused before any
 * audio is read or forwarded.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-22-transcribe-open.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-022-transcribe-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_VOICE_RULES_PATH = path.join(SANDBOX, 'no-rules.json');
process.env.GUEST_SESSION_SECRET = 'cc-AFX-022-test-session-secret-0123456789';
process.env.INTERVIEW_STT_URL = 'http://127.0.0.1:9/never-called';
delete process.env.RESCUE_RANGERS_WEBHOOK_SECRET;

const INV_INTERVIEW = 'inv_auditfix22_t_interview';
const INV_PROGRESS = 'inv_auditfix22_t_progress';
const INV_REPLACED = 'inv_auditfix22_t_replaced';
const INV_EXPIRED = 'inv_auditfix22_t_expired';

function offset(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

function insertInvitation(
  db: Database.Database,
  invitationId: string,
  purpose: string,
  state: string,
  expiresAt: string,
): void {
  db.prepare('INSERT INTO podcast_invitations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    invitationId,
    'job_auditfix22_t',
    'contact_auditfix22_t',
    'Test Show',
    'duo',
    purpose,
    createHash('sha256').update(invitationId, 'utf8').digest('hex'),
    expiresAt,
    state,
    null,
    offset(-1),
    offset(-1),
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
  `);
  insertInvitation(db, INV_INTERVIEW, 'interview', 'opened', offset(24));
  insertInvitation(db, INV_PROGRESS, 'progress', 'opened', offset(24));
  insertInvitation(db, INV_REPLACED, 'interview', 'replaced', offset(24));
  insertInvitation(db, INV_EXPIRED, 'interview', 'opened', offset(-1));
  db.close();
}

buildDb(process.env.PODCAST_DB_PATH as string);

let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => {
  fetchCalls += 1;
  throw new Error('unexpected network call');
}) as typeof fetch;

async function postTranscribe(invitationId: string, body?: string, contentType?: string) {
  const { POST } = await import('../../src/app/api/guest/answers/transcribe/route');
  const { signGuestSession } = await import('../../src/lib/guest/session');
  const { NextRequest } = await import('next/server');
  const headers: Record<string, string> = {
    cookie: `pg_api_session=${signGuestSession(invitationId) as string}`,
  };
  if (contentType) headers['content-type'] = contentType;
  const req = new NextRequest('http://localhost/api/guest/answers/transcribe', {
    method: 'POST',
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  return POST(req);
}

async function errorCode(res: Response): Promise<string> {
  const body = (await res.json()) as { ok?: boolean; error?: string };
  assert.equal(body.ok, false);
  return String(body.error);
}

after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('spoken answer to text only runs for a live interview', () => {
  it('refuses a session whose interview link was replaced', async () => {
    const res = await postTranscribe(INV_REPLACED, '{}', 'application/json');
    assert.equal(res.status, 401);
    assert.equal(await errorCode(res), 'not_signed_in');
  });

  it('refuses a session whose interview link has expired', async () => {
    const res = await postTranscribe(INV_EXPIRED, '{}', 'application/json');
    assert.equal(res.status, 401);
    assert.equal(await errorCode(res), 'not_signed_in');
  });

  it('refuses a progress link session for transcription', async () => {
    const res = await postTranscribe(INV_PROGRESS, '{}', 'application/json');
    assert.equal(res.status, 403);
    assert.equal(await errorCode(res), 'forbidden');
  });

  it('refuses a transcribe request with no session', async () => {
    const { POST } = await import('../../src/app/api/guest/answers/transcribe/route');
    const { NextRequest } = await import('next/server');
    const res = await POST(
      new NextRequest('http://localhost/api/guest/answers/transcribe', { method: 'POST', body: '{}' }),
    );
    assert.equal(res.status, 401);
    assert.equal(await errorCode(res), 'not_signed_in');
  });

  it('lets a live interview session through to the spoken answer check without calling the voice service', async () => {
    const res = await postTranscribe(INV_INTERVIEW, '{}', 'application/json');
    // A JSON body is not audio, so the route stops at the form check: the
    // interview gate let the request through.
    assert.equal(res.status, 400);
    assert.equal(await errorCode(res), 'invalid_request');
    assert.equal(fetchCalls, 0);
  });
});
