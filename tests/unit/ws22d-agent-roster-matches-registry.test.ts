/**
 * WS22-d — the Command Center's agent list matches the real roster.
 * Status rows A4 (main agent is the CEO, is_master = 1), A6 ("Head Of ..."
 * spelling), F6 (414 agent records for 70 agents).
 *
 * Fails on `main`:
 *   - `agents.is_active` does not exist (migration 189), so a database shaped
 *     like the Mac's keeps returning 414 rows for 70 registered agents.
 *   - `is_master` is 0 on every row.
 *   - "Head of App Development" keeps the small "of".
 *
 * Passes on the branch: on a seeded database shaped like the Mac's, the active
 * count equals the registered count, exactly one row is master, and a converted
 * fixture has no "Head of" with a small "o".
 *
 * Isolation: `_isolated-db` (imported FIRST) points DATABASE_PATH at a unique
 * temp file per process.
 * Runs via the Node built-in test runner under tsx (`npm run test:unit`).
 */

import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { getDb, run, queryAll } from '../../src/lib/db';
import { runMigrations } from '../../src/lib/db/migrations';
import {
  reconcileAgentRoster,
  registeredIdForRow,
  canonicalHeadName,
  mainRegistryId,
  type RegistryEntry,
} from '../../src/lib/agents/roster-reconcile';
import { GET as agentsGET } from '../../src/app/api/agents/route';

const DB = () => getDb();

/** Run the real migration chain so `agents.is_active` (189) lands. */
runMigrations(DB());

/** Rewind to the pre-189 shape so the first test can prove the migration. */
function dropIsActive(): void {
  const cols = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  if (cols.includes('is_active')) {
    // SQLite refuses to DROP a column an index names, so the index goes first.
    DB().exec('DROP INDEX IF EXISTS idx_agents_is_active');
    DB().exec('ALTER TABLE agents DROP COLUMN is_active');
  }
  DB().prepare("DELETE FROM _migrations WHERE id = '189'").run();
}

interface SeededWs {
  id: string;
  registryId: string;
  headRowId: string;
}

/**
 * A database shaped like the Mac's: 4 workspaces, each with the CC's seeded
 * trio + head (4 rows per workspace = 16 CC rows), plus 2 rows for agents the
 * runtime stopped registering — 18 rows for 4 registered department agents.
 */
function seedMacShaped(): SeededWs[] {
  const out: SeededWs[] = [];
  const now = new Date().toISOString();
  const depts: Array<[string, string, string]> = [
    ['marketing', 'Marketing', 'Chief Marketing Officer'],
    ['sales', 'Sales', 'Sales'],
    ['app-development', 'App Development', 'Head of App Development'],
    ['billing-finance', 'Billing & Finance', 'Chief Financial Officer'],
  ];
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
    [now, now],
  );
  for (const [slug, name, registryName] of depts) {
    const headRowId = `head-agent-${slug}`;
    run(
      `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, head_agent_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'default', 10, ?, ?, ?)`,
      [slug, name, slug, `${name} dept`, '🏢', headRowId, now, now],
    );
    for (const [id, roleType] of [
      [`qc-agent-${slug}`, 'qc'],
      [`research-agent-${slug}`, 'research'],
      [`da-agent-${slug}`, 'devils-advocate'],
    ] as Array<[string, string]>) {
      run(
        `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
         VALUES (?, ?, 'Specialist', ?, ?, ?, ?)`,
        [id, `${name} Specialist`, roleType, slug, now, now],
      );
    }
    run(
      `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
       VALUES (?, ?, 'Department Head', 'leadership', ?, ?, ?)`,
      [headRowId, `${name} Department Head`, slug, now, now],
    );
    // The department agent itself: the row whose id IS the registered id.
    run(
      `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
       VALUES (?, ?, ?, 'specialist', ?, ?, ?)`,
      [`dept-${slug}`, registryName, registryName, slug, now, now],
    );
    out.push({ id: slug, registryId: `dept-${slug}`, headRowId });
  }
  // Two rows the runtime does not register (the 2026-12-06 Skill-23 pass shape).
  run(
    `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
     VALUES ('deadbeefdeadbeef', 'Healer -- Marketing', 'Healer', 'healer', 'marketing', ?, ?)`,
    [now, now],
  );
  run(
    `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
     VALUES ('feedfacefeedface', 'Deep Research Specialist -- Marketing', 'Deep Research Specialist', 'deep-research', 'marketing', ?, ?)`,
    [now, now],
  );
  return out;
}

const REGISTRY: RegistryEntry[] = [
  { id: 'main', name: 'Main' },
  { id: 'dept-marketing', name: 'Chief Marketing Officer' },
  { id: 'dept-sales', name: 'Sales' },
  { id: 'dept-app-development', name: 'Head of App Development' },
  { id: 'dept-billing-finance', name: 'Chief Financial Officer' },
];

function req(url: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, { method: 'GET' });
}

const TOTAL_SEEDED = 4 * 5 + 2; // 5 rows per workspace (trio + head + dept agent) + 2 stale

test('[WS22-d] migration 189 adds agents.is_active and every existing row starts active', () => {
  dropIsActive();
  const cols0 = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(!cols0.includes('is_active'), 'precondition: the column is absent before the migration runs');

  seedMacShaped();
  const before = (DB().prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n;
  assert.ok(before > 0, 'precondition: rows exist before the migration');

  runMigrations(DB());

  const cols = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('is_active'), 'agents.is_active must exist after migration 189');
  const inactive = (DB().prepare('SELECT COUNT(*) AS n FROM agents WHERE is_active = 0').get() as { n: number }).n;
  assert.equal(inactive, 0, 'every existing row starts active — the migration retires nobody');
  const idx = DB()
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_agents_is_active'")
    .get() as { name?: string } | undefined;
  assert.equal(idx?.name, 'idx_agents_is_active');
  // Idempotent: a second run changes nothing.
  runMigrations(DB());
  const cols2 = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  assert.equal(cols2.filter((c) => c === 'is_active').length, 1);
});

test('[WS22-d] active count equals the registered count after a reconcile on a Mac-shaped database', () => {
  const seeded = seedMacShaped();
  const before = (DB().prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n;
  assert.equal(before, TOTAL_SEEDED, 'fixture must be Mac-shaped before the reconcile');
  assert.equal(
    (DB().prepare('SELECT COUNT(*) AS n FROM agents WHERE is_active = 1').get() as { n: number }).n,
    TOTAL_SEEDED,
    'precondition: before the reconcile every row is still active (the 414-for-70 defect)',
  );

  const res = reconcileAgentRoster(DB(), REGISTRY);

  assert.equal(res.total, TOTAL_SEEDED + 1, 'the reconcile never deletes a row; it adds the one missing registered agent');
  assert.equal(res.active, 5, 'the 4 registered department rows plus the CEO row it had to create');
  assert.equal(res.created, 1, 'the CEO (main) had no row and gets one from the registry');
  assert.deepEqual(res.missingRegistered, [], 'after the pass every registered agent has a row');
  assert.equal(res.markedInactive, TOTAL_SEEDED - 4 + 0, 'only the rows no registered agent claims are retired');
  assert.equal(res.masterRowId, 'main', 'the CEO row carries is_master = 1');

  // The registered department agent row is still there and still active.
  for (const ws of seeded) {
    const row = DB()
      .prepare('SELECT is_active, workspace_id, name FROM agents WHERE id = ?')
      .get(ws.registryId) as { is_active: number; workspace_id: string; name: string };
    assert.equal(row.is_active, 1, `${ws.registryId} is a registered id and must stay active`);
    assert.equal(row.workspace_id, ws.id, 'the row keeps its department');
  }
  // A stale row is marked, never deleted.
  const stale = DB()
    .prepare("SELECT is_active, status FROM agents WHERE id = 'deadbeefdeadbeef'")
    .get() as { is_active: number; status: string } | undefined;
  assert.ok(stale, 'the stale row must still exist');
  assert.equal(stale.is_active, 0, 'a row no registered agent claims is inactive');
  assert.notEqual(stale.status, 'offline', 'the dispatch-visible status column is not repurposed');
});

test('[WS22-d] exactly one row carries is_master = 1, and it is the CEO row', () => {
  const res = reconcileAgentRoster(DB(), REGISTRY);
  const masters = DB().prepare('SELECT id FROM agents WHERE is_master = 1').all() as { id: string }[];
  assert.equal(masters.length, 1, 'exactly one master');
  assert.equal(masters[0].id, 'main');
  assert.equal(res.masterRowId, 'main');

  // A second reconcile changes nothing (idempotent) and keeps one master.
  const second = reconcileAgentRoster(DB(), REGISTRY);
  const again = DB().prepare('SELECT id FROM agents WHERE is_master = 1').all() as { id: string }[];
  assert.equal(again.length, 1);
  assert.equal(again[0].id, 'main');
  assert.equal(second.created, 0, 'the second run adds no row');
  assert.equal(second.markedInactive, 0, 'the second run retires nothing new');
});

test('[WS22-d] a converted fixture has no "Head of" with a small o', () => {
  reconcileAgentRoster(DB(), REGISTRY);
  const small = DB()
    .prepare("SELECT id, name FROM agents WHERE name LIKE '%Head of %'")
    .all() as { id: string; name: string }[];
  assert.deepEqual(small, [], 'every head row carries the runtime spelling "Head Of ..."');
  const head = DB()
    .prepare("SELECT name FROM agents WHERE id = 'head-agent-app-development'")
    .get() as { name: string };
  assert.equal(head.name, 'App Development Department Head', 'a head row the client did not name keeps its own name');
  const dept = DB()
    .prepare("SELECT name FROM agents WHERE id = 'dept-app-development'")
    .get() as { name: string };
  assert.equal(dept.name, 'Head Of App Development', 'the department agent carries the runtime spelling');
});

test('[WS22-d] GET /api/agents lists active rows only', async () => {
  reconcileAgentRoster(DB(), REGISTRY);
  // `main` is minted by the reconcile with the default workspace; give it the
  // marketing workspace so the department-scoped assertion below is exact.
  run("UPDATE agents SET workspace_id = 'marketing' WHERE id = 'main'");
  const res = await agentsGET(req('/api/agents'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { agents: Array<{ id: string }> };
  // 4 department rows + main = 5 active
  assert.equal(body.agents.length, 5, 'screens see the roster, not the table');
  const ids = body.agents.map((a) => a.id).sort();
  assert.deepEqual(ids, [
    'dept-app-development',
    'dept-billing-finance',
    'dept-marketing',
    'dept-sales',
    'main',
  ]);
  // The department-scoped form is filtered too.
  const scoped = await agentsGET(req('/api/agents?workspace_id=marketing'));
  const scopedBody = (await scoped.json()) as { agents: Array<{ id: string }> };
  assert.equal(scopedBody.agents.length, 2, 'marketing: dept-marketing + main');
});

test('[WS22-d] an empty registry never retires the workforce', () => {
  const before = queryAll<{ n: number }>('SELECT COUNT(*) AS n FROM agents')[0].n;
  const beforeActive = (DB().prepare('SELECT COUNT(*) AS n FROM agents WHERE is_active = 1').get() as { n: number }).n;
  const res = reconcileAgentRoster(DB(), []);
  assert.equal(res.markedInactive, 0);
  assert.equal(res.created, 0);
  assert.equal(res.active, beforeActive, 'an unreadable registry is not an empty roster');
  assert.equal(res.total, before, 'nothing was added or removed');
});

test('[WS22-d] helpers: exact-id matching only, and the head spelling', () => {
  const reg = new Set(['dept-marketing']);
  assert.equal(registeredIdForRow({ id: 'dept-marketing' }, reg), 'dept-marketing');
  assert.equal(registeredIdForRow({ id: 'head-agent-marketing' }, reg), null, 'a head row is not the dept agent');
  assert.equal(registeredIdForRow({ id: 'x', openclaw_agent_id: 'dept-marketing' }, reg), 'dept-marketing');
  assert.equal(registeredIdForRow({ id: 'qc-agent-marketing', workspace_id: 'marketing' }, reg), null);
  assert.equal(canonicalHeadName('Head of CRM'), 'Head Of CRM');
  assert.equal(canonicalHeadName('Head Of CRM'), 'Head Of CRM');
  assert.equal(mainRegistryId([{ id: 'master-orchestrator' }]), 'master-orchestrator');
  assert.equal(mainRegistryId([{ id: 'dept-sales' }]), null);
});
