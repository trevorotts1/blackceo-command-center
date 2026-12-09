/**
 * WS22-d — the Command Center's agent list matches the real roster.
 * Status rows A4 (main agent is the CEO, is_master = 1), A6 ("Head Of ..."
 * spelling), F6 (414 agent records for 70 agents).
 *
 * Fails on `main`:
 *   - `agents.is_active` does not exist (migration 189), so a database shaped
 *     like the Mac's keeps listing every row.
 *   - `is_master` is 0 on every row.
 *   - "Head of App Development" keeps the small "of".
 *
 * Passes on the branch: on the fixture, the active count equals the registered
 * count, exactly one row is master (the CEO's), and no active name keeps a
 * small "o" in "Head of".
 *
 * Every count here is a DELTA against the state the migration chain left,
 * because the chain itself seeds workspaces and agents. Isolation:
 * `_isolated-db` (imported FIRST) points DATABASE_PATH at a unique temp file
 * per process. Runs via the Node built-in test runner under tsx.
 */

import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { getDb, run } from '../../src/lib/db';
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
const count = (sql: string, ...args: unknown[]) =>
  (DB().prepare(sql).get(...args) as { n: number }).n;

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

const now = () => new Date().toISOString();

/** Four fixture workspaces; the dept agent's row id IS the registered id. */
function seedDepartments(): void {
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
    [now(), now()],
  );
  const depts: Array<[string, string, string]> = [
    ['zz-ws22-marketing', 'ZZ WS22 Marketing', 'Chief Marketing Officer'],
    ['zz-ws22-sales', 'ZZ WS22 Sales', 'Sales'],
    ['zz-ws22-app-dev', 'ZZ WS22 App Development', 'Head of App Development'],
    ['zz-ws22-billing', 'ZZ WS22 Billing', 'Chief Financial Officer'],
  ];
  for (const [slug, name, registryName] of depts) {
    run(
      `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, '🏢', 'default', 500, ?, ?)`,
      [slug, name, slug, `${name} dept`, now(), now()],
    );
    run(
      `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
       VALUES (?, ?, ?, 'specialist', ?, ?, ?)`,
      [`dept-${slug}`, registryName, registryName, slug, now(), now()],
    );
  }
  // Two rows no registered agent claims (the 2026-12-06 Skill-23 pass shape).
  run(
    `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
     VALUES ('zz-ws22-stale-healer', 'Healer -- ZZ', 'Healer', 'healer', 'zz-ws22-marketing', ?, ?)`,
    [now(), now()],
  );
  run(
    `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, created_at, updated_at)
     VALUES ('zz-ws22-stale-deep', 'Deep Research Specialist -- ZZ', 'Deep Research Specialist', 'deep-research', 'zz-ws22-marketing', ?, ?)`,
    [now(), now()],
  );
}

function registry(): RegistryEntry[] {
  return [
    // The runtime's own id for the CEO: mainRegistryId only recognises the
    // installed vocabulary (main / master-orchestrator / main-agent).
    { id: 'main', name: 'ZZ WS22 CEO' },
    { id: 'dept-zz-ws22-marketing', name: 'Chief Marketing Officer' },
    { id: 'dept-zz-ws22-sales', name: 'Sales' },
    { id: 'dept-zz-ws22-app-dev', name: 'Head of App Development' },
    { id: 'dept-zz-ws22-billing', name: 'Chief Financial Officer' },
  ];
}

function req(url: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, { method: 'GET' });
}

/** The fixture rows this suite owns (never the chain's own seeds). */
const MINE = `(id LIKE 'zz-ws22-%' OR id LIKE 'dept-zz-ws22-%')`;

test('[WS22-d] migration 189 adds agents.is_active and every existing row starts active', () => {
  dropIsActive();
  const cols0 = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(!cols0.includes('is_active'), 'precondition: the column is absent before the migration runs');

  seedDepartments();
  const before = count('SELECT COUNT(*) AS n FROM agents');
  assert.ok(before > 0, 'precondition: rows exist before the migration');

  runMigrations(DB());

  const cols = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('is_active'), 'agents.is_active must exist after migration 189');
  assert.equal(count('SELECT COUNT(*) AS n FROM agents WHERE is_active = 0'), 0,
    'every existing row starts active — the migration retires nobody');
  const idx = DB()
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_agents_is_active'")
    .get() as { name?: string } | undefined;
  assert.equal(idx?.name, 'idx_agents_is_active');
  // Idempotent: a second run changes nothing.
  runMigrations(DB());
  const cols2 = (DB().prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  assert.equal(cols2.filter((c) => c === 'is_active').length, 1);
});

test('[WS22-d] active count equals the registered count after a reconcile', () => {
  const reg = registry();
  const registered = new Set(reg.map((e) => e.id));
  const before = count('SELECT COUNT(*) AS n FROM agents');
  const mineBefore = count(`SELECT COUNT(*) AS n FROM agents WHERE ${MINE}`);

  const res = reconcileAgentRoster(DB(), reg);

  assert.equal(count('SELECT COUNT(*) AS n FROM agents'), before + 1,
    'the reconcile never deletes a row; it adds only the one registered agent with no row');
  assert.equal(res.created, 1, 'the CEO had no row and gets one from the registry');

  // Every registered agent has an active row, and no other FIXTURE row is active.
  const activeRegistered = count(
    `SELECT COUNT(*) AS n FROM agents WHERE is_active = 1 AND id IN (${[...registered].map(() => '?').join(',')})`,
    ...registered,
  );
  assert.equal(activeRegistered, reg.length, 'every registered agent is active');
  // The MINE pattern covers the four fixture department rows and the two stale
  // ones; the CEO row is the runtime id `main`, which the pattern does not match.
  const activeMine = count(`SELECT COUNT(*) AS n FROM agents WHERE is_active = 1 AND ${MINE}`);
  assert.equal(activeMine, 4, 'the four fixture department rows are active; the two stale ones are not');
  assert.ok(mineBefore >= 6, 'precondition: the fixture rows were seeded');

  // The stale rows are marked, never deleted, and the dispatch status is untouched.
  const stale = DB()
    .prepare("SELECT is_active, status FROM agents WHERE id = 'zz-ws22-stale-healer'")
    .get() as { is_active: number; status: string } | undefined;
  assert.ok(stale, 'the stale row must still exist');
  assert.equal(stale.is_active, 0, 'a row no registered agent claims is inactive');
  assert.notEqual(stale.status, 'offline', 'the dispatch-visible status column is not repurposed');
  assert.deepEqual(res.missingRegistered, [], 'after the pass every registered agent has a row');
  assert.equal(res.masterRowId, 'main', 'the CEO row carries is_master = 1');
});

test('[WS22-d] exactly one row carries is_master = 1, and it is the CEO row', () => {
  const reg = registry();
  const first = reconcileAgentRoster(DB(), reg);
  const masters = DB().prepare('SELECT id FROM agents WHERE is_master = 1').all() as { id: string }[];
  assert.equal(masters.length, 1, 'exactly one master');
  assert.equal(masters[0].id, 'main');
  assert.equal(first.masterRowId, 'main');

  // A second reconcile changes nothing (idempotent) and keeps one master.
  const second = reconcileAgentRoster(DB(), reg);
  const again = DB().prepare('SELECT id FROM agents WHERE is_master = 1').all() as { id: string }[];
  assert.equal(again.length, 1);
  assert.equal(again[0].id, 'main');
  assert.equal(second.created, 0, 'the second run adds no row');
  assert.equal(second.markedInactive, 0, 'the second run retires nothing new');
});

test('[WS22-d] no active name keeps "Head of" with a small o', () => {
  reconcileAgentRoster(DB(), registry());
  const active = DB()
    .prepare('SELECT id, name FROM agents WHERE is_active = 1')
    .all() as { id: string; name: string }[];
  const small = active.filter((r) => r.name.includes('Head of '));
  assert.deepEqual(small, [], 'every active head name carries "Head Of ..." (cap O)');
  const dept = DB()
    .prepare("SELECT name FROM agents WHERE id = 'dept-zz-ws22-app-dev'")
    .get() as { name: string };
  assert.equal(dept.name, 'Head Of App Development', 'the department agent carries the runtime spelling');
});

test('[WS22-d] GET /api/agents lists active rows only', async () => {
  reconcileAgentRoster(DB(), registry());
  const res = await agentsGET(req('/api/agents'));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { agents: Array<{ id: string; is_active?: number }> };
  assert.ok(body.agents.length > 0);
  // No inactive row may ever be listed.
  const rows = DB()
    .prepare('SELECT COUNT(*) AS n FROM agents WHERE is_active = 0')
    .get() as { n: number };
  assert.ok(rows.n > 0, 'precondition: the fixture has inactive rows');
  const listedIds = new Set(body.agents.map((a) => a.id));
  assert.ok(!listedIds.has('zz-ws22-stale-healer'), 'an inactive row is not listed');
  assert.ok(!listedIds.has('zz-ws22-stale-deep'), 'an inactive row is not listed');
  assert.ok(listedIds.has('dept-zz-ws22-marketing'), 'an active row is listed');

  // The department-scoped form is filtered the same way.
  const scoped = await agentsGET(req('/api/agents?workspace_id=zz-ws22-marketing'));
  const scopedBody = (await scoped.json()) as { agents: Array<{ id: string }> };
  const scopedIds = scopedBody.agents.map((a) => a.id);
  assert.ok(scopedIds.includes('dept-zz-ws22-marketing'));
  assert.ok(!scopedIds.includes('zz-ws22-stale-healer'));
});

test('[WS22-d] an empty registry never retires the workforce', () => {
  const before = count('SELECT COUNT(*) AS n FROM agents');
  const beforeActive = count('SELECT COUNT(*) AS n FROM agents WHERE is_active = 1');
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

test('[WS22-d] a client custom agent and a custom department stay active', () => {
  run(
    `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
     VALUES ('zz-ws22-custom', 'ZZ WS22 Custom', 'zz-ws22-custom', 'custom', '🏢', 'default', 600, ?, ?)`,
    [now(), now()],
  );
  const ins = (id: string, role: string, rt: string, ws: string, active = 1) =>
    run(
      `INSERT OR IGNORE INTO agents (id, name, role, role_type, workspace_id, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, id, role, rt, ws, active, now(), now()],
    );
  ins('zz-ws22-uuid-0000-custom-agent', 'Custom Helper', 'specialist', 'zz-ws22-marketing');
  ins('zz-ws22-hexhead', 'ZZ Custom Department Head', 'specialist', 'zz-ws22-custom');
  // FIX-A6: heads minted by the departments route now carry role
  // "Head Of <name>" in their OWN workspace; reconcile must protect that
  // workspace exactly like the old suffix did (on main the seed head row
  // below is retired because nothing marks the workspace custom).
  run(
    `INSERT OR IGNORE INTO workspaces (id, name, slug, description, icon, company_id, sort_order, created_at, updated_at)
     VALUES ('zz-ws22-custom2', 'ZZ WS22 Custom2', 'zz-ws22-custom2', 'custom', '🏢', 'default', 610, ?, ?)`,
    [now(), now()],
  );
  ins('zz-ws22-hexhead2', 'Head Of ZZ Custom2', 'specialist', 'zz-ws22-custom2');
  ins('head-agent-zz-ws22-custom2', 'Head Of Custom2', 'specialist', 'zz-ws22-custom2');
  ins('head-agent-zz-ws22-custom', 'Head Of Custom', 'specialist', 'zz-ws22-custom');
  ins('qc-agent-zz-ws22-custom', 'QC Custom', 'specialist', 'zz-ws22-custom');
  ins('zz-ws22-wrongly-retired', 'Was Retired', 'specialist', 'zz-ws22-sales', 0);
  reconcileAgentRoster(DB(), registry());
  for (const id of ['zz-ws22-uuid-0000-custom-agent', 'zz-ws22-hexhead', 'zz-ws22-hexhead2',
    'head-agent-zz-ws22-custom2', 'head-agent-zz-ws22-custom',
    'qc-agent-zz-ws22-custom', 'zz-ws22-wrongly-retired']) {
    const r = DB().prepare('SELECT is_active FROM agents WHERE id = ?').get(id) as { is_active: number };
    assert.equal(r.is_active, 1, `${id} must stay active`);
  }
  const stale = DB().prepare("SELECT is_active FROM agents WHERE id = 'zz-ws22-stale-healer'").get() as { is_active: number };
  assert.equal(stale.is_active, 0, 'shipped stale seed rows are still retired');
});
