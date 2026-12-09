/**
 * ROW G16 / WS16-a — a `gateway_down` stop actually self-heals, and when it
 * finally cannot, the client is TOLD (E5: Try again / Tell support).
 *
 * The defect (audit A-5): `block-explanations.ts` labels `gateway_down`
 * "fixes itself, send nothing". But `recordDispatchFailure`'s cap branch
 * cleared `next_dispatch_eligible_at` to NULL while `dispatch_attempts` sat at
 * the cap — and every advancer selects only `dispatch_attempts < cap`. So
 * nothing ever retried the card and nobody was told: it sat blocked forever
 * under a label that promised it would heal.
 *
 * FAIL-FIRST: on origin/main the first test observes status='blocked',
 * next_dispatch_eligible_at=NULL and zero client notice — all three assertions
 * fail there and pass on the branch. The third test pins the once-only "our
 * side" notice for the exhausted stop.
 *
 *   node --import tsx --test tests/unit/g16-gateway-selfheal-stops.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'bc-g16-')),
  'mission-control.test.db',
);
process.env.DATABASE_PATH = TMP_DB;
// Hermetic: no live socket, no real Telegram send, escalation rung off.
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_GATEWAY_URL = 'not-a-valid-url';
process.env.OPENCLAW_GATEWAY_TOKEN = '';
process.env.MAX_DISPATCH_ATTEMPTS = '3';
process.env.GATEWAY_CAP_CYCLES = '3';
delete process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST;

type DbModule = typeof import('../../src/lib/db');
let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let closeDb: DbModule['closeDb'];

type DispatcherModule = typeof import('../../src/lib/task-dispatcher');
let recordDispatchFailure: DispatcherModule['recordDispatchFailure'];
let GATEWAY_CAP_CYCLES: DispatcherModule['GATEWAY_CAP_CYCLES'];

const AGENT_ID = 'agent-g16';
const CAP = 3;

const posts: Array<Record<string, unknown>> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_u: string, init?: { body?: string }) => {
  posts.push(JSON.parse(String(init?.body ?? '{}')));
  return { ok: true } as Response;
}) as typeof globalThis.fetch;

let seq = 0;
function insertTask(): string {
  const id = `g16-${++seq}`;
  const now = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, assigned_agent_id,
                        workspace_id, business_id, dispatch_attempts, requester_chat_id,
                        requester_channel, created_at, updated_at)
     VALUES (?, ?, ?, 'backlog', 'medium', ?, NULL, NULL, 0, ?, 'telegram', ?, ?)`,
    [id, `G16 card ${seq}`, 'A card the gateway never let start.', AGENT_ID, '123456789', now, now],
  );
  return id;
}

/** Drive one full retry ladder of gateway_down failures (attempts 1..cap). */
function failLadder(taskId: string): void {
  for (let i = 0; i < CAP; i++) {
    // Pretend the previous backoff elapsed BEFORE this attempt, so the ladder
    // advances; the stamp this attempt writes is left exactly as the code
    // wrote it.
    run('UPDATE tasks SET next_dispatch_eligible_at = NULL WHERE id = ?', [taskId]);
    recordDispatchFailure(taskId, AGENT_ID, {
      reason: 'gateway_down',
      audience: 'SYSTEM',
      needs:
        'OpenClaw gateway unreachable at dispatch. Restore the gateway to release this task ' +
        '(it retries with backoff and stays visible until then).',
      context: 'test',
    });
  }
}

test.before(async () => {
  const db = await import('../../src/lib/db');
  ({ run, queryOne, closeDb } = db);
  db.getDb();
  run(
    `INSERT INTO agents (id, name, role, is_master, workspace_id) VALUES (?, ?, ?, 0, NULL)`,
    [AGENT_ID, 'G16 Agent', 'specialist'],
  );
  const dispatcher = await import('../../src/lib/task-dispatcher');
  recordDispatchFailure = dispatcher.recordDispatchFailure;
  GATEWAY_CAP_CYCLES = dispatcher.GATEWAY_CAP_CYCLES;
});

test.after(() => {
  globalThis.fetch = realFetch;
  try { closeDb(); } catch { /* already closed */ }
  fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true });
});

test('[G16] a gateway_down card at the cap is queued for a real retry, not parked forever', () => {
  const id = insertTask();
  failLadder(id);

  const task = queryOne<{
    status: string;
    dispatch_attempts: number;
    next_dispatch_eligible_at: string | null;
  }>('SELECT status, dispatch_attempts, next_dispatch_eligible_at FROM tasks WHERE id = ?', [id]);

  assert.notEqual(task!.status, 'blocked', 'while cycles remain, a gateway_down stop must NOT block the card');
  assert.ok(
    task!.next_dispatch_eligible_at,
    'a retried card MUST carry a next-try time (pre-fix this was NULL and nothing ever picked it up)',
  );
  assert.ok(
    Date.parse(task!.next_dispatch_eligible_at!) > Date.now(),
    'the next-try time must be in the future (a real backoff, not an immediate furnace)',
  );
  assert.ok(
    (task!.dispatch_attempts ?? 0) < CAP,
    'the counter must be back under the advancer cap so intake-advance can claim the card',
  );
});

test('[G16] every cycle is bounded: exactly GATEWAY_CAP_CYCLES retries, then a permanent stop', () => {
  const id = insertTask();
  assert.equal(GATEWAY_CAP_CYCLES, 3, 'the shipped cycle count is three');

  for (let cycle = 1; cycle <= GATEWAY_CAP_CYCLES; cycle++) {
    failLadder(id);
    const t = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
    assert.notEqual(t!.status, 'blocked', `cycle ${cycle} of ${GATEWAY_CAP_CYCLES} must still retry`);

    const cycles = queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'dispatch_gateway_cycle'`,
      [id],
    );
    assert.equal(cycles!.n, cycle, `cycle ${cycle} is recorded once, so the bound survives a restart`);
  }

  // One more ladder after the last cycle: this stop is now permanent.
  failLadder(id);
  const final = queryOne<{ status: string; block_reason: string | null }>(
    'SELECT status, block_reason FROM tasks WHERE id = ?',
    [id],
  );
  assert.equal(final!.status, 'blocked', 'after the last cycle the card stops for real');
  assert.equal(final!.block_reason, 'gateway_down_exhausted', 'the permanent stop is recorded under its own reason');
});

test('[G16] the permanent stop sends the client ONE "our side" notice with Try again and Tell support', () => {
  const id = insertTask();
  for (let cycle = 0; cycle <= GATEWAY_CAP_CYCLES; cycle++) failLadder(id);

  const q = queryOne<{ question: string }>(
    `SELECT question FROM owner_questions WHERE task_id = ? AND kind = 'owner_block'`,
    [id],
  );
  assert.ok(q, 'an exhausted gateway card MUST open one "our side" notice (pre-fix: nothing was sent)');
  assert.match(q!.question, /Tell support/, 'the notice offers Tell support');
  assert.match(q!.question, /Try again/, 'the notice offers Try again');
  assert.doesNotMatch(q!.question, /gateway|dispatch|SOP|runtime/, 'never a machine word');
});

test('[G16] a card blocked for a DIFFERENT reason is untouched by the gateway self-heal', () => {
  const id = insertTask();
  for (let i = 0; i < CAP; i++) {
    recordDispatchFailure(id, AGENT_ID, {
      reason: 'no_specialist_runtime',
      audience: 'SYSTEM',
      needs: 'Wire the department runtime.',
      context: 'test',
    });
    run('UPDATE tasks SET next_dispatch_eligible_at = NULL WHERE id = ?', [id]);
  }
  const t = queryOne<{ status: string; block_reason: string | null }>(
    'SELECT status, block_reason FROM tasks WHERE id = ?',
    [id],
  );
  assert.equal(t!.status, 'blocked', 'a non-gateway reason still blocks at the cap');
  assert.equal(t!.block_reason, 'no_specialist_runtime', 'its reason is not rewritten');
  const cycles = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'dispatch_gateway_cycle'`,
    [id],
  );
  assert.equal(cycles!.n, 0, 'no gateway cycle is burned by another reason');
});
