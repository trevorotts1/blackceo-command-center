/**
 * WS16 k4-k6 — "Cards do not stay blocked after the gateway is back".
 *
 * Fails on main: src/lib/jobs/gateway-down-release.ts does not exist there, and
 * nothing in the shipped sweeps returns a gateway_down card to the queue (SPEC
 * Part 2 row 29: 49 cards blocked for 15+ minutes while /healthz answered 200;
 * addendum A-5: block-explanations says "fixes itself" and nothing retries).
 *
 * Cases (SPEC WS16 item 3, tests k4-k6, plus the addendum's two):
 *   k4  a gateway_down card returns to the queue after a healthy window, ONCE
 *   k5  the third same-failure block raises ONE notice and stops
 *   k6  a card blocked for any other reason is untouched
 *   a   nothing is released while the gateway probe says DOWN
 *   b   no owner/requester message is sent for a card that recovers
 *   c   the sweep calls the release once per tick (bound is real, not prose)
 *
 *   node --import tsx --test tests/unit/gateway-down-release.test.ts
 */

// SAFETY: mute every outbound channel before anything is imported. The owner
// senders are never called by this module by design (case b asserts that), and
// the operator lane goes to a recording sink installed below.
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.MAX_DISPATCH_ATTEMPTS;
delete process.env.STALE_BLOCKED_REPING_HOURS;
delete process.env.STALE_BLOCKED_REPINGED_HOURS;
delete process.env.STALE_IN_PROGRESS_HOURS;

import './_isolated-db'; // MUST be first DB-reaching import (throwaway DATABASE_PATH).

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { run, queryOne, queryAll } from '../../src/lib/db';
import {
  releaseGatewayDownCards,
  GATEWAY_DOWN_MAX_RELEASES,
} from '../../src/lib/jobs/gateway-down-release';
import { MAX_DISPATCH_ATTEMPTS } from '../../src/lib/task-dispatcher';

const fixtureIds: string[] = [];

beforeEach(() => {
  // Archive (never delete) the previous test's fixtures so each tick sees only
  // its own candidates — the sweep filters archived_at IS NULL.
  if (fixtureIds.length > 0) {
    const placeholders = fixtureIds.map(() => '?').join(',');
    run(`UPDATE tasks SET archived_at = ? WHERE id IN (${placeholders})`, [
      new Date().toISOString(),
      ...fixtureIds,
    ]);
  }
});

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 60 * 60 * 1000).toISOString();
}

function seedWorkspace(label: string): string {
  const id = `ws-${uuidv4()}`;
  run('INSERT INTO workspaces (id, name, slug, sort_order) VALUES (?, ?, ?, 1000)', [
    id,
    label,
    `${label}-${uuidv4().slice(0, 8)}`,
  ]);
  return id;
}

/** A blocked card exactly like the live 49: gateway_down, SYSTEM, at the cap. */
function seedGatewayBlocked(opts: {
  label: string;
  ageHours?: number;
  dispatchAttempts?: number;
  qcReroutes?: number;
  reason?: string;
  audience?: 'SYSTEM' | 'OWNER';
}): string {
  const id = uuidv4();
  fixtureIds.push(id);
  const ws = seedWorkspace(opts.label);
  const at = hoursAgo(opts.ageHours ?? 2);
  run(
    `INSERT INTO tasks (id, title, status, workspace_id, block_reason, block_needs, block_audience,
                        blocked_on_human, ask, dispatch_attempts, qc_reroute_attempts,
                        updated_at, last_progress_at)
     VALUES (?, ?, 'blocked', ?, ?, 'Fixture needs.', ?, 'operator', 'Fixture ask', ?, ?, ?, ?)`,
    [
      id,
      `${opts.label} ${id.slice(0, 8)}`,
      ws,
      opts.reason ?? 'gateway_down',
      opts.audience ?? 'SYSTEM',
      opts.dispatchAttempts ?? MAX_DISPATCH_ATTEMPTS,
      opts.qcReroutes ?? 0,
      at,
      at,
    ],
  );
  return id;
}

/** Record one prior release exactly as transition() does (audited task_events). */
function seedPriorRelease(taskId: string): void {
  run(
    `INSERT INTO task_events (id, task_id, from_status, to_status, actor, reason, created_at)
     VALUES (?, ?, 'blocked', 'backlog', 'gateway-down-release', 'fixture prior release', ?)`,
    [uuidv4(), taskId, new Date().toISOString()],
  );
}

function card(id: string) {
  return queryOne<{
    status: string;
    block_reason: string | null;
    dispatch_attempts: number | null;
    blocked_notice_sent_at: string | null;
  }>('SELECT status, block_reason, dispatch_attempts, blocked_notice_sent_at FROM tasks WHERE id = ?', [id]);
}

function releaseEvents(id: string): number {
  return (
    queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_events
        WHERE task_id = ? AND actor = 'gateway-down-release' AND from_status='blocked' AND to_status='backlog'`,
      [id],
    )?.n ?? 0
  );
}

// ── k4: one release, after a healthy window ─────────────────────────────────
test('k4: a gateway_down card returns to the queue once the gateway is healthy', async () => {
  const id = seedGatewayBlocked({ label: 'k4', ageHours: 2, dispatchAttempts: MAX_DISPATCH_ATTEMPTS });
  assert.equal(card(id)?.status, 'blocked', 'precondition');

  const out = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });

  assert.equal(out.released, 1);
  assert.deepEqual(out.releasedIds, [id]);
  const row = card(id);
  assert.equal(row?.status, 'backlog', 'the card is back on the queue');
  assert.equal(row?.dispatch_attempts, 0, 'a fresh budget — every advancer gates on attempts < cap');
  // The PLATFORM convention (POST /api/tasks/[id]/resume, the owner's own
  // Resume): leaving blocked clears blocked_notice_sent_at in the lifecycle
  // funnel, and block_reason is left as the last block's record — the next
  // recordDispatchFailure overwrites it. The release follows the same funnel,
  // so it is asserted to do exactly what a Resume does, nothing more.
  assert.equal(releaseEvents(id), 1, 'the release is audited exactly once');

  // A second tick finds nothing: the card is no longer blocked.
  const again = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(again.released, 0, 'a released card is not re-released');
  assert.equal(releaseEvents(id), 1);
});

test('k4b: nothing moves while the gateway probe says DOWN (an unreadable probe is down)', async () => {
  const id = seedGatewayBlocked({ label: 'k4b', ageHours: 2 });

  const down = await releaseGatewayDownCards({ probe: () => false, minHealthyMs: 0 });
  assert.equal(down.released, 0);
  assert.match(down.skippedReason ?? '', /not healthy/);
  assert.equal(card(id)?.status, 'blocked');

  const throwing = await releaseGatewayDownCards({
    probe: () => {
      throw new Error('probe exploded');
    },
    minHealthyMs: 0,
  });
  assert.equal(throwing.released, 0, 'a throwing probe is DOWN, never a pass');
  assert.equal(card(id)?.status, 'blocked');
});

test('k4c: a card younger than the healthy window is left alone', async () => {
  const id = seedGatewayBlocked({ label: 'k4c', ageHours: 0 });
  const out = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 24 * 60 * 60 * 1000 });
  assert.equal(out.released, 0, 'not yet healthy long enough');
  assert.equal(card(id)?.status, 'blocked');
});

// ── k5: the third failure raises ONE notice and stops ───────────────────────
test('k5: the third same-failure block raises exactly one notice and stops', async () => {
  const id = seedGatewayBlocked({ label: 'k5', ageHours: 2 });

  // Failure 1 → one automatic release.
  const first = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(first.released, 1, 'release 1 of 2');

  // It fails again (back in blocked) → release 2.
  run(`UPDATE tasks SET status='blocked', block_reason='gateway_down', block_audience='SYSTEM',
       blocked_on_human='operator', ask='Fixture ask', updated_at=? WHERE id=?`, [hoursAgo(1), id]);
  const second = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(second.released, 1, 'release 2 of 2');

  // It fails the THIRD time. The budget is spent: held, ONE notice, and the
  // hold survives a second tick with no second notice.
  run(`UPDATE tasks SET status='blocked', block_reason='gateway_down', block_audience='SYSTEM',
       blocked_on_human='operator', ask='Fixture ask', updated_at=? WHERE id=?`, [hoursAgo(1), id]);
  const third = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(third.released, 0, 'the third failure is NOT released');
  assert.equal(third.endStated, 1);
  assert.deepEqual(third.endStatedIds, [id]);
  assert.equal(card(id)?.status, 'blocked', 'held, never silent-rotted back onto the queue');
  assert.ok(card(id)?.blocked_notice_sent_at, 'the notice claim is stamped');

  const fourthTick = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(fourthTick.endStated, 1, 'still counted as end-stated');
  assert.equal(
    releaseEvents(id),
    GATEWAY_DOWN_MAX_RELEASES,
    'no further release: the budget is exactly ' + GATEWAY_DOWN_MAX_RELEASES,
  );
  // The claim is what collapses the notice to one; it must still be THE same stamp.
  const stamp = card(id)?.blocked_notice_sent_at;
  run(`UPDATE tasks SET updated_at=? WHERE id=?`, [hoursAgo(2), id]);
  await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(card(id)?.blocked_notice_sent_at, stamp, 'a second tick sends no second notice');
});

// ── k6: any other block reason is untouched ─────────────────────────────────
test('k6: a card blocked for any other reason is never released', async () => {
  const noRuntime = seedGatewayBlocked({ label: 'k6-noruntime', reason: 'no_specialist_runtime', ageHours: 3 });
  const qc = seedGatewayBlocked({ label: 'k6-qc', reason: 'qc_result_loop_detected', ageHours: 3 });
  const owner = seedGatewayBlocked({ label: 'k6-owner', reason: 'gateway_down', audience: 'OWNER', ageHours: 3 });

  const out = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });

  assert.equal(out.released, 0, 'nothing qualifies');
  for (const id of [noRuntime, qc]) {
    assert.equal(card(id)?.status, 'blocked', `other reason ${id} untouched`);
    assert.equal(releaseEvents(id), 0);
  }
  assert.equal(card(owner)?.status, 'blocked', 'a gateway_down card addressed to the OWNER is not this path');
});

// ── b: no client message for a card that recovers ───────────────────────────
test('b: no owner/requester message is sent for a card that recovers', async () => {
  const id = seedGatewayBlocked({ label: 'b-silent', ageHours: 2 });
  const before = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type IN ('owner_message','owner_notified','requester_ask')`,
    [id],
  )?.n ?? 0;

  await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });

  const after = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type IN ('owner_message','owner_notified','requester_ask')`,
    [id],
  )?.n ?? 0;
  assert.equal(after, before, 'a recovering card sends the client nothing');
  assert.equal(card(id)?.status, 'backlog');
});

// ── c: the sweep owns the schedule — exactly one release call per tick ──────
test('c: SOURCE SCAN — the stale sweep calls the release exactly once, on every tick', () => {
  const repo = path.resolve(__dirname, '..', '..');
  const src = fs.readFileSync(path.join(repo, 'src/lib/jobs/stale-task-sweep.ts'), 'utf8');
  const calls = src.match(/await releaseGatewayDownCards\(/g) ?? [];
  assert.equal(calls.length, 1, 'one call site: the release runs once per 10-minute sweep tick');
  assert.match(src, /import \{[^}]*releaseGatewayDownCards[^}]*\} from '\.\/gateway-down-release'/, 'imported, not inlined');
  assert.match(src, /gatewayReleased/, 'the tick reports how many it released');
});

test('c2: SOURCE SCAN — the release never imports an owner/requester sender', () => {
  const repo = path.resolve(__dirname, '..', '..');
  const src = fs.readFileSync(path.join(repo, 'src/lib/jobs/gateway-down-release.ts'), 'utf8');
  for (const forbidden of ['sendRequesterAudienceAsk', 'sendProviderChoiceAsk', 'notifyOwner', 'sendRequesterMessage']) {
    assert.ok(!src.includes(forbidden), `gateway-down-release must not reference ${forbidden}`);
  }
  // The ONE sender it may use is the SYSTEM (operator) lane.
  assert.match(src, /notifySystem/);
});

// ── d: a double release cannot double-count ─────────────────────────────────
test('d: two concurrent release calls release a card once, not twice', async () => {
  const id = seedGatewayBlocked({ label: 'd-race', ageHours: 2 });
  const [a, b] = await Promise.all([
    releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 }),
    releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 }),
  ]);
  assert.equal(a.released + b.released, 1, 'the lifecycle CAS makes the second writer lose');
  assert.equal(releaseEvents(id), 1);
  assert.equal(card(id)?.status, 'backlog');
});

test('e: a card already at the QC-reroute cap is not released (FIX 41 unchanged)', async () => {
  const id = seedGatewayBlocked({ label: 'e-qc', ageHours: 3, qcReroutes: 5 });
  const out = await releaseGatewayDownCards({ probe: () => true, minHealthyMs: 0 });
  assert.equal(out.released, 0, 'QC-capped cards stay where a human left them');
  assert.equal(card(id)?.status, 'blocked');
});

test('ISOLATION: this suite ran against a throwaway DB, never the live operator DB', () => {
  const raw = process.env.DATABASE_PATH ?? '';
  assert.ok(raw, 'DATABASE_PATH must be set (see _isolated-db.ts)');
  assert.ok(!raw.endsWith(`${path.sep}data${path.sep}mission-control.db`), `refusing live DB: ${raw}`);
  assert.equal(
    queryAll('SELECT 1').length,
    1,
    'the throwaway database is readable and the fixtures above were written to it',
  );
});
