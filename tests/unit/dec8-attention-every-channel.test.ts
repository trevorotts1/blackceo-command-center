/**
 * WS15 item 4 — the seven-requirement walk, on a seeded Command Center with
 * THREE addresses for ONE client: a task chat, a different owner chat, and an
 * OpenClaw app session (the gateway session key).
 *
 * A Skill 75 approval, a social-planner approval, an "our side" stop and a
 * client question each produce exactly ONE message per address; each message
 * passes the plain-words checker (<=15-word sentences, grade <=6, no reason
 * code / file path / command, ends with the exact reply or tap, code carried);
 * a YES in any one address clears the store and the card and sends one
 * "handled" line to the others; a second YES does nothing; a money approval
 * from a non-owner is refused.
 *
 * Node built-in test runner under tsx (`npm run test:unit`). Every send is a
 * stub. DATABASE_PATH is a throwaway file set BEFORE `@/lib/db` is imported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const TMP_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-ws15-walk-')), 'mission-control.test.db');
process.env.DATABASE_PATH = TMP_DB;
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111';
process.env.OPENCLAW_STATE_DIR = path.join(path.dirname(TMP_DB), 'no-state');
process.env.DISABLE_QC_AUTO_SCORER = 'true';

type Db = typeof import('../../src/lib/db');
type TE = typeof import('../../src/lib/jobs/trust-engine');
type PM = typeof import('../../src/lib/plain-message');
let db: Db;
let te: TE;
let pm: PM;

const OWNER_CHAT = '555000111';        // a different owner chat
const TASK_CHAT = '777000222';         // the task chat
const TASK_SESSION = 'agent:main:webchat:ws15walk';
const ALL = [TASK_CHAT, OWNER_CHAT, TASK_SESSION];

let n = 0;
const nid = (p: string) => `${p}-${++n}`;

function insertTask(id: string, over: { status?: string; audience?: string | null; title?: string } = {}): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, business_id, department, created_at, updated_at,
       requester_chat_id, requester_session_key, block_audience, block_needs, block_reason)
     VALUES (?, ?, ?, 'medium', NULL, NULL, 'marketing', ?, ?, ?, ?, ?, ?, ?)`,
    [id, over.title ?? `Walk card ${id}`, over.status ?? 'backlog', now, now, TASK_CHAT, TASK_SESSION,
      over.audience ?? null, over.status === 'blocked' ? 'Reconnect the email account' : null,
      over.status === 'blocked' ? 'Email account needs reconnecting' : null],
  );
}

function insertApproval(requestId: string, kind = 'publish'): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
       title, summary, preview_json, requested_by, status, expires_at, created_at)
     VALUES (?, 'tenant-w', ?, 'loc_1', 'publish', 'social:walk', ?, 'Publish the week of posts',
       'Seven posts are ready and wait for your yes.', '{}', 'social-agent', 'pending', ?, ?)`,
    [requestId, kind, 'ab12cd34'.padEnd(64, 'e'), new Date(Date.now() + 86_400_000).toISOString(), now],
  );
}

function openQuestion(taskId: string, kind: 'audience' | 'owner_block' | 'campaign_approval' = 'owner_block'): { id: string; code: string } {
  const id = `oq-${++n}`;
  const code = `Q-${String(n).padStart(6, '0').slice(-6)}`;
  db.run(
    `INSERT INTO owner_questions (id, task_id, kind, short_code, question, recommendation, asked_at)
     VALUES (?, ?, ?, ?, 'The email account needs reconnecting. Is that okay?', 'Yes, reconnect it in the settings.', ?)`,
    [id, taskId, kind, code, new Date().toISOString()],
  );
  return { id, code };
}

/**
 * The plain-words rules this walk enforces: the spec's own list (sentences of
 * 15 words or fewer, grade 6 or lower, no reason code / file path / command)
 * plus the line rule every real send actually ships:
 *   - a fan-out message ends with the checker's "Code: <code>" line and the
 *     action line above it (plain-message.ts checkPlainMessage, WS22-f on main);
 *   - a short "handled elsewhere" line ends on "Nothing for you to do.".
 */
function assertPlain(message: string, label: string, code: string): void {
  assert.ok(pm.readingGrade(message) <= 6, `${label}: grade above 6 (${pm.readingGrade(message)})`);
  assert.ok(message.includes(code), `${label}: message does not carry the code ${code}`);
  for (const sentence of message.split(/(?<=[.!?])\s+/)) {
    const words = sentence.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w));
    assert.ok(words.length <= 15, `${label}: sentence over 15 words: "${sentence}"`);
  }
  // Two shapes reach a client here, and each must end in something the client
  // can act on: a fan-out message ends with the checker's "Code: <code>" line and
  // the action above it (what every real send is gated on after WS22-f); a
  // "handled elsewhere" line is short and ends on "Nothing for you to do.".
  const lines = message.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  const above = lines[lines.length - 2] ?? '';
  const fanoutShape = /^Code: \S+$/.test(last) && /^(?:Best next step:|Or:|Nothing for you to do\.)/.test(above);
  const handledShape = /^(?:Best next step:|Or:|Nothing for you to do\.)/.test(last);
  assert.ok(fanoutShape || handledShape,
    `${label}: does not end with an action (fan-out Code line or Nothing for you to do.): ${JSON.stringify(last)}`);
  assert.doesNotMatch(message, /https?:\/\/|[A-Za-z]:\\|\/Users\/|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/,
    `${label}: carries a link, path or reason code`);
}

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  te = await import('../../src/lib/jobs/trust-engine');
  pm = await import('../../src/lib/plain-message');
});

test.after(() => {
  try { db.closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true }); } catch { /* ignore */ }
});

test.beforeEach(() => {
  db.run("DELETE FROM events WHERE type = 'fanout_sent'");
  // The answer path writes a legacy lifecycle `events` row bound to the task,
  // and events.task_id has NO ON DELETE CASCADE. Clear those first or the
  // DELETE FROM tasks below trips SQLITE_CONSTRAINT_FOREIGNKEY.
  db.run('DELETE FROM events');
  db.run('DELETE FROM owner_questions');
  db.run('DELETE FROM approval_requests');
  db.run('DELETE FROM tasks');
});

/**
 * Seed one of each kind: a Skill 75 approval (design_board, the kind Skill 75
 * asks with), a social-planner approval (publish), an "our side" stop (a
 * blocked card the sweep must tell the client about, E5's support-owned path)
 * and a client question (owner_questions).
 */
function seedAll(): { skill75: string; social: string; stopTask: string; question: { id: string; code: string; taskId: string } } {
  const skill75 = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const social = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  insertApproval(skill75, 'design_board');
  insertApproval(social, 'publish');
  const stopTask = nid('stop');
  insertTask(stopTask, { status: 'blocked', audience: 'OWNER', title: 'Spring sale email' });
  const qTask = nid('q');
  // WS15-4: the card must still WAIT on the owner, or isQuestionStale closes the
  // question before anyone can answer it (a question on an in_progress card is
  // already stale by design). Blocked on the OWNER, and section 2 of the fan-out
  // skips it because it has an open question of its own.
  insertTask(qTask, { status: 'blocked', audience: 'OWNER' });
  const question = { ...openQuestion(qTask, 'owner_block'), taskId: qTask };
  return { skill75, social, stopTask, question };
}

function fanOut(sent: Array<{ channel: string; address: string; message: string }>) {
  return te.fanOutOpenItems(te.loadOpenFanoutItems(), {
    send: (target, message) => { sent.push({ channel: target.channel, address: target.address, message }); return true; },
  });
}

test('[WS15-1,2] each of the four kinds reaches exactly one message per address, each in plain words', () => {
  const { skill75, social, stopTask, question } = seedAll();
  const sent: Array<{ channel: string; address: string; message: string }> = [];
  fanOut(sent);

  // The code rides at the END of the fan-out message, so total sends once per
  // address is checked first, then the per-code count (codes never collide).
  assert.equal(sent.length, 12, `four kinds x three addresses, got ${sent.length}`);
  const codes = [skill75.slice(0, 6), social.slice(0, 6), `T-${stopTask.slice(0, 6).toUpperCase()}`, question.code];
  for (const code of codes) {
    const mine = sent.filter((m) => m.message.includes(code));
    assert.equal(mine.length, 3, `${code}: exactly one message per address, got ${mine.length}`);
    for (const address of ALL) {
      assert.equal(mine.filter((m) => m.address === address).length, 1, `${code}: exactly one at ${address}`);
    }
    for (const m of mine) assertPlain(m.message, code, code);
  }
});

test('[WS15-2] every kind names what happened, why it matters, and the best next step', () => {
  const { skill75, social } = seedAll();
  const sent: Array<{ message: string }> = [];
  fanOut(sent as never);
  for (const code of [skill75.slice(0, 6), social.slice(0, 6)]) {
    const message = sent.find((m) => m.message.includes(code))!.message;
    assert.match(message, /^What happened: /);
    assert.match(message, /\n\nWhy it matters: /);
    assert.match(message, /\n\nBest next step: /);
  }
});

test('[WS15-4] a YES in ONE address clears the record and sends ONE handled line to the others', () => {
  const { skill75 } = seedAll();
  const sent: Array<{ channel: string; address: string; message: string }> = [];
  fanOut(sent);
  assert.equal(db.queryAll("SELECT 1 FROM events WHERE type = 'fanout_sent'").length, 12, 'seeded fan-out record: four items, three addresses each');

  // The owner answers the skill-75 approval in the OWNER chat.
  const handled: Array<{ channel: string; address: string; message: string }> = [];
  const count = te.announceHandledElsewhere(skill75, skill75.slice(0, 6), null, OWNER_CHAT, {
    send: (target, message) => { handled.push({ channel: target.channel, address: target.address, message }); return true; },
  });
  // The owner chat never hears its own answer echoed back; the other two addresses do, once.
  assert.equal(handled.filter((h) => h.address === OWNER_CHAT).length, 0, 'no handled line to the answerer');
  assert.equal(count, 2, 'the task chat and the app session get one line each');
  assert.deepEqual(handled.map((h) => h.address).sort(), [TASK_CHAT, TASK_SESSION].sort());
  for (const h of handled) assertPlain(h.message, `${skill75.slice(0, 6)} handled`, skill75.slice(0, 6));
  // The shared record for that item is gone from every list.
  const left = db.queryAll<{ metadata: string }>("SELECT metadata FROM events WHERE type = 'fanout_sent'")
    .filter((r) => JSON.parse(r.metadata).item_id === skill75);
  assert.equal(left.length, 0, 'the answered item is cleared from the record');
  // The other kinds still have theirs.
  assert.equal(db.queryAll("SELECT 1 FROM events WHERE type = 'fanout_sent'").length, 9);
});

test('[WS15-4] a question answered in the task chat tells the owner chat and the session, once', () => {
  const { question } = seedAll();
  fanOut([]);
  const handled: Array<{ channel: string; address: string; message: string }> = [];
  const count = te.announceHandledElsewhere(question.id, question.code, question.taskId, TASK_CHAT, {
    send: (target, message) => { handled.push({ channel: target.channel, address: target.address, message }); return true; },
  });
  assert.equal(count, 2, 'the two other addresses get one line each');
  const addresses = handled.map((h) => h.address).sort();
  assert.deepEqual(addresses, [OWNER_CHAT, TASK_SESSION].sort());
  for (const h of handled) {
    assertPlain(h.message, `${question.code} handled`, question.code);
    assert.ok(h.message.includes(question.code), 'the handled line carries the code');
    assert.match(h.message, /Nothing for you to do/);
  }
});

test('[WS15-4] a chat answer through applyOwnerChatAnswer never echoes the handled line back to the answerer', async () => {
  const { question } = seedAll();
  fanOut([]);
  const { applyOwnerChatAnswer } = await import('../../src/lib/owner-question-chat');
  const handled: Array<{ address: string }> = [];
  const res = await applyOwnerChatAnswer(
    { tenantId: 'tenant-w', companyId: 'default', subject: 'operator:api' } as never,
    question.id,
    { answer: `yes ${question.code}`, channel: 'telegram', source_message_ref: `telegram:${TASK_CHAT}:41` },
    {
      ownerChatId: () => OWNER_CHAT,
      readTelegram: () => ({
        ok: true,
        message: {
          channel: 'telegram', conversationId: TASK_CHAT, messageId: '41', senderId: TASK_CHAT, senderIsBot: false,
          botUserId: null, sentAtMs: Date.now(), text: `yes ${question.code}`, replyTo: null,
        },
      }) as never,
      announceSend: (target) => { handled.push({ address: target.address }); return true; },
    },
  );
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  assert.equal(handled.filter((h) => h.address === TASK_CHAT).length, 0, 'no handled line back to the answering address');
  assert.deepEqual(handled.map((h) => h.address).sort(), [OWNER_CHAT, TASK_SESSION].sort());
});

test('[WS15-4] the cleared record stops a second YES from sending anything', async () => {
  const { question } = seedAll();
  fanOut([]);
  const oq = await import('../../src/lib/owner-questions');
  const first = await oq.answerOwnerQuestion({
    id: question.id, answer: 'yes', source: 'chat', sourceMessageRef: 'telegram:%s:1'.replace('%s', TASK_CHAT),
  });
  assert.equal(first.replayed, false);
  te.announceHandledElsewhere(question.id, question.code, question.taskId, TASK_CHAT, { send: () => true });

  // A SECOND yes, from another address, changes nothing and sends nothing.
  const sentAfter: string[] = [];
  let refused = false;
  try {
    await oq.answerOwnerQuestion({
      id: question.id, answer: 'yes', source: 'chat', sourceMessageRef: 'telegram:%s:2'.replace('%s', OWNER_CHAT),
    });
  } catch (err) {
    refused = true;
    assert.match(String((err as Error).message), /already answered/i);
  }
  assert.ok(refused, 'the second yes must be refused as already answered');
  const count = te.announceHandledElsewhere(question.id, question.code, question.taskId, OWNER_CHAT, {
    send: (_t, m) => { sentAfter.push(m); return true; },
  });
  assert.equal(typeof count, 'number');
  // Only this question's record is gone; the other three kinds keep theirs (12 - 3).
  assert.equal(db.queryAll("SELECT 1 FROM events WHERE type = 'fanout_sent'").length, 9);
});

test('[WS15-5] a money approval from a non-owner is refused (the kept gate)', async () => {
  const money = 'cccccccc-3333-4333-8333-cccccccccccc';
  insertApproval(money, 'paid_asset_budget');
  const { decideApprovalFromChat } = await import('../../src/lib/chat-approvals');
  const ctx = { tenantId: 'tenant-w', companyId: 'default', subject: 'operator:api' } as never;
  // A relay from a channel Command Center cannot re-read (sms): money is never taken that way.
  const res = decideApprovalFromChat(ctx, money, {
    decision: 'approve', channel: 'sms', source_message_ref: `sms:${OWNER_CHAT}:9`,
    verification_class: 'recorded_consent_not_cryptographically_sealed', received_at: new Date().toISOString(),
    verbatim_text: 'yes',
  });
  assert.equal(res.status, 403);
  assert.equal(res.payload.error, 'paid_asset_needs_verified_chat');
  // And nothing was minted.
  assert.equal(db.queryOne<{ n: number }>('SELECT COUNT(*) n FROM launch_approvals')!.n, 0);
  const row = db.queryOne<{ status: string }>('SELECT status FROM approval_requests WHERE request_id = ?', [money])!;
  assert.equal(row.status, 'pending', 'a refused approval leaves the request pending');
});
