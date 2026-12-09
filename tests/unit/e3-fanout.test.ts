/**
 * E3 — any block, error, hold or approval the Command Center shows also goes,
 * at the same time, to EVERY channel the client has. One record per item; the
 * item code rides in every message so a reply anywhere lands on the right
 * record; a second fan-out run sends nothing; answering the item clears it
 * from the fan-out record.
 *
 * Node built-in test runner under tsx (`npm run test:unit`). Every send is a
 * stub: no real message is ever sent. DATABASE_PATH is a throwaway file set
 * BEFORE `@/lib/db` is imported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkPlainMessage } from '../../src/lib/plain-message';

const TMP_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-e3-fanout-')), 'mission-control.test.db');
process.env.DATABASE_PATH = TMP_DB;
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111';
process.env.DISABLE_QC_AUTO_SCORER = 'true';

type Db = typeof import('../../src/lib/db');
type TE = typeof import('../../src/lib/jobs/trust-engine');
let db: Db;
let te: TE;

const OWNER_CHAT = '555000111';
const TASK_CHAT = '777000222';
const TASK_SESSION = 'agent:main:webchat:e3abc';

let n = 0;
const nid = (p: string) => `${p}-${++n}`;

function insertTask(id: string, over: { status?: string; onHuman?: string | null; audience?: string | null; title?: string } = {}): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, business_id, department, created_at, updated_at,
       requester_chat_id, requester_session_key, block_audience, block_needs, block_reason)
     VALUES (?, ?, ?, 'medium', NULL, NULL, 'marketing', ?, ?, ?, ?, ?, ?, ?)`,
    [id, over.title ?? `Fan-out card ${id}`, over.status ?? 'backlog', now, now, TASK_CHAT, TASK_SESSION,
      over.audience ?? null, over.status === 'blocked' ? 'Reconnect the email account' : null,
      over.status === 'blocked' ? 'Email account needs reconnecting' : null],
  );
}

function insertApproval(requestId: string): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
       title, summary, preview_json, requested_by, status, expires_at, created_at)
     VALUES (?, 'tenant-a', 'publish', 'loc_1', 'publish', 'social:week', ?, 'Publish the week of posts',
       'Seven posts are ready and wait for your yes.', '{}', 'social-agent', 'pending', ?, ?)`,
    [requestId, 'ab12cd34'.padEnd(64, 'e'), new Date(Date.now() + 86_400_000).toISOString(), now],
  );
}

function openQuestion(taskId: string, kind: 'audience' | 'owner_block' = 'owner_block'): { id: string; short_code: string } {
  const id = `oq-${++n}`;
  const code = `Q-${String(n).padStart(6, '0').slice(-6)}`;
  db.run(
    `INSERT INTO owner_questions (id, task_id, kind, short_code, question, recommendation, asked_at)
     VALUES (?, ?, ?, ?, 'The email account needs reconnecting. Is that okay?', 'I recommend: reconnect it in the settings.', ?)`,
    [id, taskId, kind, code, new Date().toISOString()],
  );
  return { id, short_code: code };
}

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  te = await import('../../src/lib/jobs/trust-engine');
});

test.after(() => {
  try { db.closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true }); } catch { /* ignore */ }
});

test.beforeEach(() => {
  db.run("DELETE FROM events WHERE type = 'fanout_sent'");
  db.run('DELETE FROM owner_questions');
  db.run('DELETE FROM approval_requests');
  db.run('DELETE FROM tasks');
});

/** Every channel address a task's client has, deduped, as the fan-out sees it. */
function taskChannels(): Array<[string, string]> {
  return [['task_chat', TASK_CHAT], ['owner_chat', OWNER_CHAT], ['task_session', TASK_SESSION]];
}

test('[E3] one seeded case per source kind: each sends exactly one four-part message per configured channel carrying its code', () => {
  const blockedTask = nid('blocked');
  insertTask(blockedTask, { status: 'blocked', audience: 'OWNER', title: 'Spring sale email' });
  const approvalId = 'abcdef12-3456-4789-8abc-def012345678';
  insertApproval(approvalId);
  const qTask = nid('q');
  insertTask(qTask, { status: 'in_progress' });
  const question = openQuestion(qTask, 'owner_block');

  const sent: Array<{ channel: string; address: string; message: string }> = [];
  const result = te.fanOutOpenItems(te.loadOpenFanoutItems(), {
    send: (target, message) => { sent.push({ channel: target.channel, address: target.address, message }); return true; },
  });

  const byCode = (code: string) => sent.filter((m) => m.message.includes(code));

  // Blocked task without its own question: three channels, one message each.
  const blockedCode = `T-${blockedTask.slice(0, 6).toUpperCase()}`;
  const blockedSends = byCode(blockedCode);
  assert.equal(blockedSends.length, 3, `blocked task: one message per channel, got ${JSON.stringify(blockedSends.map((m) => m.channel))}`);
  for (const [channel, address] of taskChannels()) {
    const hit = blockedSends.filter((m) => m.channel === channel);
    assert.equal(hit.length, 1, `blocked task: exactly one ${channel} message`);
    assert.equal(hit[0].address, address);
  }

  // Question: three channels, one message each, same code.
  const questionSends = byCode(question.short_code);
  assert.equal(questionSends.length, 3);
  for (const [channel] of taskChannels()) {
    assert.equal(questionSends.filter((m) => m.channel === channel).length, 1, `question: one ${channel} message`);
  }

  // Approval (agent-raised, no task): the owner chat is the address it has.
  // WS15 item 4: an approval carries no task, but the client's own addresses are
  // the most recent card's task chat and session plus the owner chat, so it goes
  // to all three -- one message per address, never twice.
  const approvalSends = byCode(approvalId.slice(0, 6));
  assert.equal(approvalSends.length, 3);
  for (const [channel, address] of taskChannels()) {
    const hit = approvalSends.filter((m) => m.channel === channel);
    assert.equal(hit.length, 1, `approval: exactly one ${channel} message`);
    assert.equal(hit[0].address, address);
  }

  // Every message is the four-part shape (E1's order, WS22-f) and ends with
  // the code line the reply door matches on.
  for (const m of sent) {
    assert.match(m.message, /^What happened: /);
    assert.match(m.message, /\n\nWhy it matters: /);
    assert.match(m.message, /\n\nBest next step: /);
    assert.match(m.message, /\n\nOr: /);
    assert.match(m.message, /\n\nCode: [^\n]+$/);
    assert.deepEqual(checkPlainMessage(m.message).problems, [], `every fan-out message is plain: ${m.message}`);
  }
  assert.equal(result.sent, sent.length);
  assert.equal(result.failed, 0);
});

test('[E3] a second fan-out run sends nothing (one send per item per channel)', () => {
  const blockedTask = nid('blocked');
  insertTask(blockedTask, { status: 'blocked', audience: 'OWNER' });
  insertApproval('bbbbbb12-3456-4789-8abc-def012345678');
  const qTask = nid('q');
  insertTask(qTask, { status: 'in_progress' });
  openQuestion(qTask, 'owner_block');

  const first: string[] = [];
  te.fanOutOpenItems(te.loadOpenFanoutItems(), { send: (_t, m) => { first.push(m); return true; } });
  assert.equal(first.length, 9, '3 blocked + 3 question + 3 approval (WS15: one per address)');

  const second: string[] = [];
  const again = te.fanOutOpenItems(te.loadOpenFanoutItems(), { send: (_t, m) => { second.push(m); return true; } });
  assert.equal(second.length, 0, 'second run is silent');
  assert.equal(again.sent, 0);
  assert.equal(again.duplicate, 9);
});

test('[E3] answering the item clears it from the record; a refused send is released and retried', async () => {
  const qTask = nid('q');
  insertTask(qTask, { status: 'in_progress' });
  const question = openQuestion(qTask, 'owner_block');

  // First attempt: the transport refuses everything -> claims must be released.
  te.fanOutOpenItems(te.loadOpenFanoutItems(), { send: () => false });
  assert.equal(db.queryAll("SELECT 1 FROM events WHERE type = 'fanout_sent'").length, 0, 'refused sends leave no claim');

  // Second attempt delivers.
  const sent: string[] = [];
  te.fanOutOpenItems(te.loadOpenFanoutItems(), { send: (_t, m) => { sent.push(m); return true; } });
  assert.equal(sent.length, 3);

  // Answering clears the question AND its fan-out rows.
  const { closeOpenOwnerBlockQuestion } = await import('../../src/lib/owner-questions');
  closeOpenOwnerBlockQuestion(qTask, 'answered on the board');
  assert.ok(db.queryOne<{ answered_at: string | null }>('SELECT answered_at FROM owner_questions WHERE id = ?', [question.id])!.answered_at);
  const left = db.queryAll<{ metadata: string }>("SELECT metadata FROM events WHERE type = 'fanout_sent'");
  assert.equal(left.filter((r) => JSON.parse(r.metadata).item_id === question.id).length, 0, 'answering clears the fan-out record');
  // And the answered item no longer appears as an open item.
  assert.equal(te.loadOpenFanoutItems().filter((i) => i.item_id === question.id).length, 0);
});

test('[E3] no duplicate channel when the task chat IS the owner chat', () => {
  const id = nid('same');
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, created_at, updated_at, requester_chat_id, requester_session_key)
     VALUES (?, 'Same-address card', 'blocked', 'medium', NULL, ?, ?, ?, NULL)`,
    [id, now, now, OWNER_CHAT],
  );
  db.run("UPDATE tasks SET block_audience = 'OWNER' WHERE id = ?", [id]);
  const sent: string[] = [];
  te.fanOutOpenItems(te.loadOpenFanoutItems(), { send: (_t, m) => { sent.push(m); return true; } });
  assert.equal(sent.length, 1, 'the same address is never messaged twice');
});
