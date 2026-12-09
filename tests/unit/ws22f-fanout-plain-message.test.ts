/**
 * WS22-f — the fan-out never sends machine text (G2, G14).
 *
 * The one live notice (card T-868B3D, 2:28 AM Eastern Dec 8) was built by
 * `composeFanoutMessage` from the raw `block_needs` operator instruction and
 * failed the plain-words checker 7 ways: three sentences over 15 words, grade
 * 6.5, a file path, the banned word "QC", and no action the client can take.
 * `trust-engine.ts` never called `checkPlainMessage`.
 *
 * On main:
 *   - `composeFanoutMessage` ends with "(ref CODE)" and calls no checker, so a
 *     blocked card whose `block_needs` holds a path and "QC" composes text that
 *     fails the checker;
 *   - `loadOpenFanoutItems` puts that `block_needs` into `best_next_step`;
 *   - `fanOutOpenItems` sends the failing text unchanged.
 * On the branch:
 *   - the composed text passes the checker and ends with `Code: <code>`;
 *   - a message built by hand that fails is replaced by the fixed plain
 *     sentence and the failure is logged as a `fanout_plain_failed` event;
 *   - the real card T-868B3D is rebuilt on a lane DB copy and its before/after
 *     text is printed in the ticket.
 *
 * Node built-in test runner under tsx. Every send is a stub: no message is sent.
 * DATABASE_PATH is a throwaway file set BEFORE `@/lib/db` is imported.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-ws22f-')), 'mission-control.test.db');
process.env.DATABASE_PATH = TMP_DB;
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111';
process.env.DISABLE_QC_AUTO_SCORER = 'true';

type Db = typeof import('../../src/lib/db');
type TE = typeof import('../../src/lib/jobs/trust-engine');
type PM = typeof import('../../src/lib/plain-message');
let db: Db;
let te: TE;
let pm: PM;

const OWNER_CHAT = '555000111';
const TASK_CHAT = '777000222';

/** The real T-868B3D `block_needs`, verbatim from the live row (Oct 19 16:52). */
const REAL_NEEDS =
  'Owner action required: QC failure is un-reroutable (executor cannot influence: '
  + '/Volumes/mac mini m4/Downloads/GHL updates/wf/lanes/GHL-200-lane/evidence/W44/GU-174/changed-files.txt '
  + 'is empty (0 bytes) — must contain the complete changed-file list with line counts.)';
const REAL_TITLE = 'GU-174 — Re-pin the V4 path gate to post-fix source without weakening it';

function insertBlockedCard(id: string, over: { needs?: string; reason?: string; title?: string } = {}): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, created_at, updated_at,
       requester_chat_id, block_audience, block_needs, block_reason)
     VALUES (?, ?, 'blocked', 'medium', NULL, ?, ?, ?, 'OWNER', ?, ?)`,
    [id, over.title ?? REAL_TITLE, now, now, TASK_CHAT, over.needs ?? REAL_NEEDS, over.reason ?? 'QC-UNROUTEABLE'],
  );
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
  db.run('DELETE FROM events');
  db.run('DELETE FROM owner_questions');
  db.run('DELETE FROM tasks');
});

test('[22-f] the composer ends with the checker\'s Code line, and a raw-needs card composes plain text', () => {
  // Seed the real card, then load it exactly as the sweep does.
  insertBlockedCard('868b3d54-9399-4946-966c-aadcb473c1d5');
  const loaded = te.loadOpenFanoutItems().find((i) => i.item_id.startsWith('blocked:'));
  assert.ok(loaded, 'the blocked card is an open fan-out item');
  assert.doesNotMatch(loaded!.best_next_step, /QC|~\//, 'no QC, no path in the client step');
  const text = te.composeFanoutMessage(loaded!);
  assert.match(text, /\n\nCode: T-[0-9A-F]{6}$/, 'ends with the Code line the reply door matches');
  assert.deepEqual(pm.checkPlainMessage(text).problems, [], `composed text is plain:\n${text}`);
  // The exact before-shape is what main shipped; prove the checker rejects it.
  const mainShape = [
    `What happened: "${REAL_TITLE}" is paused waiting on you.`,
    'Why it matters: The work stays paused until you answer.',
    `Best next step: Reply YES to go with this: ${REAL_NEEDS}`,
    'Other choices: Or reply in your own words with what you want instead.',
    `(ref ${loaded!.code})`,
  ].join('\n\n');
  assert.ok(pm.checkPlainMessage(mainShape).problems.length > 0, 'main\'s shape fails the checker (the defect)');
});

test('[22-f] a known machine reason is translated through block-explanations, not sent raw', () => {
  insertBlockedCard('aaaaaa11-1111-4111-8111-111111111111', { reason: 'gateway_down' });
  const item = te.loadOpenFanoutItems().find((i) => i.item_id.startsWith('blocked:aaaaaa'));
  assert.ok(item);
  assert.match(item!.what_happened, /Our link to your assistants was down/);
  const text = te.composeFanoutMessage(item!);
  assert.deepEqual(pm.checkPlainMessage(text).problems, []);
});

test('[22-f] every send passes the checker; a failing message is replaced by the fixed sentence and logged once', () => {
  const sent: string[] = [];
  // A hand-built item whose text cannot pass: raw path + banned word.
  const bad = {
    item_id: 'blocked:xxx', code: 'T-XXX111', kind: 'blocked_task' as const,
    title: REAL_TITLE, task_id: null as string | null,
    what_happened: 'QC failed on /Volumes/a/b.txt',
    why_it_matters: 'It waits.',
    best_next_step: 'Reply YES to go with this: /Volumes/a/b.txt',
    other_choices: 'Say what you want instead.',
  };
  te.fanOutOpenItems([bad], { send: (_t, m) => { sent.push(m); return true; } });
  assert.equal(sent.length, 1, 'exactly one owner-chat send (no task id -> owner chat only)');
  assert.deepEqual(pm.checkPlainMessage(sent[0]).problems, [], 'the sent text is plain');
  assert.doesNotMatch(sent[0], /QC|~\/|\/Volumes/, 'no machine text reached the client');
  const logged = db.queryAll<{ message: string }>("SELECT message FROM events WHERE type = 'fanout_plain_failed'");
  assert.equal(logged.length, 1, 'the failure is logged once');
  assert.match(logged[0].message, /T-XXX111/);
});

test('[22-f] the guarded composer leaves a passing message byte-identical', () => {
  insertBlockedCard('bbbbbb22-2222-4222-8222-222222222222');
  const item = te.loadOpenFanoutItems().find((i) => i.item_id.startsWith('blocked:bbbbbb'))!;
  const composed = te.composeFanoutMessage(item);
  assert.equal(te.guardedFanoutMessage(item, composed), composed);
  assert.equal(db.queryAll("SELECT 1 FROM events WHERE type = 'fanout_plain_failed'").length, 0, 'nothing logged for a pass');
});
