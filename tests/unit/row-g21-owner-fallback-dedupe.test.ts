/**
 * ROW G21 / CORE-17 — "two short owner messages per task", measured honestly.
 *
 * The audit's evidence for G21 was: "41 tasks had no chat address to send to",
 * counted from `requester_chat_id_missing` events. Measured on a lane copy of
 * the live database (2026-12-09): those 41 events are 28 DISTINCT tasks, each
 * task's warning written again on every ingest retry (up to 7 copies), because
 * the diagnostic block in `src/app/api/tasks/ingest/route.ts` runs even when the
 * call was DEDUPED and created no card. The signal that decides whether a task
 * can reach its owner therefore over-reports by 46%.
 *
 * The convention this route already follows for every other post-create side
 * effect is `!deduped` (slide_count, stage_slug). These tests pin the same rule
 * to the requester diagnostics:
 *
 *   g21-e1  one card, POSTed twice with the same idempotency key, writes
 *           EXACTLY ONE `requester_chat_id_missing` event. On main it writes
 *           two — the second is a duplicate about a card that was not created.
 *   g21-e2  control: two DIFFERENT tasks still write one event each, so the
 *           fix cannot silence the warning it corrects.
 *
 * The order's own acceptance sentence — "a task with no requester chat still
 * produces the two owner messages in the owner chat" — is proven by
 * tests/unit/core-17-two-owner-messages.test.ts (its seeded task carries no
 * requester columns, so it takes the owner lane) and by
 * `npm run dec6:proof --item CORE-17`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';

// ── Isolated DB + auth secret (set BEFORE @/lib/db / route are imported) ──────
const TMP_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'bc-g21-ingest-')),
  'mission-control.test.db',
);
process.env.DATABASE_PATH = TMP_DB;

const WEBHOOK_SECRET = 'test-webhook-secret-row-g21';
process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
// Keep the route's best-effort owner notification off the gateway.
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';

const RUN_ID = Math.random().toString(36).slice(2, 10);

type DbModule = typeof import('../../src/lib/db');
let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let queryAll: DbModule['queryAll'];
let closeDb: DbModule['closeDb'];

type RouteModule = typeof import('../../src/app/api/tasks/ingest/route');
let POST: RouteModule['POST'];

function sign(rawBody: string): string {
  return createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
}

function callIngest(payload: Record<string, unknown>): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const req = new NextRequest('http://localhost/api/tasks/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-signature': sign(rawBody) },
    body: rawBody,
  });
  return POST(req) as unknown as Promise<Response>;
}

function missingChatEvents(taskId: string): Array<{ message: string }> {
  return queryAll<{ message: string }>(
    `SELECT message FROM events WHERE task_id = ? AND type = 'requester_chat_id_missing'`,
    [taskId],
  );
}

test.before(async () => {
  const db = (await import('../../src/lib/db')) as DbModule;
  run = db.run;
  queryOne = db.queryOne;
  queryAll = db.queryAll;
  closeDb = db.closeDb;
  db.getDb(); // full migration chain against the temp DB

  const now = new Date().toISOString();
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
    [now, now],
  );
  run(
    `INSERT OR IGNORE INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
     VALUES (?, 'sales', 'Sales', '💰', 'default', 1, ?, ?)`,
    [`ws-sales-${RUN_ID}`, now, now],
  );
  run(
    `INSERT OR IGNORE INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
     VALUES (?, 'master-orchestrator', 'CEO', '🤖', 'default', 0, ?, ?)`,
    [`ws-ceo-${RUN_ID}`, now, now],
  );
  run(
    `INSERT OR IGNORE INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
     VALUES (?, 'general-task', 'General Task', '📋', 'default', 99, ?, ?)`,
    [`ws-general-${RUN_ID}`, now, now],
  );

  const route = (await import('../../src/app/api/tasks/ingest/route')) as RouteModule;
  POST = route.POST;
});

test.after(() => {
  try {
    if (typeof closeDb === 'function') closeDb();
  } catch {
    /* best-effort */
  }
  try {
    fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// g21-e1 — a deduped retry must not write a second warning for the same card
// ─────────────────────────────────────────────────────────────────────────────

test('a deduped ingest retry writes no second requester_chat_id_missing event (G21)', async () => {
  const key = `g21-dedupe-${RUN_ID}`;
  const payload = {
    title: `G21 dedupe ${RUN_ID}`,
    department_slug: 'sales',
    source: 'telegram',
    idempotency_key: key,
  };

  const first = await callIngest(payload);
  assert.equal(first.status, 201, 'the first call creates the card');
  const firstBody = (await first.json()) as { task_id: string; deduped: boolean };
  assert.equal(firstBody.deduped, false);

  const second = await callIngest(payload);
  assert.equal(second.status, 200, 'the retry is answered as deduped');
  const secondBody = (await second.json()) as { task_id: string; deduped: boolean };
  assert.equal(secondBody.task_id, firstBody.task_id, 'the retry resolves to the same card');

  const events = missingChatEvents(firstBody.task_id);
  assert.equal(
    events.length,
    1,
    `one card must produce exactly one warning, saw ${events.length}: ` +
      'a retry that created nothing is not a second task',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// g21-e2 — control: the warning still fires once per genuinely new card
// ─────────────────────────────────────────────────────────────────────────────

test('control: two different tasks each still write one requester_chat_id_missing event', async () => {
  const ids: string[] = [];
  for (const n of [1, 2]) {
    const res = await callIngest({
      title: `G21 control ${n} ${RUN_ID}`,
      department_slug: 'sales',
      source: 'telegram',
      idempotency_key: `g21-control-${n}-${RUN_ID}`,
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { task_id: string };
    ids.push(body.task_id);
  }
  for (const id of ids) {
    assert.equal(
      missingChatEvents(id).length,
      1,
      'a genuinely new card keeps its one warning — the fix must not silence the signal',
    );
  }
});
