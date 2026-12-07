/**
 * e6-four-blocks-not-clients-problem.test.ts — DEC6 unit E6, report A14 (D2), A9, A4, A3.
 *
 * Four stops that were never the client's problem are removed:
 *   (a) "who is this for?" unanswered at the deadline → go with the recommendation,
 *       tell the client ONCE, keep the answer correctable (never a red Blocked).
 *   (b) no model fits → use the box's configured fallback for that kind of work;
 *       ask the owner only when none exists.
 *   (c) "procedure still being written" → "Getting ready" and keep retrying; the
 *       card must NOT be `blocked` at the attempt cap while authoring is in flight.
 *   (d) "card not ready yet" while the fix is running → same.
 *
 * FAIL-FIRST: against origin/main none of the four hold.
 *   (a) `applyRecommendedAudienceAtDeadline` does not exist, and the dispatcher's
 *       deadline branch calls blockForOwnerConfirm in the hard-hold departments.
 *   (b) `resolveSovereignDefault` is never consulted at the gate, so any
 *       sovereignty violation blocks even when a configured fallback exists.
 *   (c)/(d) `recordDispatchFailure` has no `holdNotBlock`, so the cap lands
 *       status='blocked' unconditionally; `isAuthoringInFlight` does not exist.
 *
 *   node --import tsx --test tests/unit/e6-four-blocks-not-clients-problem.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'bc-e6-')),
  'mission-control.test.db',
);
process.env.DATABASE_PATH = TMP_DB;
// Hermetic: never attempt a real Telegram send in test.
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
// No live gateway socket/timer from the module graph.
process.env.OPENCLAW_GATEWAY_URL = 'not-a-valid-url';
process.env.OPENCLAW_GATEWAY_TOKEN = '';

type DbModule = typeof import('../../src/lib/db');
let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let queryAll: DbModule['queryAll'];
let closeDb: DbModule['closeDb'];

type TasksModule = typeof import('../../src/lib/tasks');
let T: TasksModule;

type DispatcherModule = typeof import('../../src/lib/task-dispatcher');
let D: DispatcherModule;

let n = 0;
const nextId = (p: string) => `${p}-${++n}`;

test.before(async () => {
  const db = await import('../../src/lib/db');
  run = db.run;
  queryOne = db.queryOne;
  queryAll = db.queryAll;
  closeDb = db.closeDb;
  db.getDb(); // run migrations
  T = await import('../../src/lib/tasks');
  D = await import('../../src/lib/task-dispatcher');
});

test.after(() => {
  try { closeDb(); } catch { /* ignore */ }
  try { fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true }); } catch { /* ignore */ }
});

/** A task with no persona bundle, so only the pieces under test can act on it. */
function seedTask(id: string, extra: { department?: string | null; status?: string } = {}): void {
  const now = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, assigned_agent_id,
                        workspace_id, business_id, department, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'medium', NULL, NULL, NULL, ?, ?, ?)`,
    [
      id,
      'Write the launch announcement for the spring sale',
      'Promotional campaign for the spring sale.',
      extra.status ?? 'backlog',
      extra.department ?? null,
      now,
      now,
    ],
  );}

function statusOf(id: string): string | undefined {
  return queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id])?.status;
}

function eventsFor(id: string, type: string): { message: string }[] {
  return queryAll<{ message: string }>(
    'SELECT message FROM events WHERE task_id = ? AND type = ? ORDER BY created_at',
    [id, type],
  );
}

// ── (a) the deadline goes with the recommendation and tells the client once ───

test('[E6a] an unanswered audience question past the deadline goes with the recommendation and sends ONE notice', async () => {
  const id = nextId('task-deadline');
  seedTask(id);

  const sends: string[] = [];
  const sendAsk = (_taskId: string, text: string) => {
    sends.push(text);
    return 'telegram' as const;
  };
  const rescoreCalls: string[] = [];
  const rescore = async (_taskId: string, _desc: string, _dept: string, label: string) => {
    rescoreCalls.push(label);
    return { rescored: true, bundle: null };
  };

  const decision: TasksModule['AUDIENCE_CONFIRM_DEADLINE_MS'] extends never ? never : Parameters<TasksModule['applyRecommendedAudienceAtDeadline']>[1] = {
    hold: false,
    state: 'deadline_fallback',
    reason: 'unconfirmed past deadline',
    audienceLabel: 'Women entrepreneurs in the coaching community',
    candidates: ['Women entrepreneurs in the coaching community'],
    prompt: 'Likely answer for "who will read this?": "Women entrepreneurs in the coaching community".',
    firstHold: false,
  };

  const result = await T.applyRecommendedAudienceAtDeadline(id, decision, rescore, sendAsk);

  assert.ok(result, 'the recommendation must resolve — a named reader or a gate label is always present');
  assert.equal(result!.label, 'Women entrepreneurs in the coaching community');
  assert.equal(sends.length, 1, 'exactly ONE client notice, not a question and not a block');
  assert.match(sends[0], /went ahead for Women entrepreneurs in the coaching community/, 'the notice names the audience it went with');
  assert.match(sends[0], /change it on the card/, 'the notice keeps the correction path open');
  assert.equal(rescoreCalls.length, 1, 'the voice is re-scored for the audience it went with');

  const row = queryOne<{ audience_source: string | null; audience_label: string | null }>(
    'SELECT audience_source, audience_label FROM tasks WHERE id = ?',
    [id],
  );
  assert.equal(row?.audience_source, 'best_guess', 'the audience stays marked as a guess, so it stays correctable');
  assert.equal(row?.audience_label, 'Women entrepreneurs in the coaching community');

  assert.equal(eventsFor(id, 'audience_deadline_recommendation').length, 1, 'one operator audit row');
  assert.equal(
    statusOf(id),
    'backlog',
    'the card is NOT blocked — an unanswered question is never the client\'s problem',
  );
});

test('[E6a] the hard-hold departments no longer block on the deadline', async () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/task-dispatcher.ts'), 'utf8');
  const gateStart = src.indexOf('if (gate.state === \'deadline_fallback\')');
  assert.ok(gateStart > 0, 'the deadline branch must exist');
  const applyAt = src.indexOf('applyRecommendedAudienceAtDeadline', gateStart);
  const hardHoldAt = src.indexOf('blockForOwnerConfirm(task.id', gateStart);
  assert.ok(applyAt > 0, 'the deadline branch must consult the recommendation');
  assert.ok(
    hardHoldAt === -1 || applyAt < hardHoldAt,
    'the recommendation must run BEFORE the hard-hold branch, so an unanswered question goes ahead',
  );
});

// ── (b) a configured fallback means no block and no question ──────────────────

test('[E6b] the gate uses the box\'s configured fallback before it blocks', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/task-dispatcher.ts'), 'utf8');
  const gateStart = src.indexOf('const sovereigntyViolation: ModelSovereigntyViolation | null = checkModelSovereignty(');
  assert.ok(gateStart > 0, 'the model gate must exist');
  const fallbackAt = src.indexOf('resolveSovereignDefault(inventory, required_modality)', gateStart);
  const blockAt = src.indexOf('recordDispatchFailure(task.id, agent.id', gateStart);
  assert.ok(fallbackAt > 0, 'the gate must ask for the box\'s configured fallback');
  assert.ok(
    fallbackAt < blockAt,
    'the fallback must be tried BEFORE blocking, so a box with a fallback never asks',
  );
});

test('[E6b] with a configured fallback the resolved model is the fallback, not a block', async () => {
  // resolveSovereignDefault honours SOVEREIGN_DEFAULT_MODEL for a registered model.
  const { resolveSovereignDefault, checkModelSovereignty } = await import('../../src/lib/model-selector');
  const inventory = [
    {
      model_id: 'box-configured-fallback',
      provider: 'provider_test',
      display_name: 'Box fallback',
      capabilities: ['text'],
      is_free: false,
      tier: 2,
      enabled: true,
    },
  ] as unknown as Parameters<typeof resolveSovereignDefault>[0];

  const previous = process.env.SOVEREIGN_DEFAULT_MODEL;
  process.env.SOVEREIGN_DEFAULT_MODEL = 'box-configured-fallback';
  try {
    const picked = resolveSovereignDefault(inventory, 'text');
    assert.equal(picked, 'box-configured-fallback', 'the configured fallback wins');
    assert.equal(
      checkModelSovereignty(picked, inventory, 'text'),
      null,
      'the configured fallback passes the sovereignty gate, so no question is opened',
    );
  } finally {
    if (previous === undefined) delete process.env.SOVEREIGN_DEFAULT_MODEL;
    else process.env.SOVEREIGN_DEFAULT_MODEL = previous;
  }
});

test('[E6b] with no fallback at all the gate still asks exactly once (unchanged hardBlock path)', () => {
  const id = nextId('task-nofallback');
  seedTask(id);

  D.recordDispatchFailure(id, null, {
    reason: 'model_sovereignty_needs_owner_input',
    audience: 'OWNER',
    needs: 'No model on this box can run this kind of work, and no fallback is set for it.',
    context: 'test',
    hardBlock: true,
  });

  assert.equal(statusOf(id), 'blocked', 'with no fallback the owner is asked (the card blocks, once)');
  assert.equal(eventsFor(id, 'task_blocked').length, 1, 'exactly one question, not a ladder');
});

// ── (c)/(d) the cap is "Getting ready" while the fix is still running ────────

test('[E6c] a procedure still being written never becomes a red Blocked card at the cap', () => {
  const id = nextId('task-authoring');
  seedTask(id);
  // The cure is running: an open "Author SOP:" card for this task.
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, sop_authoring_for_task_id, created_at, updated_at)
     VALUES (?, ?, 'in_progress', 'medium', NULL, ?, ?, ?)`,
    [`author-${id}`, 'Author SOP: Write the launch announcement', id, new Date().toISOString(), new Date().toISOString()],
  );

  for (let attempt = 0; attempt < 8; attempt += 1) {
    D.recordDispatchFailure(id, null, {
      reason: 'sop_authoring_pending',
      audience: 'SYSTEM',
      needs: 'We are still writing the step-by-step procedure. Nothing is needed from you.',
      context: 'test',
      holdNotBlock: true,
    });
  }

  assert.equal(
    statusOf(id),
    'backlog',
    'the card keeps retrying and stays off the Blocked column while the procedure is being written',
  );
  assert.equal(eventsFor(id, 'task_blocked').length, 0, 'a red Blocked card is never written');
  const attempts = queryOne<{ dispatch_attempts: number }>('SELECT dispatch_attempts FROM tasks WHERE id = ?', [id]);
  assert.ok((attempts?.dispatch_attempts ?? 0) >= 8, 'the work is still being retried, not abandoned');
});

test('[E6d] a card being groomed while authoring is in flight stays off the Blocked column', () => {
  const id = nextId('task-triad');
  seedTask(id);
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, sop_authoring_for_task_id, created_at, updated_at)
     VALUES (?, ?, 'in_progress', 'medium', NULL, ?, ?, ?)`,
    [`author-${id}`, 'Author SOP: Write the launch announcement', id, new Date().toISOString(), new Date().toISOString()],
  );

  for (let attempt = 0; attempt < 4; attempt += 1) {
    D.recordDispatchFailure(id, null, {
      reason: 'triad_incomplete',
      audience: 'SYSTEM',
      needs: 'This card is still getting ready. It starts on its own once that is in place.',
      context: 'test',
      maxAttempts: 3,
      holdNotBlock: true,
    });
  }

  assert.equal(statusOf(id), 'backlog', 'past the small cap, the card is still "Getting ready", not blocked');
});

test('[E6c/d control] once the fix stops, the ordinary cap still blocks (nothing shrinks)', () => {
  const id = nextId('task-authoring-done');
  seedTask(id);
  // The authoring card has finished; no cure is running any more.
  run(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, sop_authoring_for_task_id, created_at, updated_at)
     VALUES (?, ?, 'done', 'medium', NULL, ?, ?, ?)`,
    [`author-${id}`, 'Author SOP: Write the launch announcement', id, new Date().toISOString(), new Date().toISOString()],
  );

  for (let attempt = 0; attempt < 3; attempt += 1) {
    D.recordDispatchFailure(id, null, {
      reason: 'triad_incomplete',
      audience: 'SYSTEM',
      needs: 'This card is still getting ready.',
      context: 'test',
      maxAttempts: 3,
    });
  }

  assert.equal(statusOf(id), 'blocked', 'a card with no cure running still parks at the cap, so nothing is silently abandoned');
});
