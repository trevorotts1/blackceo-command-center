/**
 * WFC CC-02 — GET /api/departments carries a `department` field per returned
 * specialty, resolved from the shared ten-department map landed by CC-01
 * (src/lib/routing/department-groups.ts). Every existing field is unchanged:
 * id, emoji, name and headTitle keep their prior values, `role` stays
 * write-only, and an unknown (client-created) identity resolves to `custom`.
 *
 * Drives the REAL GET handler against an isolated temp DB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wfc-cc02-'));
process.env.DATABASE_PATH = path.join(TMP_DIR, 'mission-control.test.db');

type DbModule = typeof import('../../src/lib/db');
type RouteModule = typeof import('../../src/app/api/departments/route');
let db: ReturnType<DbModule['getDb']>;
let closeDb: DbModule['closeDb'];
let GET: RouteModule['GET'];

const NOW = '2026-01-01T00:00:00.000Z';

test.before(async () => {
  const dbMod = (await import('../../src/lib/db')) as DbModule;
  closeDb = dbMod.closeDb;
  db = dbMod.getDb(); // full migration chain against the temp DB

  db.prepare(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
  ).run(NOW, NOW);

  const insert = db.prepare(
    `INSERT INTO workspaces (id, name, slug, icon, description, sort_order, company_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run('ws-marketing', 'Marketing', 'marketing', '📣', 'Growth', 10, 'default');
  insert.run('ws-sales', 'Sales', 'sales', '🤝', 'Pipeline', 20, 'default');
  insert.run('ws-billing', 'Billing', 'billing-finance', '🧾', 'Invoices', 30, 'default');
  insert.run('ws-unknown', 'Custom Team', 'my-custom-team', '', 'Client-created', 40, 'default');

  // A registered head agent must keep supplying headTitle unchanged.
  db.prepare(
    `INSERT INTO agents (id, workspace_id, name, role, description, specialist_type, status, avatar_emoji, is_master)
     VALUES ('agent-head-sales', 'ws-sales', 'Nova', 'Sales Head', 'Heads Sales', 'permanent', 'standby', '🤝', 0)`,
  ).run();
  db.prepare(`UPDATE workspaces SET head_agent_id = 'agent-head-sales' WHERE id = 'ws-sales'`).run();

  const route = (await import('../../src/app/api/departments/route')) as RouteModule;
  GET = route.GET;
});

test.after(() => {
  try {
    if (typeof closeDb === 'function') closeDb();
  } catch {
    /* best-effort */
  }
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

async function readDepartments(): Promise<Array<Record<string, unknown>>> {
  const res = (await GET()) as unknown as Response;
  const body = (await res.json()) as { success: boolean; departments: Array<Record<string, unknown>> };
  assert.equal(body.success, true);
  return body.departments;
}

test('every returned specialty carries its home department from the shared map', async () => {
  const departments = await readDepartments();
  const byId = new Map(departments.map((d) => [d.id, d]));
  // The boot auto-seed may add its own workspaces; assert ours are all present.
  for (const id of ['ws-marketing', 'ws-sales', 'ws-billing', 'ws-unknown']) {
    assert.ok(byId.has(id), `missing fixture workspace ${id}`);
  }
  assert.equal(byId.get('ws-marketing')!.department, 'marketing-growth');
  assert.equal(byId.get('ws-sales')!.department, 'sales-partnerships');
  assert.equal(byId.get('ws-billing')!.department, 'finance-legal');
  assert.equal(byId.get('ws-unknown')!.department, 'custom');
});

test('existing fields are unchanged and a registered head agent still supplies headTitle', async () => {
  const departments = await readDepartments();
  const byId = new Map(departments.map((d) => [d.id, d]));

  const marketing = byId.get('ws-marketing')!;
  assert.equal(marketing.emoji, '📣');
  assert.equal(marketing.name, 'Marketing');
  assert.equal(marketing.headTitle, 'Head of Marketing');

  assert.equal(byId.get('ws-sales')!.headTitle, 'Nova');

  // The empty icon falls back to the default emoji; `role` is write-only.
  assert.equal(byId.get('ws-unknown')!.emoji, '📁');
  for (const d of departments) assert.equal('role' in d, false);
});
