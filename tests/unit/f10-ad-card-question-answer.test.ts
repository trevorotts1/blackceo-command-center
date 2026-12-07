/**
 * F10 (DEC 6) — the Skill 75 card carries the client's question and answer.
 *
 * Four behaviours, one test each:
 *   (a) a block move may say the producer already asked in chat
 *       (`asked_in_chat: true`): the Command Center opens the owner question on
 *       the card but sends NO second message. Observable: the question row is
 *       pushed-claimed by us (`pushed_at` set, `push_delivery` NULL) instead of
 *       going through the sender and bouncing back unreleased.
 *   (b) when a card leaves blocked WITH an approval record, its owner question
 *       is closed as answered in chat (`answer_source = 'chat'`).
 *   (c) GET returns each card's question, answer, source and time.
 *   (d) for Skill 75 campaigns a missing completion proof is a WARNING on the
 *       card, not `422 SKILL75_COMPLETION_INCOMPLETE` — delivery already
 *       happened in the client's chat.
 *
 * Throwaway DB: `_isolated-db` MUST stay the FIRST import (ES imports hoist).
 */

import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { queryOne, run } from '../../src/lib/db';
import { createAdCampaign, moveAdStage } from '../../src/lib/ad-campaigns';
import { SKILL75_STAGE_SLUGS } from '../../src/lib/validation';

const DELIV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-f10-deliv-'));

function newJobId(): string {
  return `test-f10-${uuidv4()}`;
}

function cardRow(jobId: string, stageSlug: string) {
  const row = queryOne<{ id: string; status: string }>(
    'SELECT id, status FROM tasks WHERE campaign_id = ? AND stage_slug = ?',
    [jobId, stageSlug],
  );
  assert.ok(row, `card ${stageSlug} must exist`);
  return row;
}

function questionRow(cardId: string) {
  return queryOne<{
    pushed_at: string | null;
    push_delivery: string | null;
    answered_at: string | null;
    answer: string | null;
    answer_source: string | null;
    question: string;
    asked_at: string;
  }>('SELECT * FROM owner_questions WHERE task_id = ? ORDER BY asked_at DESC LIMIT 1', [cardId]);
}

function registerDeliverable(cardId: string): void {
  const file = path.join(DELIV_DIR, `${cardId}-${uuidv4().slice(0, 8)}.txt`);
  fs.writeFileSync(file, 'artifact\n');
  run(
    `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path, created_at)
     VALUES (?, ?, 'file', ?, ?, ?)`,
    [uuidv4(), cardId, 'stage artifact', file, new Date().toISOString()],
  );
}

// ---------------------------------------------------------------------------
// (a) asked_in_chat: question on the card, no second message
// ---------------------------------------------------------------------------

test('(a) asked_in_chat opens the card question without sending a second message', async () => {
  const jobId = newJobId();
  createAdCampaign({ job_id: jobId, show_name: 'Asked In Chat Show' });
  // Two separate cards: one control, one with the flag. (One OPEN question per
  // card per kind, so the same card would reuse the control's row.)
  const controlCard = cardRow(jobId, 's1-overlays');
  const card = cardRow(jobId, 's2-bodies');

  // CONTROL: an ordinary block opens the question but never claims the push
  // under the suite's muted sender — same state as any un-pushed question.
  await moveAdStage(jobId, { stage_slug: 's1-overlays', status: 'in_progress' });
  await moveAdStage(jobId, {
    stage_slug: 's1-overlays',
    status: 'blocked',
    blocked_reason: 'approval',
    blocked_on_human: 'owner',
    ask: 'Does this look right?',
  });
  const control = questionRow(controlCard.id)!;
  assert.ok(control, 'the block opened an owner question on the card');
  assert.equal(control.pushed_at, null, 'control: the push was never claimed');

  // Now the producer's own claim: it already asked in chat.
  await moveAdStage(jobId, { stage_slug: 's2-bodies', status: 'in_progress' });
  await moveAdStage(jobId, {
    stage_slug: 's2-bodies',
    status: 'blocked',
    blocked_reason: 'approval',
    blocked_on_human: 'owner',
    ask: 'Does this look right? (asked in chat)',
    asked_in_chat: true,
  });
  const asked = questionRow(card.id)!;
  assert.equal(asked.question, 'Does this look right? (asked in chat)', 'the client question sits on the card');
  assert.ok(asked.pushed_at, 'asked_in_chat: the push is claimed, so nothing is sent');
  assert.match(asked.push_delivery ?? '', /^asked_in_chat/, 'asked_in_chat: recorded as asked, not sent');
});

// ---------------------------------------------------------------------------
// (b) leaving blocked with an approval closes the question as answered in chat
// ---------------------------------------------------------------------------

test('(b) leaving blocked with an approval record closes the card question as answered in chat', async () => {
  const jobId = newJobId();
  createAdCampaign({ job_id: jobId, show_name: 'Approved In Chat Show' });
  const card = cardRow(jobId, 's2-bodies');

  await moveAdStage(jobId, { stage_slug: 's2-bodies', status: 'in_progress' });
  await moveAdStage(jobId, {
    stage_slug: 's2-bodies',
    status: 'blocked',
    blocked_reason: 'approval',
    blocked_on_human: 'owner',
    ask: 'The script is ready — ok to move on?',
    asked_in_chat: true,
  });
  assert.equal(questionRow(card.id)!.answered_at, null, 'starts open');

  await moveAdStage(jobId, {
    stage_slug: 's2-bodies',
    status: 'in_progress',
    reason: 'client said yes in chat',
    approval: {
      contract: 'skill75',
      version: 1,
      kind: 'approval',
      artifact_kind: 'script',
      revision: 1,
      decision: 'approved',
      approver: 'requester-001',
      decided_at: new Date().toISOString(),
    },
  });

  const closed = questionRow(card.id)!;
  assert.ok(closed.answered_at, 'the owner question is closed');
  assert.equal(closed.answer_source, 'chat', 'closed as answered in chat');
  assert.match(closed.answer ?? '', /approved/i, 'the answer names the approval decision');
});

// ---------------------------------------------------------------------------
// (c) GET returns each card's question, answer, source and time
// ---------------------------------------------------------------------------

test('(c) GET returns each card question with its answer, source and time', async () => {
  const jobId = newJobId();
  createAdCampaign({ job_id: jobId, show_name: 'Question Read Show' });
  const card = cardRow(jobId, 's3-headlines');

  await moveAdStage(jobId, { stage_slug: 's3-headlines', status: 'in_progress' });
  await moveAdStage(jobId, {
    stage_slug: 's3-headlines',
    status: 'blocked',
    blocked_reason: 'decision',
    blocked_on_human: 'owner',
    ask: 'Which headline do you want?',
    asked_in_chat: true,
  });
  await moveAdStage(jobId, {
    stage_slug: 's3-headlines',
    status: 'in_progress',
    approval: {
      contract: 'skill75',
      version: 1,
      kind: 'approval',
      artifact_kind: 'script',
      revision: 1,
      decision: 'approved',
      approver: 'requester-001',
      decided_at: new Date().toISOString(),
    },
  });

  const { GET } = await import('../../src/app/api/ad-campaigns/[id]/route');
  const res = await GET(new NextRequest(`http://localhost/api/ad-campaigns/${jobId}`), {
    params: Promise.resolve({ id: jobId }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    card_questions?: Array<{
      card_id: string;
      stage_slug: string | null;
      question: string;
      answer: string | null;
      answer_source: string | null;
      asked_at: string;
      answered_at: string | null;
    }>;
  };
  assert.ok(Array.isArray(body.card_questions), 'GET carries card_questions');
  const q = body.card_questions!.find((r) => r.card_id === card.id);
  assert.ok(q, 'the card question is present');
  assert.equal(q!.stage_slug, 's3-headlines');
  assert.equal(q!.question, 'Which headline do you want?');
  assert.ok(q!.asked_at, 'asked_at present');
  assert.ok(q!.answered_at, 'answered_at present');
  assert.equal(q!.answer_source, 'chat');
  assert.ok(q!.answer, 'answer present');
});

// ---------------------------------------------------------------------------
// (d) Skill 75 missing completion proof = warning, not 422
// ---------------------------------------------------------------------------

test('(d) a Skill 75 epic done with missing proof completes with a warning instead of 422', async () => {
  const jobId = newJobId();
  createAdCampaign({
    job_id: jobId,
    show_name: 'Warning Not Refusal Show',
    stages: SKILL75_STAGE_SLUGS.map((slug) => ({ slug, title: slug })),
  });
  const epic = cardRow(jobId, 'epic');

  await moveAdStage(jobId, { stage_slug: 'epic', status: 'in_progress' });
  registerDeliverable(epic.id);
  await moveAdStage(jobId, { stage_slug: 'epic', status: 'review' });

  // No child stage done, no approvals, no reviewer, no census — every proof
  // the old contract demanded is missing. Delivery already happened in chat.
  const done = await moveAdStage(jobId, { stage_slug: 'epic', status: 'done' });
  assert.equal(done.status, 'done', 'the epic card reaches done');

  const campaign = queryOne<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', [jobId]);
  assert.equal(campaign!.status, 'complete', 'the campaign completes');

  const warning = queryOne<{ message: string; metadata: string | null }>(
    `SELECT message, metadata FROM task_activities
      WHERE task_id = ? AND activity_type = 'comment' AND metadata LIKE '%skill75_completion_warning%'
      ORDER BY created_at DESC LIMIT 1`,
    [epic.id],
  );
  assert.ok(warning, 'a warning is recorded on the card');
  assert.match(warning!.message, /warning/i);
  const meta = JSON.parse(warning!.metadata!) as { missing: string[] };
  assert.ok(meta.missing.length > 0, 'the warning names what proof was missing');
});
