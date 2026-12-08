/**
 * E11 — approvals get the same reminder and the same goodbye.
 *
 * Fixes report B1 (an approval expired silently after seven days and nothing
 * reminded) and 2.3 (a question closed after three reminders was never
 * mentioned). Every send is a stub: no real message is ever sent.
 *
 * Node built-in test runner under tsx (`npm run test:unit`). DATABASE_PATH is a
 * throwaway file set BEFORE `@/lib/db` is imported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-e11-approval-')), 'mission-control.test.db');
process.env.DATABASE_PATH = TMP_DB;
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111';
process.env.DISABLE_QC_AUTO_SCORER = 'true';

type Db = typeof import('../../src/lib/db');
type TE = typeof import('../../src/lib/jobs/trust-engine');
let db: Db;
let te: TE;

const H = 3600 * 1000;
const DAY = 24 * H;
const NOW = new Date('2026-12-06T17:00:00Z');

let n = 0;
const nid = (p: string) => `${p}-${++n}`;

function insertApproval(over: { createdAgoMs?: number; expiresInMs?: number } = {}): string {
  const id = `req-${++n}-${'ab12cd34'.padEnd(64, 'e')}`;
  const created = new Date(NOW.getTime() - (over.createdAgoMs ?? 0)).toISOString();
  const expires = new Date(NOW.getTime() + (over.expiresInMs ?? 5 * DAY)).toISOString();
  db.run(
    `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
       title, summary, preview_json, requested_by, status, expires_at, created_at)
     VALUES (?, 'tenant-a', 'publish', 'loc_1', 'publish', 'social:week', ?, 'Publish the week of posts',
       'Seven posts are ready and wait for your yes.', '{}', 'social-agent', 'pending', ?, ?)`,
    [id, 'ab12cd34'.padEnd(64, 'e'), expires, created],
  );
  return id;
}

function insertQuestion(taskId: string, answer: string): string {
  const id = nid('oq');
  const now = new Date(NOW.getTime() - 7 * DAY).toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, business_id, department, created_at, updated_at)
     VALUES (?, 'Spring sale email', 'backlog', 'medium', NULL, NULL, 'marketing', ?, ?)`,
    [taskId, now, now],
  );
  db.run(
    `INSERT INTO owner_questions (id, task_id, kind, short_code, question, recommendation, asked_at, pushed_at, reminder_count, answered_at, answer, answer_source)
     VALUES (?, ?, 'owner_block', ?, 'Who is this for?', 'I recommend: your clients.', ?, ?, 3, ?, ?, 'board')`,
    [id, taskId, `Q-${String(++n).padStart(6, '0')}`, now, now, now, answer],
  );
  return id;
}

function stub(): { sent: string[]; send: (t: { address: string }, m: string) => boolean } {
  const sent: string[] = [];
  return { sent, send: (_t, m) => { sent.push(m); return true; } };
}

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  te = await import('../../src/lib/jobs/trust-engine');
});

test.after(() => {
  try { db.closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(TMP_DB, { force: true }); } catch { /* ignore */ }
});

test.beforeEach(() => {
  db.run('DELETE FROM approval_requests');
  db.run('DELETE FROM owner_questions');
  db.run('DELETE FROM events');
});

test('[approval] pending at 25 hours yields ONE reminder; a second sweep sends nothing', () => {
  const id = insertApproval({ createdAgoMs: 25 * H });
  const a = stub();
  assert.equal(te.sweepApprovalNotices({ now: NOW, send: a.send }).reminded, 1);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0], /Still waiting on you/);
  assert.match(a.sent[0], new RegExp(id.slice(0, 6)), 'the code the client answers with rides in the message');
  const b = stub();
  assert.equal(te.sweepApprovalNotices({ now: NOW, send: b.send }).reminded, 0, 'one reminder per day, not per tick');
  assert.equal(b.sent.length, 0);
});

test('[approval] a fresh approval is not reminded; three reminders at most, one a day', () => {
  insertApproval({ createdAgoMs: 2 * H });
  const fresh = stub();
  assert.equal(te.sweepApprovalNotices({ now: NOW, send: fresh.send }).reminded, 0);

  db.run('DELETE FROM approval_requests');
  db.run('DELETE FROM events');
  insertApproval({ createdAgoMs: 25 * H, expiresInMs: 20 * DAY });
  const all = stub();
  for (let day = 0; day < 8; day++) te.sweepApprovalNotices({ now: new Date(NOW.getTime() + day * DAY), send: all.send });
  assert.equal(all.sent.length, 3, 'three reminders, never a fourth');
});

test('[approval] at 7 days one expiry notice in plain words and no more; the item leaves the E7 list', async () => {
  const id = insertApproval({ createdAgoMs: 7 * DAY + H, expiresInMs: -H });
  const a = stub();
  const r = te.sweepApprovalNotices({ now: NOW, send: a.send });
  assert.equal(r.expired, 1);
  assert.equal(r.reminded, 0, 'an expired request is never reminded');
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0], /timed out/);
  assert.match(a.sent[0], /Nothing was sent or paid/);
  const b = stub();
  assert.equal(te.sweepApprovalNotices({ now: new Date(NOW.getTime() + DAY), send: b.send }).expired, 0);
  assert.equal(b.sent.length, 0, 'told once, never again');

  const ar = await import('../../src/lib/approval-requests');
  const pending = ar.listApprovalRequests('tenant-a', 'pending');
  assert.equal(pending.find((x) => x.request_id === id), undefined, 'expired requests are not on the pending list');
});

test('[question] a question closed after three reminders yields the put-away notice once', () => {
  const qid = insertQuestion('t-e11-put-away', '(expired: no answer after 3 reminders)');
  const a = stub();
  assert.equal(te.sweepApprovalNotices({ now: NOW, send: a.send }).goodbyes, 1);
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0], /I put this away\. Say 'bring back Spring sale email' if you still want it\./);
  const b = stub();
  assert.equal(te.sweepApprovalNotices({ now: NOW, send: b.send }).goodbyes, 0, 'one goodbye per question');
  assert.equal(b.sent.length, 0);
  assert.ok(qid);
});

test('[question] a question answered by the client never gets a goodbye', () => {
  insertQuestion('t-e11-answered', 'yes');
  const a = stub();
  assert.equal(te.sweepApprovalNotices({ now: NOW, send: a.send }).goodbyes, 0);
  assert.equal(a.sent.length, 0);
});
