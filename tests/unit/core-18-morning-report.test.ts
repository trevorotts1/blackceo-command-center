/**
 * core-18-morning-report.test.ts — CORE-18: the daily morning report.
 *
 * Proof required by the unit card:
 *   • with seeded tasks the text matches the section-10 template and passes
 *     E1's checkPlainMessage;
 *   • a second run the same local day sends nothing;
 *   • a run at 6:00 AM sends nothing (before the 7:30 default);
 *   • an empty day sends the three-line version;
 *   • reading the waiting list changes no reminder count or reminder time;
 *   • the one-time naming line appears once, never twice.
 *
 * Hermetic: `_isolated-db` sets a throwaway DATABASE_PATH; every send is a stub.
 */
import './_isolated-db';
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The report reads config/company-config.json through runtimeConfigPath(); point
// the process at a throwaway copy so the real config is never touched.
const CFG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core18-cfg-'));
fs.mkdirSync(path.join(CFG_ROOT, 'config'), { recursive: true });
fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
  companyName: 'Fixture Co',
  agentNames: { marketing: 'Tom' },
  ownerContext: { priority90Days: 'win ten new clients' },
}));
process.chdir(CFG_ROOT);

// DEC8 WS18: the naming line is gated on the CONVERTED marker (rosterModel
// "core-v1", ADDENDUM WS18-a(1)), read from the box's own build state. Point
// the workspace at a throwaway dir so the real box's state is never read.
const WS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core18-ws-'));
process.env.OPENCLAW_WORKSPACE_ROOT = WS_ROOT;
/** Write the box's build state; `rosterModel` absent = unconverted. */
function writeBuildState(state: Record<string, unknown>): void {
  fs.writeFileSync(path.join(WS_ROOT, '.workforce-build-state.json'), JSON.stringify(state));
}

process.env.TRUST_ENGINE_TIMEZONE = 'America/New_York';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111'; // a client id, never an operator id
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
delete process.env.OWNER_MORNING_REPORT_TIME;
delete process.env.DISABLE_OWNER_MORNING_REPORT;
process.env.DISABLE_QC_AUTO_SCORER = '1';

type Report = typeof import('../../src/lib/jobs/owner-morning-report');
type Db = typeof import('../../src/lib/db');
let report: Report;
let db: Db;

const CODE = 'MORNING';
// 07:30 America/New_York, in December that is 12:30 UTC.
const AT_0750 = new Date('2026-12-07T12:50:00Z');
const AT_0600 = new Date('2026-12-07T11:00:00Z');
const AT_0750_NEXT_DAY = new Date('2026-12-08T12:50:00Z');

function sentMessages() {
  const sent: string[] = [];
  const send = (_t: { channel: string; address: string }, message: string) => {
    sent.push(message);
    return true;
  };
  return { sent, send };
}

function seedTask(id: string, over: {
  status?: string; department?: string; title?: string; completedAt?: string;
  blockAudience?: string | null; blockOnHuman?: string | null;
}): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, department, created_at, updated_at, completed_at,
       workspace_id, business_id, requester_chat_id, block_audience, blocked_on_human)
     VALUES (?, ?, ?, 'medium', ?, ?, ?, ?, NULL, NULL, 'fixture-chat', ?, ?)`,
    [id, over.title ?? `Card ${id}`, over.status ?? 'backlog', over.department ?? 'marketing',
      now, now, over.completedAt ?? null, over.blockAudience ?? null, over.blockOnHuman ?? null],
  );
}

function seedCompletion(taskId: string, message: string): void {
  db.run(
    `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, 'task_completed', NULL, ?, ?, ?)`,
    [`ev-${taskId}`, taskId, message, new Date().toISOString()],
  );
}

test.before(async () => {
  db = await import('../../src/lib/db');
  report = await import('../../src/lib/jobs/owner-morning-report');
  db.getDb();
});

test('seeded tasks: the text matches the template and passes E1', async () => {
  // A card finished yesterday (local time), reported in CORE-16's four lines.
  seedTask('t-done', { status: 'done', department: 'marketing', title: 'Welcome email',
    completedAt: new Date('2026-12-06T17:00:00Z').toISOString() });
  seedCompletion('t-done', 'TASK_COMPLETE: Sent the welcome email series\nWHERE: the shared drive\nNEXT: Write the follow-up email');
  seedTask('t-working', { status: 'in_progress', department: 'sales', title: 'Draft the proposal' });

  const { sent, send } = sentMessages();
  const result = await report.runOwnerMorningReport({ now: AT_0750, send });
  assert.ok(!result.skippedReason, `unexpected skip: ${result.skippedReason}`);
  assert.equal(sent.length, 1);
  const text = sent[0];
  assert.match(text, /^Good morning\. Here is Fixture Co for Monday, December 7\./);
  assert.match(text, /DONE YESTERDAY \(1\)/);
  // DEC8 WS18 Step 2: the owner reads the ELEVEN departments and the head's
  // name, never the ~70 specialty spellings the router stores.
  assert.match(text, /- Head Of Marketing & Growth: Sent the welcome email series\./);
  assert.match(text, /Find it: the shared drive\./);
  assert.match(text, /WORKING ON NOW \(1\)/);
  assert.match(text, /- Head Of Sales & Partnerships: Draft the proposal/);
  assert.match(text, /IDEAS FOR TODAY/);
  assert.match(text, /1\. Write the follow-up email\./);
  assert.ok(text.includes(`Code: ${CODE}`));
  // E1's own checker, over the exact bytes that were sent.
  const { checkPlainMessage } = await import('../../src/lib/plain-message');
  assert.deepEqual(checkPlainMessage(text).problems, []);

  // Second run the same local day: nothing at all.
  const again = sentMessages();
  const second = await report.runOwnerMorningReport({ now: AT_0750, send: again.send });
  assert.equal(second.sent, 0);
  assert.match(second.skippedReason ?? '', /already sent today/);
  assert.equal(again.sent.length, 0);

  // 6:00 AM the next local day: before the 07:30 default, nothing goes.
  const early = sentMessages();
  const atSix = await report.runOwnerMorningReport({ now: AT_0600, send: early.send });
  assert.equal(atSix.sent, 0);
  assert.match(atSix.skippedReason ?? '', /before report time/);
  assert.equal(early.sent.length, 0);
});

test('the next local day sends again, exactly once', async () => {
  const { sent, send } = sentMessages();
  const result = await report.runOwnerMorningReport({ now: AT_0750_NEXT_DAY, send });
  assert.equal(result.sent, 1);
  assert.equal(sent.length, 1);
  const again = sentMessages();
  assert.equal((await report.runOwnerMorningReport({ now: AT_0750_NEXT_DAY, send: again.send })).sent, 0);
});

test('waiting on you reads E7 and changes no reminder count', async () => {
  const now = new Date().toISOString();
  // A card blocked ON THE OWNER — the state E7's question rows re-ask, and the
  // one whose reminder columns E11 owns. The morning report must not touch them.
  seedTask('t-wait', { status: 'blocked', department: 'finance', title: 'Approve the invoice',
    blockAudience: 'OWNER' });
  db.run(
    `INSERT INTO owner_questions (id, task_id, kind, short_code, question, recommendation, asked_at,
       pushed_at, push_delivery, last_reminded_at, reminder_count)
     VALUES ('q-1', 't-wait', 'owner_block', 'Q-AAA111', 'Should we use the new plan?', 'Reply YES to go with this',
       ?, ?, 'telegram', ?, 4)`,
    [now, now, now],
  );
  const before = db.queryOne<{ reminder_count: number; last_reminded_at: string | null }>(
    'SELECT reminder_count, last_reminded_at FROM owner_questions WHERE id = ?', ['q-1']);
  const { sent, send } = sentMessages();
  await report.runOwnerMorningReport({ now: AT_0750_NEXT_DAY, send });
  const after = db.queryOne<{ reminder_count: number; last_reminded_at: string | null }>(
    'SELECT reminder_count, last_reminded_at FROM owner_questions WHERE id = ?', ['q-1']);
  assert.deepEqual(after, before);
  // Day already sent in the previous test, so the run is a no-op: prove the raw
  // read path directly.
  const listRead = (await import('../../src/lib/attention')).listAttention;
  const rows = listRead({ tenantId: 'self', companyId: 'default', sharedHost: false });
  assert.ok(rows.items.some((r) => r.code === 'Q-AAA111'));
  const afterRead = db.queryOne<{ reminder_count: number; last_reminded_at: string | null }>(
    'SELECT reminder_count, last_reminded_at FROM owner_questions WHERE id = ?', ['q-1']);
  assert.deepEqual(afterRead, before);
  void sent; void send;
});

test('an empty day sends the three-line version', async () => {
  db.run(`UPDATE tasks SET archived_at = ? WHERE id IN ('t-done','t-working','t-wait')`, [new Date().toISOString()]);
  const { sent, send } = sentMessages();
  const result = await report.runOwnerMorningReport({ now: new Date('2026-12-09T12:50:00Z'), send });
  assert.equal(result.sent, 1);
  const lines = sent[0].split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 3, sent[0]);
  assert.match(lines[0], /^Good morning/);
  assert.equal(lines[1], 'Nothing for you to do.');
  assert.equal(lines[2], 'Code: MORNING');
});

test('the one-time naming line appears once on a converted box, never twice', async () => {
  // A box that never answered the names question: no `agentNames` at all.
  fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
    companyName: 'Fixture Co',
    ownerContext: { priority90Days: 'win ten new clients' },
  }));
  // The line names the heads the conversion created, so it only shows once the
  // box IS converted (ADDENDUM WS18-a(1)) AND the roster really holds every
  // shipped head (M2: the marker alone claimed a leader for each department
  // on a box that had none, or only some).
  writeBuildState({ rosterModel: 'core-v1' });
  const oc = fs.mkdtempSync(path.join(os.tmpdir(), 'core18-heads-'));
  const elevenHeads = [
    'dept-leadership-planning', 'dept-marketing-growth', 'dept-sales-partnerships',
    'dept-creative-media', 'dept-technology-automation', 'dept-customer-success',
    'dept-operations-delivery', 'dept-finance-legal', 'dept-quality-reliability',
    'dept-personal-assistance', 'dept-general-task',
  ];
  fs.writeFileSync(path.join(oc, 'openclaw.json'), JSON.stringify({
    agents: { list: elevenHeads.map((id) => ({ id, name: `Head Of ${id}` })) },
  }));
  const savedRoot = process.env.OPENCLAW_ROOT;
  process.env.OPENCLAW_ROOT = oc;
  try {
    const first = sentMessages();
    await report.runOwnerMorningReport({ now: new Date('2026-12-10T12:50:00Z'), send: first.send });
    assert.match(first.sent[0], /Want to name them\?/);

    const second = sentMessages();
    await report.runOwnerMorningReport({ now: new Date('2026-12-11T12:50:00Z'), send: second.send });
    assert.equal(second.sent.length, 1);
    assert.doesNotMatch(second.sent[0], /Want to name them\?/);
  } finally {
    if (savedRoot === undefined) delete process.env.OPENCLAW_ROOT;
    else process.env.OPENCLAW_ROOT = savedRoot;
  }
});

test('DEC8 WS18: an unconverted box never shows the naming line', async () => {
  // Same box, same missing `agentNames`, no core-v1 marker: no line. A fresh
  // "shown" state (the naming event is per database, and the previous test
  // already recorded one) proves the gate, not the once-ever mark.
  fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
    companyName: 'Fixture Co',
    ownerContext: { priority90Days: 'win ten new clients' },
  }));
  db.run(`DELETE FROM events WHERE type = ?`, ['owner_morning_report_naming_shown']);
  writeBuildState({ interviewComplete: true });
  const { sent, send } = sentMessages();
  await report.runOwnerMorningReport({ now: new Date('2026-12-16T12:50:00Z'), send });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /Want to name them\?/);
  const marked = db.queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE type = ?`, ['owner_morning_report_naming_shown']);
  assert.equal(marked?.n, 0, 'an unconverted box never writes the shown mark');
});

test('DEC8 WS18: four cards across two specialties read as ONE named department', async () => {
  // Four finished cards, all under departments that home in Marketing & Growth
  // (marketing + paid-advertisement), plus one under a client-created team.
  const when = new Date('2026-12-12T17:00:00Z').toISOString();
  for (const [i, dept] of ['marketing', 'paid-advertisement', 'social-media', 'communications'].entries()) {
    seedTask(`t-mkt-${i}`, { status: 'done', department: dept, title: `Card ${i}`, completedAt: when });
  }
  seedTask('t-custom', { status: 'done', department: 'book club', title: 'Pick the book', completedAt: when });

  const { sent, send } = sentMessages();
  const result = await report.runOwnerMorningReport({ now: new Date('2026-12-13T12:50:00Z'), send });
  assert.equal(result.sent, 1);
  const text = sent[0];
  // One line for the whole department, never four specialty spellings.
  assert.match(text, /- Head Of Marketing & Growth: 4 done\./);
  assert.doesNotMatch(text, /- Marketing:/);
  assert.doesNotMatch(text, /paid-advertisement|social-media|communications/i);
  // A client's own department keeps exactly the name it was given.
  assert.match(text, /- Book club: Pick the book\./);
  assert.doesNotMatch(text, /Head Of Book club/);
  // E1's checker over the exact bytes that were sent.
  const { checkPlainMessage } = await import('../../src/lib/plain-message');
  assert.deepEqual(checkPlainMessage(text).problems, []);
});

test('DEC8 WS18: a named head is shown exactly as the roster names it', async () => {
  // The box roster carries a name: the report uses it, never a bare label.
  const oc = fs.mkdtempSync(path.join(os.tmpdir(), 'core18-roster-'));
  fs.writeFileSync(path.join(oc, 'openclaw.json'), JSON.stringify({
    agents: { list: [{ id: 'dept-marketing-growth', name: 'Head Of Marketing & Growth - Tom' }] },
  }));
  const saved = process.env.OPENCLAW_ROOT;
  process.env.OPENCLAW_ROOT = oc;
  try {
    const when = new Date('2026-12-14T17:00:00Z').toISOString();
    seedTask('t-named', { status: 'done', department: 'marketing', title: 'Name test', completedAt: when });
    const { sent, send } = sentMessages();
    await report.runOwnerMorningReport({ now: new Date('2026-12-15T12:50:00Z'), send });
    assert.match(sent[0], /- Head Of Marketing & Growth - Tom: Name test\./);
  } finally {
    if (saved === undefined) delete process.env.OPENCLAW_ROOT;
    else process.env.OPENCLAW_ROOT = saved;
  }
});
