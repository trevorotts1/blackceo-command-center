/**
 * Z08 D3 — a held department head must hold EVERY split card, not just the
 * single-job one.
 *
 * The multi-job raw-intake branch built its createTaskCore object without
 * `routing_hold_reason`. With a department-addressed two-job message whose
 * head is held (here: no live head for the department in this company),
 * `departmentHeadId` is null and no hold was recorded, so createTaskCore's
 * routing gate auto-assigned the cards to some other worker instead of
 * holding them visibly. This drives the REAL ingest POST over a signed
 * NextRequest (the a13 harness shape) and asserts both cards carry
 * `dispatch_hold = 1` with `routing_reason` set.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import './_isolated-db';

process.env.DECISION_ENGINE_MODE = 'off';

const WEBHOOK_SECRET = 'test-webhook-secret-z08-split-hold';
process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';

const RUN_ID = Math.random().toString(36).slice(2, 10);
const COMPANY_ID = `z08-split-co-${RUN_ID}`;

type DbModule = typeof import('../../src/lib/db');
let run: DbModule['run'];
let queryAll: DbModule['queryAll'];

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

test.before(async () => {
  const db = (await import('../../src/lib/db')) as DbModule;
  run = db.run;
  queryAll = db.queryAll;
  db.getDb();
  process.env.MC_COMPANY_ID = COMPANY_ID;
  const now = new Date().toISOString();
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES (?, 'Z08 Split Co', ?, '{}', ?, ?)`,
    [COMPANY_ID, COMPANY_ID, now, now],
  );
  // A CEO + general-task workspace so resolveWorkspaceId lands somewhere real.
  // Deliberately NO creative-media workspace/head: department_slug=creative-media
  // addresses a department whose head is held in this company.
  run(
    `INSERT OR IGNORE INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
     VALUES (?, 'master-orchestrator', 'CEO', '🤖', ?, 0, ?, ?)`,
    [`ws-ceo-${RUN_ID}`, COMPANY_ID, now, now],
  );

  const route = (await import('../../src/app/api/tasks/ingest/route')) as RouteModule;
  POST = route.POST;
});

test.after(() => {
  delete process.env.MC_COMPANY_ID;
});

test('D3: a two-job department message with a held head holds BOTH cards', async () => {
  const res = await callIngest({
    message: `Reorder printer toner and schedule the carpet cleaning for Monday. [${RUN_ID}]`,
    department_slug: 'creative-media',
    company_id: COMPANY_ID,
  });
  const bodyText = await res.text();
  assert.equal(res.status, 201, `expected 201, got ${res.status}: ${bodyText}`);
  const body = JSON.parse(bodyText) as { task_ids?: string[] };
  assert.ok(Array.isArray(body.task_ids) && body.task_ids.length === 2,
    `two split cards expected, got ${bodyText}`);

  const rows = queryAll<{ id: string; dispatch_hold: number; routing_reason: string | null }>(
    'SELECT id, dispatch_hold, routing_reason FROM tasks WHERE id IN (?, ?)',
    body.task_ids,
  );
  assert.equal(rows.length, 2, 'both split cards exist');
  for (const row of rows) {
    assert.equal(row.dispatch_hold, 1, `card ${row.id} must be held: ${JSON.stringify(row)}`);
    assert.ok(row.routing_reason, `card ${row.id} must carry the hold reason`);
    assert.match(row.routing_reason, /creative-media|no verifiable head/);
  }
});
