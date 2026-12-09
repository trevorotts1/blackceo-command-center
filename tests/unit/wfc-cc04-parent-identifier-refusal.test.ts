/**
 * WFC CC-04 — superseded by WS11 (CC-ROUTE): a `department_slug` that is a
 * DEPARTMENT id is ACCEPTED, never refused. This file keeps the contracts
 * that survive and pins the parts of CC-04 that still hold:
 *
 *   - a department with exactly one specialty resolves to it
 *     (`sales-partnerships` -> `sales`, `personal-assistance` -> `personal-assistant`);
 *   - any other department id is accepted onto one of its own specialties —
 *     the old HTTP 422 refusal is REMOVED (WS11; see
 *     tests/unit/ws11-department-routing.test.ts for the full r1-r7 suite);
 *   - old specialty payloads route exactly as before;
 *   - a client's own team whose slug equals a department id keeps its tasks.
 *
 * Drives the REAL signed ingest POST against an isolated temp DB.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
const WEBHOOK_SECRET = 'wfc-cc04-webhook-secret';
Object.assign(process.env, {
  OPENCLAW_ROOT: path.join(root, 'openclaw'),
  OPENCLAW_WORKSPACE_ROOT: root,
  WORKSPACE_BASE_PATH: root,
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
  OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  WEBHOOK_SECRET,
});
delete process.env.GOOGLE_API_KEY;
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.OPENAI_API_KEY;

let db: typeof import('../../src/lib/db');
let POST: typeof import('../../src/app/api/tasks/ingest/route')['POST'];

const SPECIALTIES = ['marketing', 'video', 'presentations', 'web-development', 'funnels'];

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb(); // full migration chain against the temp DB
  POST = (await import('../../src/app/api/tasks/ingest/route')).POST;
  fs.mkdirSync(path.join(root, 'openclaw', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'openclaw', 'openclaw.json'), JSON.stringify({ agents: { list: [] } }));

  const company = 'default';
  db.run("INSERT OR IGNORE INTO companies(id,name,slug) VALUES('default','Default','default')");
  const slugToId: Record<string, string> = {};
  for (const slug of ['general-task', 'sales', ...SPECIALTIES]) {
    db.run('INSERT OR IGNORE INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [
      randomUUID(),
      slug,
      slug,
      company,
    ]);
    const row = db.queryOne<{ id: string }>(
      'SELECT id FROM workspaces WHERE slug = ? AND company_id = ? LIMIT 1',
      [slug, company],
    )!;
    slugToId[slug] = row.id;
  }
  db.run('UPDATE clients SET interview_complete = 0 WHERE is_self = 1');
  process.env.MC_COMPANY_ID = company;
  workspaceIds = slugToId;
});

let workspaceIds: Record<string, string>;

test.after(() => {
  db?.closeDb();
});

async function ingest(payload: Record<string, unknown>) {
  const rawBody = JSON.stringify(payload);
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  return POST(
    new NextRequest('http://localhost/api/tasks/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: rawBody,
    }),
  );
}

test('old specialty payloads route exactly as before', async () => {
  for (const specialty of SPECIALTIES) {
    const res = await ingest({
      title: `wfc cc-04 specialty ${specialty}`,
      department_slug: specialty,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, text);
    const body = (await res.json()) as { workspace_id?: string };
    assert.equal(body.workspace_id, workspaceIds[specialty], `workspace for ${specialty}`);
  }
});

test('a single-specialty department resolves to its one specialty', async () => {
  const res = await ingest({
    title: 'wfc cc-04 sales-partnerships resolves to sales',
    department_slug: 'sales-partnerships',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { workspace_id?: string };
  assert.equal(body.workspace_id, workspaceIds.sales);
});

test('a multi-specialty department is accepted onto one of its specialties (WS11)', async () => {
  const res = await ingest({
    title: 'wfc cc-04 technology-automation now accepted',
    department_slug: 'technology-automation',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string };
  const row = db.queryOne<{ department: string | null }>(
    'SELECT department FROM tasks WHERE id = ?',
    [body.task_id!],
  );
  assert.ok(
    ['web-development', 'funnels', 'app-development', 'crm', 'engineering'].includes(row!.department ?? ''),
    `technology-automation -> one of its specialties, got ${row!.department}`,
  );
});

test('every multi-specialty department id is accepted, never refused', async () => {
  const multi = [
    'leadership-planning',
    'marketing-growth',
    'creative-media',
    'technology-automation',
    'customer-success',
    'operations-delivery',
    'finance-legal',
    'quality-reliability',
  ];
  for (const department of multi) {
    const res = await ingest({
      title: `wfc cc-04 accept ${department}`,
      department_slug: department,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${department} accepted: ${text}`);
  }
});

// WFC FX-11 — MUST FIX 2. A client's own team may carry a department id as its
// slug. A real workspace wins over the parent-identifier refusal. These run last
// so the refusal tests above still see no such workspace.
function insertWorkspace(slug: string): string {
  db.run('INSERT OR IGNORE INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [
    randomUUID(),
    slug,
    slug,
    'default',
  ]);
  const row = db.queryOne<{ id: string }>(
    'SELECT id FROM workspaces WHERE slug = ? AND company_id = ? LIMIT 1',
    [slug, 'default'],
  )!;
  return row.id;
}

test('a client team whose slug equals a department id keeps its tasks', async () => {
  const workspaceId = insertWorkspace('customer-success');
  const res = await ingest({
    title: 'wfc fx-11 customer-success own team',
    department_slug: 'customer-success',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { workspace_id?: string };
  assert.equal(body.workspace_id, workspaceId);
});

test('a client team whose slug equals a single-specialty department id is not remapped', async () => {
  const workspaceId = insertWorkspace('sales-partnerships');
  const res = await ingest({
    title: 'wfc fx-11 sales-partnerships own team',
    department_slug: 'sales-partnerships',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { workspace_id?: string };
  assert.equal(body.workspace_id, workspaceId);
  assert.notEqual(body.workspace_id, workspaceIds.sales);
});
