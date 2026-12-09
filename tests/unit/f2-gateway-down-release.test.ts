/**
 * f2-gateway-down-release.test.ts — F2 row F4 ("FIX THE COMMAND CENTER", status
 * BUILT-BUT-BROKEN): "Cards do not stay blocked after the gateway is back".
 *
 * THE DEFECT (measured on the operator Mac, audit P5#56 / P9#R14): 49 cards sat
 * `status='blocked'` with `block_reason='gateway_down'`, the oldest since
 * October 6. 15 social cards stopped silently at 11:24 AM December 8 and nobody
 * was told. The cause is in `recordDispatchFailure`: at the attempt cap it
 * writes `next_dispatch_eligible_at = NULL` in the SAME statement that flips
 * the card to Blocked. Nothing expires, nothing retries, no code path ever
 * moves the card out of Blocked, and `block-explanations.ts` tells the owner
 * this class "fixes itself" — a false green.
 *
 * THE REPAIR this suite pins (src/lib/jobs/gateway-down-release.ts, called once
 * per tick from runStaleTaskSweep):
 *   (r1) a gateway_down block is released to backlog the moment the gateway
 *        answers — the exact live shape: blocked, next_dispatch_eligible_at NULL;
 *   (r2) the release NEVER touches dispatch_attempts (PD-TEST-063's contract:
 *        only a genuine advance may zero it) — an exhausted card is released to
 *        backlog but stays un-dispatchable until a human grants budget;
 *   (r3) while the gateway is unreachable nothing is released, and a failed
 *        release never throws into the sweep;
 *   (r4) a block of any OTHER reason is left exactly where it is;
 *   (r5) a card older than the release window is left for a human (a stale
 *        gateway_down string must not resurrect a months-old card);
 *   (r6) the sweep's own result reports what the release did.
 *
 *   node --import tsx --test tests/unit/f2-gateway-down-release.test.ts
 */
import './_isolated-db';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The gateway client is the ONLY thing stood in for: the release reads the same
// `isConnected()` the dispatcher gates on. Everything else below is the real
// shipped code against a throwaway database.
let gatewayConnected = true;
const clientPath = require.resolve('../../src/lib/openclaw/client');
require.cache[clientPath] = {
  id: clientPath,
  filename: clientPath,
  loaded: true,
  exports: {
    getOpenClawClient: () => ({
      isConnected: () => gatewayConnected,
      connect: async () => { if (!gatewayConnected) throw new Error('gateway down (fixture)'); },
    }),
  },
} as unknown as NodeModule;

process.env.DISABLE_CRON = '1';
process.env.DISABLE_BRIDGE_BOOTSTRAP = '1';
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
delete process.env.GW_RELEASE_MAX_AGE_HOURS;

const db = require('../../src/lib/db') as typeof import('../../src/lib/db');
const { runStaleTaskSweep } = require('../../src/lib/jobs/stale-task-sweep') as typeof import('../../src/lib/jobs/stale-task-sweep');
// LAZY on purpose: the module does not exist on main, and the behavioural
// assertions below must still RUN there (and fail) rather than dying at import.
type ReleaseModule = typeof import('../../src/lib/jobs/gateway-down-release');
function releaseModule(): ReleaseModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../src/lib/jobs/gateway-down-release') as ReleaseModule;
}

const fixtureIds: string[] = [];
const { run, queryOne } = db;

// ── ISOLATION (fail-closed, same rule as pd063) ────────────────────────────────
test('ISOLATION: this suite runs against a throwaway DB, never the live operator DB', () => {
  const raw = process.env.DATABASE_PATH;
  assert.ok(raw, 'DATABASE_PATH must be set for this suite (see tests/unit/_isolated-db.ts)');
  const dbPath = fs.realpathSync(path.dirname(path.resolve(raw))) + path.sep + path.basename(raw);
  const live = path.join(os.homedir(), 'data', 'mission-control.db');
  assert.notEqual(dbPath, live, 'refusing to run against the LIVE Command Center DB');
  assert.ok(
    dbPath.includes('cc-isolated-') || dbPath.startsWith(os.tmpdir()) || dbPath.startsWith('/private/'),
    `DATABASE_PATH must be a temp/isolated file, got ${dbPath}`,
  );
});

beforeEach(() => {
  db.getDb();
  if (fixtureIds.length > 0) {
    const marks = fixtureIds.map(() => '?').join(',');
    run(`UPDATE tasks SET archived_at = ? WHERE id IN (${marks})`, [new Date().toISOString(), ...fixtureIds]);
    fixtureIds.length = 0;
  }
  gatewayConnected = true;
});

after(() => { db.closeDb(); });

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString();
}

function seedWorkspace(label: string): string {
  const id = `ws-f2-${randomUUID()}`;
  run('INSERT INTO workspaces (id, name, slug, sort_order) VALUES (?, ?, ?, 1000)', [
    id, label, `${label}-${randomUUID().slice(0, 8)}`,
  ]);
  return id;
}

/** The exact live shape: blocked on gateway_down with next_dispatch_eligible_at NULL. */
function seedGatewayBlocked(opts: {
  ageHours: number; dispatchAttempts?: number; reason?: string; nullNextEligible?: boolean;
}): string {
  const id = randomUUID();
  fixtureIds.push(id);
  const ws = seedWorkspace('gateway');
  run(
    `INSERT INTO tasks (id, title, status, workspace_id, blocked_on_human, block_reason, block_needs,
                        block_audience, ask, dispatch_attempts, next_dispatch_eligible_at,
                        updated_at, last_progress_at)
     VALUES (?, ?, 'blocked', ?, 'operator', ?, 'The link to your assistants was down.', 'SYSTEM', ?,
             ?, ?, ?, ?)`,
    [
      id, `gateway ${id.slice(0, 8)}`, ws, opts.reason ?? 'gateway_down',
      'Nothing to do — it clears itself (fixture)',
      opts.dispatchAttempts ?? 5,
      opts.nullNextEligible === false ? hoursAgo(1) : null,
      hoursAgo(opts.ageHours), hoursAgo(opts.ageHours),
    ],
  );
  // The dispatcher's own cap-branch audit row (task_blocked), as it lands live.
  run(
    `INSERT INTO events (id, type, task_id, message, created_at)
     VALUES (?, 'task_blocked', ?, ?, ?)`,
    [randomUUID(), id, '[dispatch-blocked] gateway_down after 5 failed advance attempt(s)', hoursAgo(opts.ageHours)],
  );
  return id;
}

function taskRow(id: string) {
  return queryOne<{
    status: string; dispatch_attempts: number | null; next_dispatch_eligible_at: string | null;
    block_reason: string | null; block_audience: string | null; blocked_on_human: string | null; ask: string | null;
  }>('SELECT status, dispatch_attempts, next_dispatch_eligible_at, block_reason, block_audience, blocked_on_human, ask FROM tasks WHERE id = ?', [id]);
}

// ── (r0) BEHAVIOURAL, module-free: the shipped sweep itself must release ────────
// This test imports NOTHING new, so on main it RUNS and fails for the real
// reason: the sweep leaves the card in Blocked forever (the live 49-card defect).
test('(r0) the sweep releases a gateway_down card on its own — the live 49-card defect', async () => {
  const id = seedGatewayBlocked({ ageHours: 5 });
  assert.equal(taskRow(id)?.status, 'blocked', 'precondition: the card is blocked');

  await runStaleTaskSweep();

  assert.equal(
    taskRow(id)?.status,
    'backlog',
    'a gateway_down block must not survive a tick after the gateway is back (F2 row F4)',
  );
});

// ── (r1) the live shape is released ─────────────────────────────────────────────
test('(r1) a gateway_down block with no backoff is released to backlog once the gateway answers', async () => {
  const id = seedGatewayBlocked({ ageHours: 6 });
  assert.equal(taskRow(id)?.status, 'blocked', 'precondition: the card is blocked');

  const result = await releaseModule().releaseGatewayDownBlocks();

  assert.equal(result.healthy, true);
  assert.equal(result.released, 1, 'exactly the seeded card is released');
  const row = taskRow(id)!;
  assert.equal(row.status, 'backlog', 'the card no longer sits in Blocked — the live defect');
  assert.equal(row.block_reason, null, 'the block is cleared, so the notice text no longer applies');
  assert.equal(row.blocked_on_human, null);
  assert.equal(row.ask, null);
  assert.ok(row.next_dispatch_eligible_at, 'a real eligibility time is written (not NULL)');
});

// ── (r2) PD-TEST-063's contract survives ────────────────────────────────────────
test('(r2) the release never touches dispatch_attempts — an exhausted card stays un-dispatchable', async () => {
  const id = seedGatewayBlocked({ ageHours: 4, dispatchAttempts: 8 });
  await releaseModule().releaseGatewayDownBlocks();
  const row = taskRow(id)!;
  assert.equal(row.status, 'backlog', 'released so the board is honest');
  assert.equal(row.dispatch_attempts, 8, 'the consumed budget is PRESERVED, never laundered into a fresh one');
});

// ── (r3) gateway down / errors ───────────────────────────────────────────────────
test('(r3) nothing is released while the gateway is unreachable, and a failure never throws', async () => {
  const id = seedGatewayBlocked({ ageHours: 3 });
  gatewayConnected = false;
  const result = await releaseModule().releaseGatewayDownBlocks();
  assert.equal(result.healthy, false);
  assert.equal(result.released, 0);
  assert.equal(taskRow(id)?.status, 'blocked', 'a card must not be "released" while the cause is still present');

  gatewayConnected = true;
  const sweep = await runStaleTaskSweep(); // must not throw regardless
  assert.ok(sweep, 'the sweep still returns a result');
});

// ── (r4) other block reasons are left alone ─────────────────────────────────────
test('(r4) a block of another reason is left exactly where it is', async () => {
  const id = seedGatewayBlocked({ ageHours: 3, reason: 'no_specialist_runtime' });
  await releaseModule().releaseGatewayDownBlocks();
  const row = taskRow(id)!;
  assert.equal(row.status, 'blocked', 'only gateway_down is auto-released');
  assert.equal(row.block_reason, 'no_specialist_runtime', 'the reason is untouched');
});

// ── (r5) the window keeps a months-old card for a human ─────────────────────────
test('(r5) a card outside the release window is left for a human', async () => {
  const id = seedGatewayBlocked({ ageHours: releaseModule().GW_RELEASE_MAX_AGE_HOURS + 24 });
  const result = await releaseModule().releaseGatewayDownBlocks();
  assert.equal(result.released, 0, 'a stale string must not resurrect a months-old card');
  assert.equal(taskRow(id)?.status, 'blocked');
});

// ── (r6) the sweep reports the release ──────────────────────────────────────────
test('(r6) the sweep reports how many cards the release returned', async () => {
  const id = seedGatewayBlocked({ ageHours: 2 });
  const sweep = await runStaleTaskSweep();
  assert.equal(sweep.gatewayReleased, 1, 'the tick reports the release it performed');
  assert.equal(taskRow(id)?.status, 'backlog');
});
