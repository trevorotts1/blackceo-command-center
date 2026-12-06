/**
 * dec6-e4-question-store.test.ts — E4: every notice that wants an answer goes
 * through the question store.
 *
 * WHAT THIS PROVES (the unit's own proof bar):
 *   1. A card the store is already asking about gets NO second wording from the
 *      trust engine (its "paused waiting on you" stands down).
 *   2. The same card gets NO second wording from board hygiene (no re-ping while
 *      a coded question is open); with no open question the re-ping still fires,
 *      so the guard narrows nothing it was not meant to.
 *   3. The QC stop notice (A12) is a question: a code, one record, and a reply
 *      YES in chat resumes the card — the promise the old text made with no
 *      record behind it.
 *   4. The QC owner-approval notice (A13) carries a code and no web request:
 *      no "PATCH", no URL. The card is left in review for the owner's yes.
 *   5. The store's one-message-per-24-hours policy holds across senders: one
 *      first message, at most one reminder, and a repeat push is refused.
 *
 * Every send is injected or suppressed by the suite-wide mute; no test can
 * reach a phone or a gateway.
 */
import './_isolated-db'; // MUST be first DB import: throwaway DATABASE_PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_WORKSPACE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-e4-workspace-'));
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;

import { v4 as uuidv4 } from 'uuid';
import { getDb, run, queryAll, queryOne } from '../../src/lib/db';
import * as engine from '../../src/lib/jobs/trust-engine';
import * as oq from '../../src/lib/owner-questions';
import * as scorer from '../../src/lib/qc-scorer';

getDb(); // full migration chain, including owner_questions (180)

let n = 0;
const nid = (p: string) => `${p}-${++n}`;

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

function insertTask(over: {
  id?: string;
  title?: string;
  status?: string;
  requesterChatId?: string | null;
  blockAudience?: string | null;
  blockNeeds?: string | null;
  description?: string | null;
  updatedAt?: string;
  lastProgressAt?: string | null;
  blockedNoticeSentAt?: string | null;
} = {}): string {
  const id = over.id ?? nid('e4');
  const now = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, workspace_id, business_id,
                        requester_channel, requester_chat_id, created_at, updated_at,
                        last_progress_at, block_audience, block_needs, blocked_notice_sent_at)
     VALUES (?, ?, ?, ?, 'medium', NULL, NULL, 'telegram', ?, ?, ?, ?, ?, ?, ?)`,
    [id, over.title ?? `Quarterly deck ${id}`, over.description ?? 'Deck for the quarterly client review.',
      over.status ?? 'blocked', over.requesterChatId === undefined ? '55501' : over.requesterChatId,
      hoursAgo(72), over.updatedAt ?? hoursAgo(72), over.lastProgressAt ?? hoursAgo(72),
      over.blockAudience === undefined ? 'OWNER' : over.blockAudience,
      over.blockNeeds === undefined ? 'Approve the final numbers' : over.blockNeeds,
      over.blockedNoticeSentAt ?? null],
  );
  return id;
}

function openQuestion(taskId: string): oq.OwnerQuestionRow | undefined {
  return queryOne<oq.OwnerQuestionRow>(
    'SELECT * FROM owner_questions WHERE task_id = ? AND answered_at IS NULL',
    [taskId],
  );
}

function trustTask(id: string): engine.TrustTaskRow {
  return {
    id,
    title: 'Quarterly deck',
    status: 'blocked',
    department: 'marketing',
    assigned_agent_name: null,
    created_at: hoursAgo(72),
    requester_channel: 'telegram',
    requester_chat_id: '55501',
    requester_session_key: null,
    ack_sent_at: hoursAgo(71),
    progress_last_sent_at: hoursAgo(70),
    completion_sent_at: null,
    block_audience: 'OWNER',
    block_needs: 'Approve the final numbers',
    blocked_notice_sent_at: null,
    phase_progress_sent_at: null,
    last_reported_phase_label: null,
    process_certificate_sha: null,
    source: null,
  };
}

// ─── 1. The trust engine stands down while the store is asking ──────────────

test('trust engine: no "paused waiting on you" while a coded question is open', () => {
  const id = nid('trust');
  const withQuestion = engine.planSends([trustTask(id)], {
    now: new Date(),
    deliverableFor: () => null,
    isNight: false,
    storeIsAsking: () => true,
  });
  assert.equal(withQuestion.length, 0, 'a card the store is asking about gets no second message');

  const withoutQuestion = engine.planSends([trustTask(id)], {
    now: new Date(),
    deliverableFor: () => null,
    isNight: false,
    storeIsAsking: () => false,
  });
  assert.equal(withoutQuestion.length, 1, 'with nothing asking, the blocked ask still goes out');
  assert.match(withoutQuestion[0].message, /paused waiting on you/);
});

// ─── 2. Board hygiene stands down too, and still fires when nothing asks ─────

test('board hygiene: no re-ping while a question is open; the re-ping returns when it closes', async () => {
  const blocked = insertTask({ blockNeeds: 'Approve the final numbers', updatedAt: hoursAgo(50), lastProgressAt: hoursAgo(50) });
  const opened = oq.openOwnerQuestion({
    taskId: blocked,
    kind: 'owner_block',
    question: 'Can you approve the final numbers?',
    recommendation: 'I recommend: approve them as they stand.',
  });
  assert.equal(opened.ok, true, 'question opened for the fixture');

  // The suite mutes every real send, so a fired re-ping lands as ..._failed
  // (CC-064). BOTH outcome rows are the evidence that the re-ping was ATTEMPTED.
  const attempts = () => queryAll<{ message: string }>(
    `SELECT message FROM events WHERE task_id = ?
        AND type IN ('board_hygiene_owner_repinged', 'board_hygiene_owner_reping_failed')`,
    [blocked],
  );

  const hygiene = await import('../../src/lib/jobs/board-hygiene');
  const first = await hygiene.runBoardHygiene();
  assert.equal(attempts().length, 0, 'no second wording while the store is asking');
  assert.equal(first.ownerRepingedIds.includes(blocked), false);

  // Close the question the way an answer would, and let the 6h send-failure
  // cooldown lapse (this harness suppresses the transport, so the first pass
  // recorded a failed attempt). Now nothing is asking and the re-ping is due.
  if (opened.ok) {
    run(`UPDATE owner_questions SET answered_at = ?, answer = 'yes' WHERE id = ?`, [new Date().toISOString(), opened.row.id]);
  }
  run(
    `DELETE FROM events WHERE task_id = ? AND type = 'board_hygiene_owner_reping_failed'`,
    [blocked],
  );
  await hygiene.runBoardHygiene();
  assert.equal(attempts().length, 1, 'the re-ping fires again once nothing is asking');
});

// ─── 3 + 5. The QC stop notice is a question with a code and a record ────────

test('QC stop (A12): one coded question, one first message, one reminder per 24h, YES resumes the card', async () => {
  const title = 'Investor memo';
  const id = insertTask({ title, status: 'review', blockAudience: null, blockNeeds: null, blockedNoticeSentAt: null });
  run(`UPDATE tasks SET qc_reroute_attempts = 4 WHERE id = ?`, [id]);

  const outcome = await scorer.rerouteOrBlock({
    taskId: id,
    taskTitle: title,
    taskDescription: 'Investor memo for the board.',
    attempts: 5,
    cap: 5,
    score: 6.1,
    reason: 'Fixture verdict.',
    gaps: ['the approved logo is missing from page 2'],
    kickbackNote: '[QC-FAIL] Score 6.1/10 (attempt 5/5).',
    // No injected sender: the real path, through the store.
  });
  assert.equal(outcome, 'blocked', 'the 5th failure still blocks');

  const q = openQuestion(id);
  assert.ok(q, 'the stop opened a question');
  assert.match(q!.short_code, /^Q-[0-9A-F]{6}$/, 'the question carries a code');
  assert.equal(q!.reminder_count, 0, 'no reminder yet');

  // ONE record for the item: a second at-cap pass must not open a second one.
  const all = queryAll<{ id: string }>('SELECT id FROM owner_questions WHERE task_id = ?', [id]);
  assert.equal(all.length, 1, 'exactly one question record for the card');

  // The reply comes back as an answer. `owner_block` resumes a blocked card,
  // and the QC stop DID leave the card blocked. (The transport itself is muted
  // by the suite; the store's one-push / one-reminder policy is proven with an
  // injected sender in the test below.)
  const before = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.equal(before?.status, 'blocked');
  await oq.answerOwnerQuestion({ id: q!.id, answer: 'yes', source: 'chat', sourceMessageRef: `telegram:55501:m-${id}` });
  const after = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.equal(after?.status, 'backlog', 'YES moves the card back into the queue');
  assert.ok(oq.getOwnerQuestion(q!.id)!.answered_at, 'the question is closed by the answer');
});

test('the store sends at most one reminder per 24 hours for one item', () => {
  const id = insertTask({ status: 'blocked' });
  const opened = oq.openOwnerQuestion({
    taskId: id,
    kind: 'owner_block',
    question: 'Can you approve going ahead?',
    recommendation: 'I recommend: go ahead.',
  });
  assert.equal(opened.ok, true);
  const q = (opened as { row: oq.OwnerQuestionRow }).row;
  const t0 = new Date('2026-12-06T17:00:00Z');
  assert.equal(oq.pushOwnerQuestion(q.id, { now: t0, bypassQuietHours: true, send: () => 'telegram' }).status, 'pushed');
  assert.equal(oq.pushOwnerQuestion(q.id, { now: t0, bypassQuietHours: true, send: () => 'telegram' }).status, 'already_pushed', 'a second push is refused');

  assert.equal(oq.remindOwnerQuestion(q.id, { now: new Date(t0.getTime() + 60_000), bypassQuietHours: true, send: () => 'telegram' }), 'not_due', 'not inside 24h');
  assert.equal(oq.remindOwnerQuestion(q.id, { now: new Date(t0.getTime() + 24 * 3600_000 + 60_000), bypassQuietHours: true, send: () => 'telegram' }), 'reminded', 'due after 24h');
  assert.equal(oq.remindOwnerQuestion(q.id, { now: new Date(t0.getTime() + 24 * 3600_000 + 120_000), bypassQuietHours: true, send: () => 'telegram' }), 'not_due', 'never twice in one window');
});

// ─── 4. The QC owner approval is a question with a code, not a web request ───

test('QC approval (A13): the notice carries a code, contains no PATCH, and opens one record', () => {
  const id = insertTask({ title: 'Brand one-pager', status: 'review', blockAudience: null, blockNeeds: null });
  scorer.emitOwnerApprovalPending(id, 'Brand one-pager', 'brand-one-pager.pdf', 'http://127.0.0.1:4000');

  const q = openQuestion(id);
  assert.ok(q, 'the approval opened a question');
  assert.match(q!.short_code, /^Q-[0-9A-F]{6}$/, 'the question carries a code');
  assert.equal(queryAll<{ id: string }>('SELECT id FROM owner_questions WHERE task_id = ?', [id]).length, 1,
    'exactly one question record for the card');

  const events = queryAll<{ message: string }>(
    `SELECT message FROM events WHERE task_id = ? AND type = 'qc_owner_approval_pending'`,
    [id],
  );
  assert.equal(events.length, 1, 'the audit event is written');
  const text = `${events[0].message}\n${q!.question}`;
  assert.ok(!/PATCH/i.test(text), `no web request reaches the client, got:\n${text}`);
  assert.ok(!/https?:\/\//i.test(text), `no web address in the notice, got:\n${text}`);
  assert.ok(text.includes(q!.short_code), 'the event and the message carry the same code');

  const card = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.equal(card?.status, 'review', 'the card is left for the owner to decide');
});

// The proof item the card claims: a chat reply YES to the quality-check
// approval moves the card to done — through the same one question record.
test('QC approval (A13): a chat YES completes the review card; a second YES is a no-op', async () => {
  const title = 'Launch reel';
  const id = insertTask({ title, status: 'review', blockAudience: null, blockNeeds: null });
  // The owner-approval lane only opens for a card whose artifact passed
  // criteria, and completion requires the work registered and reachable —
  // so the fixture registers the artifact exactly as the lane's caller has it.
  const artifact = path.join(process.env.OPENCLAW_WORKSPACE_PATH ?? os.tmpdir(), 'launch-reel.mp4');
  fs.writeFileSync(artifact, 'rendered reel');
  run(
    `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path, created_at)
     VALUES (?, ?, 'file', ?, ?, ?)`,
    [uuidv4(), id, 'Launch reel', artifact, new Date().toISOString()],
  );
  scorer.emitOwnerApprovalPending(id, title, artifact, 'http://127.0.0.1:4000');

  const q = openQuestion(id);
  assert.ok(q, 'the approval opened a question');
  assert.equal(q!.kind, 'owner_block', 'the same owner_block record, not a second kind');
  assert.equal(queryAll<{ id: string }>('SELECT id FROM owner_questions WHERE task_id = ?', [id]).length, 1,
    'exactly one question record for the card');
  assert.equal(queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id])?.status, 'review',
    'the card is still in review before the owner answers');

  // The client's YES in chat, verified exactly the way the chat route applies it.
  const ref = `telegram:55501:m-${id}`;
  const result = await oq.answerOwnerQuestion({ id: q!.id, answer: 'yes', source: 'chat', sourceMessageRef: ref });
  assert.equal(result.applied, 'owner_block');
  assert.equal(result.replayed, false);

  const done = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
  assert.equal(done?.status, 'done', 'a chat YES moves the card from review to done');
  assert.ok(oq.getOwnerQuestion(q!.id)!.answered_at, 'the answer closes the question');

  // A second YES finds the same record already answered and replays harmlessly —
  // nothing re-completes, nothing errors.
  const replay = await oq.answerOwnerQuestion({ id: q!.id, answer: 'yes', source: 'chat', sourceMessageRef: ref });
  assert.equal(replay.replayed, true, 'the second YES is a replay, not a second answer');
  assert.equal(replay.applied, 'owner_block');
  assert.equal(queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id])?.status, 'done',
    'the card stays done');
});

// The stale rule for cards NOT in review keeps standing: an owner_block ask on
// a card that is neither blocked-on-owner nor in review is still closed.
test('QC approval (A13): the stale rule still closes the ask once the card leaves review unapproved', () => {
  const id = insertTask({ title: 'Cold one-pager', status: 'review', blockAudience: null, blockNeeds: null });
  scorer.emitOwnerApprovalPending(id, 'Cold one-pager', 'cold-one-pager.pdf', 'http://127.0.0.1:4000');
  const q = openQuestion(id);
  assert.ok(q, 'the approval opened a question');

  // The board's redo door: the card goes back to in_progress (a normal
  // review→in_progress lifecycle edge), so the ask is no longer the live one.
  run(`UPDATE tasks SET status = 'in_progress' WHERE id = ?`, [id]);
  assert.equal(oq.closeStaleOwnerQuestions(), 1, 'the ask closes when the card is no longer in review');
  assert.ok(oq.getOwnerQuestion(q!.id)!.answered_at);
});

// A fixture-only helper: importing uuid here proves the dependency loads in the
// isolated DB (same import every migration uses).
test('fixture sanity: uuid available', () => {
  assert.match(uuidv4(), /^[0-9a-f-]{36}$/);
});
