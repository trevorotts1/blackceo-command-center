/**
 * WS11 — CC-ROUTE: the department is the unit work is routed to.
 *
 * The spec's r1-r7, driven through the REAL signed ingest POST and the REAL
 * departments GET against an isolated temp DB:
 *
 *   r1  each of the eleven department ids (ten + General) is accepted onto its
 *       head, with a specialty inside the department;
 *   r2  a marketing-worded task sent to `marketing-growth` picks a marketing
 *       specialty and resolves the SAME procedure id it resolves when sent to
 *       that specialty directly;
 *   r3  `sales-partnerships` (one specialty) resolves to `sales`;
 *   r4  every old specialty slug routes exactly as before — the table is
 *       printed and asserted, before and after are the same rows;
 *   r5  `?dry=1` writes nothing and returns {department, specialty, agent_id};
 *   r6  a custom department's slug routes to its own agent;
 *   r7  an unknown slug still goes to General.
 *
 * Plus the shared-resolver proof (change 3): a department whose specialty agent
 * is NOT on the roster answers with the HEAD from BOTH callers — the module
 * `resolveSpecialistSessionKey` and the dispatch route that imports it.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

import {
  DEPARTMENTS,
  INTERVIEW_DEPARTMENTS,
  specialtiesOf,
} from '../../src/lib/routing/department-groups';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
const WEBHOOK_SECRET = 'ws11-route-webhook-secret';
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
let GET_DEPARTMENTS: typeof import('../../src/app/api/departments/route')['GET'];

const ALL_SPECIALTIES = DEPARTMENTS.flatMap((d) => specialtiesOf(d.id));
const workspaceIds: Record<string, string> = {};
const headAgentIds: Record<string, string> = {};

/** One seed row per shipped specialty, plus General Task. */
test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  POST = (await import('../../src/app/api/tasks/ingest/route')).POST;
  GET_DEPARTMENTS = (await import('../../src/app/api/departments/route')).GET;
  fs.mkdirSync(path.join(root, 'openclaw', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, 'openclaw', 'openclaw.json'), JSON.stringify({ agents: { list: [] } }));

  db.run("INSERT OR IGNORE INTO companies(id,name,slug) VALUES('default','Default','default')");

  // Every specialty as its own workspace+agent (the box's real shape), and the
  // department head agent registered on each department's group workspace.
  // The boot auto-seed owns some of these slugs (workspaces.slug is UNIQUE), so
  // every seed is idempotent and the id is read back — and the head agents are
  // deterministic: any pre-seeded row with the same runtime id is removed first,
  // so `departmentHeadAgentId` can never answer a different row.
  function ensureWorkspace(slug: string, name = slug): string {
    db.run('INSERT OR IGNORE INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [randomUUID(), name, slug, 'default']);
    return db.queryOne<{ id: string }>('SELECT id FROM workspaces WHERE slug = ? AND company_id = ?', [slug, 'default'])!.id;
  }
  function ensureAgent(runtimeId: string, wsId: string, name: string, role: string): string {
    db.run('DELETE FROM agents WHERE openclaw_agent_id = ?', [runtimeId]);
    const agentId = randomUUID();
    db.run(
      `INSERT INTO agents(id,name,role,is_master,status,workspace_id,openclaw_agent_id)
       VALUES(?,?,?,?,?,?,?)`,
      [agentId, name, role, 0, 'standby', wsId, runtimeId],
    );
    return agentId;
  }
  for (const slug of ['general-task', ...ALL_SPECIALTIES]) {
    const wsId = ensureWorkspace(slug);
    workspaceIds[slug] = wsId;
    ensureAgent(`dept-${slug}`, wsId, `${slug} agent`, slug);
  }
  for (const { id } of INTERVIEW_DEPARTMENTS) {
    const headId = id === 'general' ? 'dept-general-task' : `dept-${id}`;
    const wsId = ensureWorkspace(`head-${id}`, `Head ${id}`);
    headAgentIds[id] = ensureAgent(headId, wsId, `Head Of ${id}`, `head-${id}`);
  }
  // A custom department: the client's own team + its own agent. No group.
  const customWs = ensureWorkspace('grant-writing', 'Grant Writing');
  workspaceIds['grant-writing'] = customWs;
  ensureAgent('grant-writing', customWs, 'Gus', 'writer');
  db.run('UPDATE clients SET interview_complete = 0 WHERE is_self = 1');
  process.env.MC_COMPANY_ID = 'default';
});

test.after(() => {
  db?.closeDb();
});

async function ingest(payload: Record<string, unknown>, query = ''): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex');
  return POST(
    new NextRequest(`http://localhost/api/tasks/ingest${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: rawBody,
    }),
  );
}

function taskRow(id: string): { department: string | null; assigned_agent_id: string | null; workspace_id: string | null; description: string | null } | null {
  return db.queryOne(
    'SELECT department, assigned_agent_id, workspace_id, description FROM tasks WHERE id = ?',
    [id],
  ) as never;
}

// ── r1 — each of the eleven ids is accepted and lands on its head ──────────
test('r1: each of the eleven department ids is accepted and lands on its head', async () => {
  for (const { id } of INTERVIEW_DEPARTMENTS) {
    const res = await ingest({
      title: `r1 ${id} department task`,
      department_slug: id,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${id}: ${text}`);
    const body = (await res.json()) as { task_id?: string; department?: string; specialty?: string; agent_id?: string };
    assert.equal(body.department, id, `${id}: department recorded`);
    assert.ok(
      specialtiesOf(id).includes(body.specialty ?? ''),
      `${id}: specialty inside the department, got ${body.specialty}`,
    );
    assert.equal(body.agent_id, headAgentIds[id], `${id}: assigned the head`);
    const row = taskRow(body.task_id!);
    assert.equal(row!.assigned_agent_id, headAgentIds[id], `${id}: head on the row`);
    assert.equal(row!.department, body.specialty, `${id}: row department is the specialty`);
    assert.match(row!.description ?? '', /Routed by: department/, `${id}: routed_by recorded`);
  }
});

// ── r2 — marketing wording inside marketing-growth, same procedure as direct ─
test('r2: marketing wording in marketing-growth picks a marketing specialty; same procedure id as direct', async () => {
  const title = 'Draft the Q1 paid advertisement campaign brief for social media';
  const description = 'Marketing campaign plan: paid ads budget, social media calendar and communications plan.';

  // Direct: the specialty the department answer chooses, asked as itself.
  const viaDepartment = await ingest({
    title,
    description,
    department_slug: 'marketing-growth',
    idempotency_key: randomUUID(),
  });
  const deptText = await viaDepartment.clone().text();
  assert.equal(viaDepartment.status, 201, deptText);
  const deptBody = (await viaDepartment.json()) as { task_id?: string; specialty?: string };
  assert.ok(
    specialtiesOf('marketing-growth').includes(deptBody.specialty ?? ''),
    `a marketing specialty, got ${deptBody.specialty}`,
  );

  const direct = await ingest({
    title,
    description,
    department_slug: deptBody.specialty,
    idempotency_key: randomUUID(),
  });
  const directText = await direct.clone().text();
  assert.equal(direct.status, 201, directText);

  const deptSop = db.queryOne<{ sop_id: string | null }>('SELECT sop_id FROM tasks WHERE id = ?', [deptBody.task_id!]);
  const directBody = (await direct.json()) as { task_id?: string };
  const directSop = db.queryOne<{ sop_id: string | null }>('SELECT sop_id FROM tasks WHERE id = ?', [directBody.task_id!]);
  assert.equal(
    deptSop?.sop_id ?? null,
    directSop?.sop_id ?? null,
    `same procedure id for the same text: department=${deptSop?.sop_id ?? null} direct=${directSop?.sop_id ?? null}`,
  );
  // The record the ticket carries (a null here means neither door found an SOP
  // — equal, which is the contract: the department path never diverges).
  console.log(`[WS11 r2] specialty=${deptBody.specialty} sop_id=${deptSop?.sop_id ?? 'null'}`);
});

// ── r3 — one-specialty department resolves to its specialty ───────────────
test('r3: sales-partnerships resolves to sales', async () => {
  const res = await ingest({
    title: 'r3 close the partnership agreement with the new reseller',
    department_slug: 'sales-partnerships',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string; specialty?: string; workspace_id?: string };
  assert.equal(body.specialty, 'sales');
  assert.equal(body.workspace_id, workspaceIds['sales']);
  const row = taskRow(body.task_id!);
  assert.equal(row!.department, 'sales');
});

// ── r4 — every old specialty slug routes exactly as before ────────────────
test('r4: every shipped specialty slug routes exactly as before (the table)', async () => {
  const table: Array<{ sent: string; workspace: string; department: string | null }> = [];
  for (const slug of ALL_SPECIALTIES) {
    const res = await ingest({
      title: `r4 route ${slug}`,
      department_slug: slug,
      idempotency_key: randomUUID(),
    });
    const text = await res.clone().text();
    assert.equal(res.status, 201, `${slug}: ${text}`);
    const body = (await res.json()) as { task_id?: string; workspace_id?: string };
    assert.equal(body.workspace_id, workspaceIds[slug], `${slug} lands in its own workspace`);
    const row = taskRow(body.task_id!);
    table.push({ sent: slug, workspace: workspaceIds[slug], department: row!.department });
  }
  fs.writeFileSync(
    path.join(process.env.TMPDIR ?? root, 'ws11-r4-table.json'),
    JSON.stringify(table, null, 2),
  );
  // Every row is the identity mapping: a specialty keeps its own workspace and
  // its own department value, exactly as main routed it.
  for (const row of table) {
    assert.equal(row.department, row.sent, `${row.sent}: department unchanged`);
  }
  console.log(`[WS11 r4] ${table.length} specialty slugs, zero differences`);
});

// ── r5 — ?dry=1 writes nothing ────────────────────────────────────────────
test('r5: ?dry=1 returns the decision and writes no row', async () => {
  const before = db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n;
  const res = await ingest(
    { title: 'r5 dry run task', department_slug: 'marketing-growth', idempotency_key: randomUUID() },
    '?dry=1',
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    dry_run?: boolean;
    department?: string;
    specialty?: string;
    agent_id?: string;
  };
  assert.equal(body.dry_run, true);
  assert.equal(body.department, 'marketing-growth');
  assert.ok(specialtiesOf('marketing-growth').includes(body.specialty ?? ''));
  assert.equal(body.agent_id, headAgentIds['marketing-growth']);
  const after = db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tasks')!.n;
  assert.equal(after, before, 'dry run wrote a row');
  const stray = db.queryOne<{ id: string }>("SELECT id FROM tasks WHERE title = 'r5 dry run task'");
  assert.equal(stray, undefined, 'dry run left a card');
});

// ── r6 — a custom department routes to its own agent ─────────────────────
test('r6: a custom department slug routes to its own agent', async () => {
  const res = await ingest({
    title: 'r6 write the grant application narrative',
    department_slug: 'grant-writing',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string; workspace_id?: string };
  assert.equal(body.workspace_id, workspaceIds['grant-writing']);
  const agent = db.queryOne<{ id: string }>("SELECT id FROM agents WHERE openclaw_agent_id = 'grant-writing'")!;
  const row = taskRow(body.task_id!);
  assert.equal(row!.assigned_agent_id, agent.id, 'the custom team\'s own agent');
});

// ── r7 — an unknown slug still goes to General ───────────────────────────
test('r7: an unknown slug still goes to General', async () => {
  const res = await ingest({
    title: 'r7 something nobody owns',
    department_slug: 'not-a-real-department-xyz',
    idempotency_key: randomUUID(),
  });
  const text = await res.clone().text();
  assert.equal(res.status, 201, text);
  const body = (await res.json()) as { task_id?: string; workspace_id?: string; resolved_by?: string };
  assert.equal(body.workspace_id, workspaceIds['general-task'], 'unknown slug -> General');
  assert.match(body.resolved_by ?? '', /unrecognized-slug->general/);
});

// ── change 3 — the head answers from BOTH callers ─────────────────────────
test('change 3: specialty agent off the roster -> the HEAD answers, one shared resolver', async () => {
  // A department workspace whose specialty runtime exists on disk but is NOT on
  // the roster (a retired specialty). The shared resolver must answer the head.
  const { resolveSpecialistSessionKey } = await import('../../src/lib/routing/executor-runtime');
  const wsId = randomUUID();
  db.run(
    "INSERT INTO workspaces(id,name,slug,company_id,department_group) VALUES(?,?,?,?,?)",
    [wsId, 'Retired Graphics', 'retired-graphics', 'default', 'creative-media'],
  );
  const agentId = randomUUID();
  db.run(
    "INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES(?,?,?,?,?,?)",
    [agentId, 'Mira', 'graphics-legacy', 0, 'standby', wsId],
  );
  const agentsRoot = path.join(root, 'openclaw', 'agents');
  fs.mkdirSync(path.join(agentsRoot, 'dept-graphics-legacy'), { recursive: true });
  fs.mkdirSync(path.join(agentsRoot, 'dept-creative-media'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'openclaw', 'openclaw.json'),
    JSON.stringify({ agents: { list: [{ id: 'dept-creative-media' }] } }),
  );
  fs.writeFileSync(
    path.join(root, '.workforce-build-state.json'),
    JSON.stringify({ rosterModel: 'core-v1', phase: 'added' }),
  );

  const agent = db.queryOne<import('../../src/lib/types').Agent>('SELECT * FROM agents WHERE id = ?', [agentId])!;
  const fromModule = resolveSpecialistSessionKey(agent, 'ws11-session', wsId, 'WS11-test');
  assert.equal(fromModule, 'agent:dept-creative-media:ws11-session', 'module answers the head');

  // The dispatch route must give the SAME answer: it imports this one resolver
  // (the CORE-01 note at its top) and must contain no private copy.
  const dispatchSrc = fs.readFileSync(
    path.resolve(__dirname, '..', '..', 'src/app/api/tasks/[id]/dispatch/route.ts'),
    'utf8',
  );
  const code = dispatchSrc.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(
    /import\s*\{[^}]*resolveSpecialistSessionKey[^}]*\}\s*from\s*'@\/lib\/routing\/executor-runtime'/.test(code),
    'dispatch route imports the ONE shared resolver',
  );
  assert.ok(
    !/function\s+resolveSpecialistSessionKey/.test(code),
    'dispatch route carries no private copy (one shared answer)',
  );
  assert.match(code, /resolveSpecialistSessionKey\(agent,/, 'dispatch route calls the shared resolver');
});

// ── change 4 — GET /api/departments: groups top level ────────────────────
test('change 4: GET /api/departments returns the eleven + custom as groups with heads and specialties', async () => {
  const res = (await GET_DEPARTMENTS()) as unknown as Response;
  const body = (await res.json()) as {
    success: boolean;
    departments: Array<{ id: string; emoji: string; name: string; headTitle: string; department: string }>;
    groups: Array<{ id: string; label: string; head: { title: string; workspace_id: string | null } | null; specialties: string[]; custom: boolean }>;
  };
  assert.equal(body.success, true);
  // Every existing field is still there, unchanged in shape.
  for (const d of body.departments) {
    for (const key of ['id', 'emoji', 'name', 'headTitle', 'department'] as const) {
      assert.ok(key in d, `existing field ${key} kept`);
    }
  }
  const shipped = body.groups.filter((g) => !g.custom);
  assert.equal(shipped.length, 11, 'ten departments + General');
  assert.deepEqual(shipped.map((g) => g.id), INTERVIEW_DEPARTMENTS.map((d) => d.id));
  const marketing = shipped.find((g) => g.id === 'marketing-growth')!;
  assert.deepEqual(marketing.specialties, specialtiesOf('marketing-growth'));
  assert.ok(marketing.head, 'a shipped department carries its head');
  const custom = body.groups.find((g) => g.id === 'grant-writing');
  assert.ok(custom, 'the client\'s own team is a top-level custom department');
  assert.equal(custom!.custom, true);
  assert.deepEqual(custom!.specialties, ['grant-writing']);
});
