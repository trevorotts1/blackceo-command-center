/**
 * ws16a-gateway-down-release.test.ts — DEC8 ROW F4 / WS16-a.
 *
 * THE DEFECT (row F4, status BUILT-BUT-BROKEN):
 *   "Cards do not stay blocked after the gateway is back." Live evidence on the
 *   operator Mac: 49 cards blocked (oldest October 6), 15 social cards stopped
 *   at 11:24 AM in one morning, nobody told. Cause: at the retry cap the
 *   dispatcher blocked the card with `next_dispatch_eligible_at = NULL`
 *   (task-dispatcher.ts cap branch) and NOTHING ever wrote a next-try time for
 *   that class again; `block-explanations.ts:64` labels `gateway_down` "fixes
 *   itself", so the stop also sent nothing. The two halves made a silent
 *   forever-block.
 *
 * THE FIX, both halves:
 *   (k4) at the retry cap a `gateway_down` failure re-arms a 5-minute retry
 *        window instead of NULL, for up to GATEWAY_DOWN_CAP_CYCLES cycles;
 *   (k5) after the last cycle the card becomes an ordinary "our side" stop —
 *        blocked, no pending retry, exactly ONE notice (the E5 stop path);
 *   (k6) every other failure class is untouched (NULL at the cap, as before);
 *   (k7) the release job returns blocked `gateway_down` cards to their queue
 *        once the gateway has stayed healthy, bounded per card, and leaves
 *        every other blocked card alone.
 *
 *   node --import tsx --test tests/unit/ws16a-gateway-down-release.test.ts
 */

// SAFETY: mute every outbound owner channel BEFORE anything is imported.
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.MAX_DISPATCH_ATTEMPTS;
delete process.env.GATEWAY_DOWN_CAP_CYCLES;
delete process.env.GATEWAY_DOWN_RETRY_SECONDS;
delete process.env.GATEWAY_DOWN_HEALTHY_SETTLE_MS;
process.env.OPENCLAW_GATEWAY_URL = 'not-a-valid-url';
process.env.OPENCLAW_GATEWAY_TOKEN = '';

import './_isolated-db'; // MUST be first DB-reaching import (C8 guard).

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { v4 as uuidv4 } from 'uuid';
import { run, queryOne, queryAll } from '../../src/lib/db';
import {
  recordDispatchFailure,
  MAX_DISPATCH_ATTEMPTS,
  GATEWAY_DOWN_CAP_CYCLES,
  GATEWAY_DOWN_RETRY_SECONDS,
  gatewayDownCapCycle,
} from '../../src/lib/task-dispatcher';
import {
  releaseGatewayDownBlockedCards,
  __setGatewayProbeForTests,
  GATEWAY_PROBE_OK_EVENT,
  GATEWAY_DOWN_RELEASED_EVENT,
  GATEWAY_DOWN_MAX_RELEASES,
} from '../../src/lib/jobs/gateway-down-release';

const SHIPPED_CAP = 5;
const fixtureIds: string[] = [];
const AGENT_ID = 'agent-ws16a';

beforeEach(() => {
  if (fixtureIds.length > 0) {
    const ph = fixtureIds.map(() => '?').join(',');
    run(`UPDATE tasks SET archived_at = ? WHERE id IN (${ph})`, [new Date().toISOString(), ...fixtureIds]);
  }
});

function seedCard(over: {
  status?: string;
  dispatchAttempts?: number;
  blockReason?: string | null;
  ageHours?: number;
} = {}): string {
  const id = uuidv4();
  fixtureIds.push(id);
  const age = new Date(Date.now() - (over.ageHours ?? 1) * 3_600_000).toISOString();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, assigned_agent_id, workspace_id,
        business_id, dispatch_attempts, block_reason, block_needs, block_audience,
        blocked_on_human, ask, next_dispatch_eligible_at, created_at, updated_at, last_progress_at)
     VALUES (?, ?, ?, ?, 'medium', ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    [
      id,
      `WS16a card ${id.slice(0, 8)}`,
      'A description long enough for the fixture.',
      over.status ?? 'backlog',
      AGENT_ID,
      over.dispatchAttempts ?? 0,
      over.blockReason ?? null,
      over.blockReason ? 'Fixture block needs.' : null,
      over.blockReason ? 'SYSTEM' : null,
      over.blockReason ? 'operator' : null,
      over.blockReason ? 'Fixture block ask.' : null,
      age,
      age,
      age,
    ],
  );
  return id;
}

const card = (id: string) =>
  queryOne<{
    status: string;
    dispatch_attempts: number | null;
    next_dispatch_eligible_at: string | null;
    block_reason: string | null;
  }>('SELECT status, dispatch_attempts, next_dispatch_eligible_at, block_reason FROM tasks WHERE id = ?', [id])!;

const eventTypes = (id: string) =>
  queryAll<{ type: string; message: string }>(`SELECT type, message FROM events WHERE task_id = ?`, [id]);

test.before(() => {
  run(
    `INSERT OR IGNORE INTO agents (id, name, role, is_master, workspace_id) VALUES (?, ?, ?, 0, NULL)`,
    [AGENT_ID, 'WS16a Agent', 'specialist'],
  );
});

// ── (k4) A gateway_down failure at the retry cap re-arms a next try ─────────

test('(k4) at the cap a gateway_down stop sets a real next-try time instead of NULL, for the first cycles', () => {
  assert.equal(MAX_DISPATCH_ATTEMPTS, SHIPPED_CAP, 'shipped cap is the one the dispatcher blocks at');
  assert.equal(GATEWAY_DOWN_CAP_CYCLES, 3, 'shipped retry cycles per the order');

  const id = seedCard({ dispatchAttempts: SHIPPED_CAP - 1 });

  recordDispatchFailure(id, AGENT_ID, {
    reason: 'gateway_down',
    audience: 'SYSTEM',
    needs: 'OpenClaw gateway unreachable at dispatch.',
    context: 'ws16a-test',
  });

  const row = card(id);
  assert.equal(row.status, 'backlog', 'the card STAYS in its queue — a gateway outage is not the card\'s fault');
  assert.equal(row.dispatch_attempts, SHIPPED_CAP, 'the attempt is counted');
  assert.ok(row.next_dispatch_eligible_at, 'a next-try time EXISTS — pre-fix this was NULL (the live defect)');
  const waitMs = Date.parse(row.next_dispatch_eligible_at!) - Date.now();
  assert.ok(waitMs > 0, 'the next try is in the future');
  assert.ok(
    waitMs <= GATEWAY_DOWN_RETRY_SECONDS * 1000 + 5_000,
    `the next try is within the ${GATEWAY_DOWN_RETRY_SECONDS}s retry window, got ${waitMs}ms`,
  );
  assert.equal(row.block_reason, null, 'no block metadata is written for a retry cycle');

  // One deferred attempt row, no task_blocked row.
  const types = eventTypes(id).map((e) => e.type);
  assert.equal(types.filter((t) => t === 'task_dispatch_deferred').length, 1, 'the retry is recorded');
  assert.equal(types.filter((t) => t === 'task_blocked').length, 0, 'and it is NOT reported as a block');
});

test('(k4b) the cycle arithmetic: every attemptCap attempts is one cycle', () => {
  assert.equal(gatewayDownCapCycle(1, 5), 1);
  assert.equal(gatewayDownCapCycle(5, 5), 1, 'the FIRST cap is cycle 1 — it retries');
  assert.equal(gatewayDownCapCycle(6, 5), 2, 'a second cap is cycle 2 — it retries');
  assert.equal(gatewayDownCapCycle(10, 5), 2);
  assert.equal(gatewayDownCapCycle(15, 5), 3, 'cycle 3 is the last retry cycle');
  assert.equal(gatewayDownCapCycle(16, 5), 4, 'cycle 4 is past the limit — blocks');
});

// ── (k5) After the last cycle it is an ordinary "our side" stop ─────────────

test('(k5) past the last retry cycle a gateway_down failure blocks, with no pending retry and ONE notice', () => {
  const id = seedCard({ dispatchAttempts: GATEWAY_DOWN_CAP_CYCLES * SHIPPED_CAP });

  recordDispatchFailure(id, AGENT_ID, {
    reason: 'gateway_down',
    audience: 'SYSTEM',
    needs: 'OpenClaw gateway unreachable at dispatch.',
    context: 'ws16a-test',
  });

  const row = card(id);
  assert.equal(row.status, 'blocked', 'after the last cycle the card is a real stop');
  assert.equal(row.next_dispatch_eligible_at, null, 'and carries NO pending retry — the end state');
  assert.equal(row.block_reason, 'gateway_down', 'the reason names the class');

  const types = eventTypes(id).map((e) => e.type);
  assert.equal(types.filter((t) => t === 'task_blocked').length, 1, 'exactly one block alert');

  // The block routes through the E5 stop path: SYSTEM audience never reaches a
  // client channel. The notice claim is the durable one-per-stop guard.
  const notices = queryAll<{ id: string }>(
    `SELECT id FROM events WHERE task_id = ? AND type = 'task_blocked'`,
    [id],
  );
  assert.equal(notices.length, 1, 'exactly one notice is claimed for the stop');
});

// ── (k6) Every other failure class is untouched ─────────────────────────────

test('(k6) a non-gateway class at the cap still blocks with NULL — the fix is class-scoped', () => {
  const id = seedCard({ dispatchAttempts: SHIPPED_CAP - 1 });

  recordDispatchFailure(id, AGENT_ID, {
    reason: 'no_specialist_runtime',
    audience: 'SYSTEM',
    needs: 'No runtime for this department.',
    context: 'ws16a-test',
  });

  const row = card(id);
  assert.equal(row.status, 'blocked', 'a non-transient class blocks at the cap, as before');
  assert.equal(row.next_dispatch_eligible_at, null, 'no retry window is granted to any other class');
  assert.equal(row.block_reason, 'no_specialist_runtime');
});

test('(k6b) a hardBlock gateway_down still blocks immediately — non-transient stays non-transient', () => {
  const id = seedCard({ dispatchAttempts: 0 });
  recordDispatchFailure(id, AGENT_ID, {
    reason: 'gateway_down',
    audience: 'SYSTEM',
    needs: 'Fixture.',
    context: 'ws16a-test',
    hardBlock: true,
  });
  const row = card(id);
  assert.equal(row.status, 'blocked');
  assert.equal(row.next_dispatch_eligible_at, null, 'a hardBlock never re-arms a retry');
});

// ── (k7) The release job: blocked gateway cards come back when the link does ─

/** Seed a health heartbeat so the settle window is already satisfied. Heartbeats
 *  are GLOBAL (one stream per box), so an earlier test's tick leaves a fresh row
 *  behind; backdate every existing one first, then plant this test's. */
function seedHealthyFor(ms: number) {
  const at = new Date(Date.now() - ms).toISOString();
  run(`UPDATE events SET created_at = ? WHERE type = ?`, [at, GATEWAY_PROBE_OK_EVENT]);
  run(
    `INSERT INTO events (id, type, message, created_at) VALUES (?, ?, ?, ?)`,
    [uuidv4(), GATEWAY_PROBE_OK_EVENT, 'fixture heartbeat', at],
  );
}

test('(k7) with the gateway healthy, a blocked gateway_down card returns to its queue', async () => {
  __setGatewayProbeForTests(async () => ({ ok: true }));
  try {
    const id = seedCard({ status: 'blocked', dispatchAttempts: 5, blockReason: 'gateway_down' });
    seedHealthyFor(10 * 60_000); // healthy for 10 min > 5 min settle

    const result = await releaseGatewayDownBlockedCards();

    assert.equal(result.healthy, true);
    assert.equal(result.released, 1);
    assert.deepEqual(result.releasedIds, [id]);

    const row = card(id);
    assert.equal(row.status, 'backlog', 'the card is back in its queue');
    assert.equal(row.dispatch_attempts, 0, 'the burned budget is cleared — the attempts were never fair');
    assert.equal(row.block_reason, null, 'and the block metadata is gone');
    assert.equal(row.next_dispatch_eligible_at, null, 'no stale backoff window holds it');

    const releases = eventTypes(id).filter((e) => e.type === GATEWAY_DOWN_RELEASED_EVENT);
    assert.equal(releases.length, 1, 'the release is recorded durably');
    assert.match(releases[0].message, /healthy for \d+s/, 'and names the healthy window it waited on');
  } finally {
    __setGatewayProbeForTests(null);
  }
});

test('(k7b) while the gateway is down nothing is released', async () => {
  __setGatewayProbeForTests(async () => ({ ok: false }));
  try {
    const id = seedCard({ status: 'blocked', dispatchAttempts: 5, blockReason: 'gateway_down' });
    seedHealthyFor(10 * 60_000);

    const result = await releaseGatewayDownBlockedCards();
    assert.equal(result.healthy, false);
    assert.equal(result.released, 0);
    assert.equal(card(id).status, 'blocked', 'a down gateway releases nothing');
  } finally {
    __setGatewayProbeForTests(null);
  }
});

test('(k7c) a gateway that has only just come up does not release yet (the 5-minute settle)', async () => {
  __setGatewayProbeForTests(async () => ({ ok: true }));
  try {
    const id = seedCard({ status: 'blocked', dispatchAttempts: 5, blockReason: 'gateway_down' });
    seedHealthyFor(30_000); // healthy only 30s — inside the settle window

    const result = await releaseGatewayDownBlockedCards();
    assert.equal(result.healthy, true);
    assert.equal(result.released, 0, 'the settle window is not satisfied');
    assert.equal(card(id).status, 'blocked');
  } finally {
    __setGatewayProbeForTests(null);
  }
});

test('(k7d) a card blocked for ANY other reason is never released', async () => {
  __setGatewayProbeForTests(async () => ({ ok: true }));
  try {
    const gatewayCard = seedCard({ status: 'blocked', dispatchAttempts: 5, blockReason: 'gateway_down' });
    const triadCard = seedCard({ status: 'blocked', dispatchAttempts: 3, blockReason: 'triad_incomplete' });
    const otherCard = seedCard({ status: 'blocked', dispatchAttempts: 0, blockReason: 'no_specialist_runtime' });
    seedHealthyFor(10 * 60_000);

    const result = await releaseGatewayDownBlockedCards();
    assert.deepEqual(result.releasedIds, [gatewayCard]);
    assert.equal(card(triadCard).status, 'blocked', 'a triad stop is not a gateway stop');
    assert.equal(card(otherCard).status, 'blocked', 'and neither is a missing-runtime stop');
  } finally {
    __setGatewayProbeForTests(null);
  }
});

test('(k7e) the release cap: a card is released at most GATEWAY_DOWN_MAX_RELEASES times, ever', async () => {
  __setGatewayProbeForTests(async () => ({ ok: true }));
  try {
    const id = seedCard({ status: 'blocked', dispatchAttempts: 5, blockReason: 'gateway_down' });
    // Pre-burn the release budget: the card has already been released the
    // maximum number of times, and is blocked again with the same reason.
    for (let i = 0; i < GATEWAY_DOWN_MAX_RELEASES; i += 1) {
      run(
        `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
        [uuidv4(), GATEWAY_DOWN_RELEASED_EVENT, id, `prior release ${i + 1}`, new Date().toISOString()],
      );
    }
    seedHealthyFor(10 * 60_000);

    const result = await releaseGatewayDownBlockedCards();
    assert.equal(result.released, 0, 'at the cap nothing is released');
    assert.deepEqual(result.cappedIds, [id], 'and the card is reported as capped, not dropped silently');
    assert.equal(card(id).status, 'blocked', 'it stays a stop with a human owed the next move');
  } finally {
    __setGatewayProbeForTests(null);
  }
});

test('(k7f) an owner-killed gateway card is never released', async () => {
  __setGatewayProbeForTests(async () => ({ ok: true }));
  try {
    const id = seedCard({ status: 'blocked', dispatchAttempts: 5, blockReason: 'gateway_down' });
    run(`UPDATE tasks SET killed_at = ? WHERE id = ?`, [new Date().toISOString(), id]);
    seedHealthyFor(10 * 60_000);

    const result = await releaseGatewayDownBlockedCards();
    assert.equal(result.released, 0, 'a killed card stays dead (Rule R12)');
    assert.equal(card(id).status, 'blocked');
  } finally {
    __setGatewayProbeForTests(null);
  }
});

test('(k7g) one successful tick writes the durable health heartbeat the next tick reads', async () => {
  __setGatewayProbeForTests(async () => ({ ok: true }));
  try {
    const before = queryAll<{ id: string }>(`SELECT id FROM events WHERE type = ?`, [GATEWAY_PROBE_OK_EVENT]).length;
    await releaseGatewayDownBlockedCards();
    const after = queryAll<{ id: string }>(`SELECT id FROM events WHERE type = ?`, [GATEWAY_PROBE_OK_EVENT]).length;
    assert.equal(after, before + 1, 'each healthy tick leaves one heartbeat row');
  } finally {
    __setGatewayProbeForTests(null);
  }
});
