/**
 * AFX-011 fix 5 (F35 + F24): Continue my interview from the progress page
 * opens the same guest's own interview invitation for this episode instead of
 * looping back to the progress page. A progress-purpose link keeps a session
 * for its own row, so the continue door re-binds the session to the live
 * interview invitation for the same job and contact, and refuses any other
 * guest, episode or replaced link.
 *
 * Runner: node --import tsx --test tests/unit/afx011-progress-continue.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-AFX-011-continue-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = dbPath;
process.env.HOME = laneDir;
process.env.GUEST_SESSION_SECRET = 'test-guest-session-secret-afx011-continue-0123456789';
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
  'INSERT INTO podcast_invitations (invitation_id, job_id, contact_id, show_name, product, purpose, token_hash, token_expires_at, state, question_set_version, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
);
insertInvitation.run('inv_progress_1', 'job_1', 'contact_1', 'Test Show', 'duo', 'progress', 'hash_progress_1', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
insertInvitation.run('inv_interview_old', 'job_1', 'contact_1', 'Test Show', 'duo', 'interview', 'hash_interview_old', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 01:00:00', '2027-01-01 01:00:00');
insertInvitation.run('inv_interview_1', 'job_1', 'contact_1', 'Test Show', 'duo', 'interview', 'hash_interview_1', '2099-01-01T00:00:00Z', 'created', null, '2027-01-01 02:00:00', '2027-01-01 02:00:00');
insertInvitation.run('inv_interview_replaced', 'job_1', 'contact_1', 'Test Show', 'duo', 'interview', 'hash_replaced_1', '2099-01-01T00:00:00Z', 'replaced', null, '2027-01-01 03:00:00', '2027-01-01 03:00:00');
insertInvitation.run('inv_interview_other', 'job_1', 'contact_2', 'Test Show', 'roundtable', 'interview', 'hash_other_guest', '2099-01-01T00:00:00Z', 'sent', null, '2027-01-01 02:00:00', '2027-01-01 02:00:00');
insertInvitation.run('inv_progress_j2', 'job_2', 'contact_1', 'Test Show', 'duo', 'progress', 'hash_progress_j2', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
insertInvitation.run('inv_progress_c3', 'job_3', 'contact_3', 'Test Show', 'duo', 'progress', 'hash_progress_c3', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
insertInvitation.run('inv_interview_c3_job4', 'job_4', 'contact_3', 'Test Show', 'duo', 'interview', 'hash_interview_c3_job4', '2099-01-01T00:00:00Z', 'sent', null, '2027-01-01 02:00:00', '2027-01-01 02:00:00');
insertInvitation.run('inv_progress_expired', 'job_5', 'contact_5', 'Test Show', 'duo', 'progress', 'hash_progress_expired', '2020-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
insertInvitation.run('inv_progress_c6', 'job_6', 'contact_6', 'Test Show', 'duo', 'progress', 'hash_progress_c6', '2099-01-01T23:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
insertInvitation.run('inv_interview_c6_out', 'job_6', 'contact_6', 'Test Show', 'duo', 'interview', 'hash_interview_c6_out', '2020-01-01T00:00:00Z', 'opened', null, '2027-01-01 02:00:00', '2027-01-01 02:00:00');
db.close();

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

async function signedCookie(invitationId: string): Promise<string> {
  const session = await import('../../src/lib/guest/session');
  const signed = session.signGuestSession(invitationId);
  assert.ok(signed, 'the test session secret must sign');
  return `${session.GUEST_API_SESSION_COOKIE}=${signed}`;
}

async function continueRequest(cookie: string | null) {
  const route = await import('../../src/app/api/guest/progress/route');
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  const req = new NextRequest('http://localhost/api/guest/progress?continue=interview', {
    method: 'GET',
    headers,
  });
  return route.GET(req);
}

test('the live interview invitation is found only for the same guest and episode', async () => {
  const { findInterviewInvitationForGuest } = await import('../../src/lib/guest/state');
  assert.equal(findInterviewInvitationForGuest('job_1', 'contact_1')?.invitation_id, 'inv_interview_1');
  assert.equal(findInterviewInvitationForGuest('job_1', 'contact_2')?.invitation_id, 'inv_interview_other');
  assert.equal(findInterviewInvitationForGuest('job_3', 'contact_3'), null, 'another episode invite is not this guest episode');
  assert.equal(findInterviewInvitationForGuest('job_6', 'contact_6'), null, 'an expired interview invitation is not found');
  assert.equal(findInterviewInvitationForGuest(null, 'contact_1'), null);
  assert.equal(findInterviewInvitationForGuest('job_1', null), null);
});

test('Continue my interview on a progress link re-binds the session and opens the interview', async () => {
  const session = await import('../../src/lib/guest/session');
  const res = await continueRequest(await signedCookie('inv_progress_1'));
  assert.equal(res.status, 303);
  assert.ok(res.headers.get('location')?.endsWith('/guest/inv_interview_1'), 'opens the interview invitation');

  const values = new Map(res.cookies.getAll().map((c) => [c.name, c.value]));
  assert.equal(
    session.verifyGuestSession(values.get('pg_session'))?.invitationId,
    'inv_interview_1',
    'the page cookie is re-bound to the interview invitation',
  );
  assert.equal(
    session.verifyGuestSession(values.get(session.GUEST_API_SESSION_COOKIE))?.invitationId,
    'inv_interview_1',
    'the API cookie is re-bound to the interview invitation',
  );

  const w = new Database(dbPath, { readonly: true });
  const row = w.prepare('SELECT state FROM podcast_invitations WHERE invitation_id = ?').get('inv_interview_1') as
    | { state: string }
    | undefined;
  w.close();
  assert.equal(row?.state, 'opened', 'the interview invitation is marked opened');
});

test('an interview link goes straight to its own interview home without re-binding', async () => {
  const res = await continueRequest(await signedCookie('inv_interview_1'));
  assert.equal(res.status, 303);
  assert.ok(res.headers.get('location')?.endsWith('/guest/inv_interview_1'));
  assert.equal(res.cookies.getAll().length, 0);
});

test('no interview for the same episode stays on the progress page, never another episode', async () => {
  const res = await continueRequest(await signedCookie('inv_progress_c3'));
  assert.equal(res.status, 303);
  assert.ok(res.headers.get('location')?.endsWith('/guest/inv_progress_c3/progress'));
  assert.equal(res.cookies.getAll().length, 0);

  const expiredInterview = await continueRequest(await signedCookie('inv_progress_c6'));
  assert.equal(expiredInterview.status, 303);
  assert.ok(expiredInterview.headers.get('location')?.endsWith('/guest/inv_progress_c6/progress'));
  assert.equal(expiredInterview.cookies.getAll().length, 0);
});

test('an expired link and a missing session get no interview', async () => {
  const expired = await continueRequest(await signedCookie('inv_progress_expired'));
  assert.equal(expired.status, 401);

  const missing = await continueRequest(null);
  assert.equal(missing.status, 401);
});

test('the unfinished receipt points Continue my interview at the continue door', async () => {
  const { default: GuestProgressView } = await import(
    '../../src/components/guest/progress/GuestProgressView'
  );
  const markup = renderToStaticMarkup(
    createElement(GuestProgressView, {
      token: 'tok_progress',
      initial: {
        showName: 'Test Show',
        hostName: 'Test Host',
        finished: false,
        steps: [
          { key: 'received', label: 'Received', state: 'current' },
          { key: 'in_production', label: 'In production', state: 'upcoming' },
          { key: 'publishing', label: 'Publishing', state: 'upcoming' },
          { key: 'ready', label: 'Ready', state: 'upcoming' },
        ],
        live: false,
        share: { listenUrl: null, caption: null, squareUrl: null, storyUrl: null },
        deletion: { status: 'none', dueAt: null, deletedAt: null },
        help: null,
      },
    }),
  );
  assert.match(markup, /href="\/api\/guest\/progress\?continue=interview"/);
  assert.doesNotMatch(markup, /href="\/guest\/tok_progress"/);
});
