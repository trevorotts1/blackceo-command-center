/**
 * CC-04 follow-up (SUP-1796395900 Fable MUST FIX 2) — a department slug that is
 * also a REAL workspace of this company must route to that workspace, not 422.
 *
 * The CC-04 refusal originally fired on ANY department_slug equal to one of the
 * ten department ids, before the workspace lookup. Real clients already run
 * teams slugged exactly like departments (e.g. "customer-success"), so their
 * own tasks were refused. The refusal must now apply only when this company
 * owns no non-archived workspace with that slug.
 *
 * A. department_slug 'customer-success' + a live customer-success workspace
 *    -> 201, and the task lands in that workspace.
 * B. department_slug 'finance-legal' + no such workspace
 *    -> 201 (WS11 CC-ROUTE): the department is ACCEPTED and the task records
 *       one of its specialties. The old 422 "is a department, not a specialty"
 *       answer is removed by WS11 — see tests/unit/ws11-department-routing.test.ts.
 *
 * Drives the REAL POST handler and the FULL migration chain, same method as
 * tests/unit/ingest-requester-stamp.test.ts.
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
  fs.mkdtempSync(path.join(os.tmpdir(), 'bc-ingest-deptslug-')),
  'mission-control.test.db',
);
process.env.DATABASE_PATH = TMP_DB;

const WEBHOOK_SECRET = 'test-webhook-secret-ingest-deptslug';
process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';

const RUN_ID = Math.random().toString(36).slice(2, 10);
const CS_WS_ID = `ws-customer-success-${RUN_ID}`;

type DbModule = typeof import('../../src/lib/db');
type RouteModule = typeof import('../../src/app/api/tasks/ingest/route');
let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let closeDb: DbModule['closeDb'];
let POST: RouteModule['POST'];

function sign(rawBody: string): string {
  return createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
}

function callIngest(payload: Record<string, unknown>): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const req = new NextRequest('http://localhost/api/tasks/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-signature': sign(rawBody),
    },
    body: rawBody,
  });
  return POST(req) as unknown as Promise<Response>;
}

test.before(async () => {
  const db = (await import('../../src/lib/db')) as DbModule;
  run = db.run;
  queryOne = db.queryOne;
  closeDb = db.closeDb;
  db.getDb(); // full migration chain

  const now = new Date().toISOString();
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
    [now, now],
  );
  // The client's own team, slugged exactly like a department id (the real case).
  run(
    `INSERT OR IGNORE INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
     VALUES (?, 'customer-success', 'Customer Success', '🤝', 'default', 1, ?, ?)`,
    [CS_WS_ID, now, now],
  );
  // Fallbacks so an unrouted task has somewhere to land.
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

test('department slug that is a live workspace of this company routes there (no 422)', async () => {
  const res = await callIngest({
    title: `Client customer-success team task ${RUN_ID}`,
    department_slug: 'customer-success',
    source: 'telegram',
    idempotency_key: `deptslug-ws-${RUN_ID}`,
  });
  const body = (await res.json()) as { task_id?: string; error?: string };
  assert.equal(
    res.status,
    201,
    `a slug that is a real workspace must ingest, got ${res.status}: ${JSON.stringify(body)}`,
  );
  assert.ok(body.task_id, 'ingest must return the created task id');
  const row = queryOne<{ workspace_id: string | null; department: string | null }>(
    'SELECT workspace_id, department FROM tasks WHERE id = ?',
    [body.task_id!],
  );
  assert.ok(row, 'created task must exist');
  assert.equal(
    row!.workspace_id,
    CS_WS_ID,
    'the task must land in the client\'s own customer-success workspace',
  );
});

test('department slug with NO workspace is accepted and records a specialty (WS11)', async () => {
  const res = await callIngest({
    title: `Department task accepted ${RUN_ID}`,
    department_slug: 'finance-legal',
    source: 'telegram',
    idempotency_key: `deptslug-none-${RUN_ID}`,
  });
  const body = (await res.json()) as { task_id?: string; error?: string };
  assert.equal(res.status, 201, `a department id is accepted, got ${res.status}: ${JSON.stringify(body)}`);
  assert.ok(body.task_id, 'ingest must return the created task id');
  const row = queryOne<{ department: string | null }>(
    'SELECT department FROM tasks WHERE id = ?',
    [body.task_id!],
  );
  assert.ok(['billing-finance', 'legal'].includes(row!.department ?? ''), `specialty recorded, got ${row!.department}`);
});
