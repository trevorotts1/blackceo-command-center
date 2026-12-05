/**
 * WFC P-02 (R-02) — a ten-department name never stays on a task.
 *
 * A department id stored on a task finds no specialty in the persona maps
 * (generic pool) and no SOP in its owning department (0 procedures). Agent
 * intake refused it (CC-04); task create and task edit did not. The rule now
 * lives in ONE helper, `resolveTaskDepartmentName` (src/lib/tasks.ts), and is
 * called by intake (refuse), createTaskCore (clear) and PATCH (clear):
 *
 *   1. a live client workspace with that exact slug wins;
 *   2. a ten-department name with exactly one team resolves to that team;
 *   3. any other ten-department name is CLEARED, and the router picks only
 *      inside that department's teams.
 *
 * FAIL-FIRST: with the createTaskCore call reverted, case 1 stores
 * `finance-legal` verbatim, and resolveEligibleSops over finance-legal's own
 * SOPs returns 0 — both assertions fail.
 *
 * Real createTaskCore and the real PATCH handler — never a reimplementation.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
Object.assign(process.env, {
  OPENCLAW_ROOT: path.join(root, 'openclaw'),
  OPENCLAW_WORKSPACE_ROOT: root,
  WORKSPACE_BASE_PATH: root,
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
  OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  DECISION_ENGINE_MODE: 'off',
  MC_API_TOKEN: 'wfc-p02-fixture-only',
  MC_INSTALLATION_ID: 'wfc-p02-fixture',
  MC_TENANT_REGISTRY_JSON: JSON.stringify({
    localhost: {
      tenantId: 'wfc-p02',
      companyId: 'default',
      kind: 'self',
      installationId: 'wfc-p02-fixture',
    },
  }),
});
delete process.env.OPENAI_API_KEY;
delete process.env.GOOGLE_API_KEY;
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
delete process.env.GEMINI_API_KEY;

const oldFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('P-02 fixture forbids network');
};

type DbModule = typeof import('../../src/lib/db');
let db: DbModule;
type TasksModule = typeof import('../../src/lib/tasks');
let tasks: TasksModule;
type SopsModule = typeof import('../../src/lib/sops');
let sops: SopsModule;
type DetailRouteModule = typeof import('../../src/app/api/tasks/[id]/route');
let PATCH: DetailRouteModule['PATCH'];

const TEN_IDS = [
  'leadership-planning',
  'marketing-growth',
  'sales-partnerships',
  'creative-media',
  'technology-automation',
  'customer-success',
  'operations-delivery',
  'finance-legal',
  'quality-reliability',
  'personal-assistance',
];

const RUN_ID = randomUUID().slice(0, 8);

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb(); // full migration chain on the isolated temp DB
  tasks = await import('../../src/lib/tasks');
  sops = await import('../../src/lib/sops');
  PATCH = ((await import('../../src/app/api/tasks/[id]/route')) as DetailRouteModule).PATCH;
  fs.mkdirSync(path.join(root, 'openclaw', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'openclaw', 'openclaw.json'), JSON.stringify({ agents: { list: [] } }));
});

test.after(() => {
  globalThis.fetch = oldFetch;
  try {
    db?.closeDb();
  } catch {
    /* best-effort */
  }
});

function company(name: string): string {
  const id = `${name}-${randomUUID()}`;
  db.run('INSERT INTO companies(id,name,slug) VALUES(?,?,?)', [id, name, id]);
  return id;
}

/** workspaces.slug is globally UNIQUE: one box company holds each real slug. */
function workspace(companyId: string, slug: string, name: string): string {
  const existing = db.queryOne<{ id: string; company_id: string }>(
    'SELECT id, company_id FROM workspaces WHERE slug = ?',
    [slug],
  );
  if (existing) {
    assert.equal(existing.company_id, companyId, `slug "${slug}" already belongs to another fixture company`);
    return existing.id;
  }
  db.run('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [slug, name, slug, companyId]);
  return slug;
}

/** A department workspace (slug = the team slug) with one live worker. */
function department(companyId: string, slug: string, name: string): string {
  const worker = `worker-${slug}-${RUN_ID}`;
  const wsId = workspace(companyId, slug, name);
  db.run('INSERT INTO agents(id,name,role,workspace_id,is_master,status) VALUES(?,?,?,?,0,?)', [
    worker,
    worker,
    'Specialist',
    wsId,
    'standby',
  ]);
  db.run('UPDATE agents SET openclaw_agent_id=? WHERE id=?', [`rt-${worker}`, worker]);
  fs.mkdirSync(path.join(root, 'openclaw', 'agents', `rt-${worker}`), { recursive: true });
  const configPath = path.join(root, 'openclaw', 'openclaw.json');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  cfg.agents.list.push({ id: `rt-${worker}` });
  fs.writeFileSync(configPath, JSON.stringify(cfg));
  return worker;
}

function sop(departmentSlug: string, slug: string): string {
  const id = randomUUID();
  db.run(
    `INSERT INTO sops(id,name,slug,department,steps,created_at,updated_at)
     VALUES(?,?,?,?,?,datetime('now'),datetime('now'))`,
    [id, `SOP ${slug}`, `${slug}-${randomUUID()}`, departmentSlug, JSON.stringify([{ name: 'Step' }])],
  );
  return id;
}

async function create(companyId: string, departmentName: string) {
  const result = await tasks.createTaskCore(
    {
      title: `P-02 ten-department case ${RUN_ID}-${randomUUID().slice(0, 6)}`,
      status: 'backlog',
      priority: 'medium',
      department: departmentName,
      idempotency_company_id: companyId,
      skipWindowDedup: true,
    },
    { notifyGateway: false },
  );
  assert.ok(result, 'task must be created');
  const row = db.queryOne<{ department: string | null; workspace_id: string | null; assigned_agent_id: string | null }>(
    'SELECT department, workspace_id, assigned_agent_id FROM tasks WHERE id = ?',
    [result!.task.id],
  );
  assert.ok(row, 'task row must exist');
  return { id: result!.task.id, ...row! };
}

/**
 * ONE box company for the shared slugs: General Task, Billing / Finance, Legal,
 * Sales, Marketing. No workspace is slugged `finance-legal` — a ten-department
 * name must reach the rule, not win as a client team.
 */
let box: string | undefined;
function fixture(): string {
  if (!box) {
    box = company('p02-box');
    workspace(box, 'general-task', 'General Task');
    department(box, 'billing-finance', 'Billing / Finance');
    department(box, 'legal', 'Legal');
    department(box, 'sales', 'Sales');
    department(box, 'marketing', 'Marketing');
  }
  return box;
}

const FINANCE_SOPS: string[] = [];
function financeSops(): string[] {
  if (FINANCE_SOPS.length === 0) {
    FINANCE_SOPS.push(sop('billing-finance', 'p02-invoices'), sop('legal', 'p02-contracts'));
  }
  return FINANCE_SOPS;
}

// ── 1. THE PROVE — finance-legal is never stored; its SOP pool is non-empty ─
test('[P-02] a task created with department finance-legal stores a team name or nothing, never finance-legal', async () => {
  const co = fixture();
  financeSops();

  const row = await create(co, 'finance-legal');
  assert.notEqual(row.department, 'finance-legal', 'the ten-department name must never be stored on a task');
  if (row.department !== null) {
    assert.ok(
      ['billing-finance', 'legal'].includes(row.department),
      `a stored value must be one of finance-legal's teams, got "${row.department}"`,
    );
  }
  // If routing ran, the assignment is one of that department's teams only.
  if (row.assigned_agent_id) {
    const assigned = db.queryOne<{ slug: string }>(
      'SELECT w.slug FROM agents a JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = ?',
      [row.assigned_agent_id],
    );
    assert.ok(
      ['billing-finance', 'legal'].includes(assigned?.slug ?? ''),
      `the router may only pick inside finance-legal's teams, got "${assigned?.slug}"`,
    );
  }

  // The SOP pool over finance-legal's OWN procedures: 0 when the department id
  // was stored raw (the reported fault), >0 for every value the rule allows.
  const own = db.queryAll<sops.SOP>(
    `SELECT * FROM sops WHERE deleted_at IS NULL AND id IN (?, ?)`,
    financeSops(),
  );
  const pool = sops.resolveEligibleSops(own, {
    title: 'Draft the vendor contract',
    description: null,
    department: row.department,
  });
  assert.ok(pool.eligible.length > 0, 'resolveEligibleSops for the stored value must return more than 0 procedures');
});

// ── 2. A single-team department resolves to its team ─────────────────────────
test('[P-02] a one-team department id resolves to its team on create', async () => {
  const co = fixture();
  for (const [id, team] of [
    ['sales-partnerships', 'sales'],
    ['personal-assistance', 'personal-assistant'],
  ] as const) {
    const row = await create(co, id);
    assert.notEqual(row.department, id, `${id} must never be stored as a department`);
    assert.equal(row.department, team, `${id} must resolve to ${team}`);
  }
});

// ── 3. A real client team slugged like a department wins ─────────────────────
test('[P-02] a live client workspace with the department slug keeps that name', async () => {
  // workspaces.slug is globally UNIQUE, so this fixture's client team is the one
  // row ever slugged finance-legal (the box fixture above creates none). This
  // company deliberately has no general-task lane, so nothing else collides.
  const co = company('p02-own-team');
  workspace(co, 'finance-legal', 'Finance & Legal (client team)');

  const row = await create(co, 'finance-legal');
  assert.equal(row.department, 'finance-legal', 'a real workspace named finance-legal is a team, not a department id');
});

// ── 4. Router limit — a marketing title cannot escape a cleared department ──
test('[P-02] a cleared department limits the automatic pick to that department\'s teams', async () => {
  const co = fixture();
  const { routeTaskDecision } = await import('../../src/lib/routing/department-router');
  const decision = await routeTaskDecision({
    title: 'Launch the paid advertisement campaign, design the social media creatives and write the email sequence',
    description: null,
    priority: 'medium',
    company_id: co,
    department_teams: ['billing-finance', 'legal'],
  });
  if (decision.status === 'assigned') {
    const slug = db.queryOne<{ slug: string }>(
      'SELECT slug FROM workspaces WHERE id = ?',
      [decision.routing.workspaceId],
    )?.slug;
    assert.notEqual(slug, 'marketing', 'a cleared department must never route to an unrelated team');
    assert.ok(
      ['billing-finance', 'legal', 'general-task'].includes(slug ?? ''),
      `the pick must stay inside the cleared department (or its catch-all), got "${slug}"`,
    );
  } else {
    assert.notEqual(decision.status, 'assigned');
  }
});

// ── 5. Edit door — PATCH never stores a ten-department name either ──────────
test('[P-02] PATCH department finance-legal stores a team name or nothing, never finance-legal', async () => {
  const co = fixture();
  const created = await create(co, '');
  assert.equal(created.department, null);

  const patch = (body: Record<string, unknown>) => {
    const req = new NextRequest(`http://localhost/api/tasks/${created.id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        host: 'localhost',
        authorization: 'Bearer wfc-p02-fixture-only',
      },
      body: JSON.stringify(body),
    });
    return PATCH(req, { params: Promise.resolve({ id: created.id }) }) as unknown as Promise<Response>;
  };

  const res = await patch({ department: 'finance-legal' });
  const bodyText = await res.clone().text();
  assert.equal(res.status, 200, `expected 200, got ${res.status}. Body: ${bodyText}`);
  const row = db.queryOne<{ department: string | null }>('SELECT department FROM tasks WHERE id = ?', [created.id]);
  assert.notEqual(row?.department, 'finance-legal', 'the edit door must never store the ten-department name');
  if (row?.department !== null) {
    assert.ok(['billing-finance', 'legal'].includes(row!.department!), `unexpected stored value "${row!.department}"`);
  }

  // A real team on edit still stores as itself.
  const res2 = await patch({ department: 'legal' });
  assert.equal(res2.status, 200, await res2.clone().text());
  assert.equal(
    db.queryOne<{ department: string | null }>('SELECT department FROM tasks WHERE id = ?', [created.id])?.department,
    'legal',
  );
});

// ── 0. Sanity — the ten ids are exactly the ones this rule governs ──────────
test('[P-02] the ten department ids are the rule\'s scope', async () => {
  const groups = await import('../../src/lib/routing/department-groups');
  assert.deepEqual(groups.DEPARTMENTS.map((d) => d.id), TEN_IDS);
  for (const id of TEN_IDS) {
    const resolution = tasks.resolveTaskDepartmentName(id, null, 'clear');
    assert.notEqual(resolution.department, id, `${id} must never survive the clear policy`);
  }
});
