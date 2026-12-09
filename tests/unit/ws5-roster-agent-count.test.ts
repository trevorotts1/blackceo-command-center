/**
 * WS5 fix round — /api/departments DECLARES the roster's agent count.
 *
 * The reviewed false green: the three screens read `roster_agent_count` while
 * no API in the repository emitted it, and their fallback counted
 * `GET /api/agents` rows — 414 specialist rows on the operator Mac against a
 * 15-agent roster (the "288 agents for a 36-agent workforce" defect class,
 * cc-agent-count-dedupe-scope.test.ts). This file pins the real contract:
 *
 *   • the response carries `roster_agent_count` = the number of agents the box
 *     is CONFIGURED with (openclaw.json agents.entries / agents.list, the same
 *     registry `rosterNames` reads for head names) — here 3;
 *   • 3 is NOT the workspaces' own agents-table row count, even when that
 *     table holds MORE rows than the roster (the folded-specialty defect shape);
 *   • an unreadable registry answers `roster_agent_count: null` — an honest
 *     gap, never a wrong number.
 *
 * Hermetic: DATABASE_PATH and OPENCLAW_ROOT point at throwaway temp paths.
 * Runs via the Node built-in test runner under tsx (`npm run test:unit`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ws5-roster-count-'));
const OC_ROOT = path.join(ROOT, 'oc');
fs.mkdirSync(path.join(OC_ROOT, 'agents'), { recursive: true });
// The box's CONFIGURED roster: CEO + two heads — three agents.
fs.writeFileSync(
  path.join(OC_ROOT, 'openclaw.json'),
  JSON.stringify({
    agents: {
      entries: {
        main: { name: 'CEO' },
        'dept-marketing-growth': { name: 'Head Of Marketing & Growth' },
        'dept-general-task': { name: 'Head Of General' },
      },
    },
  }),
);
process.env.OPENCLAW_ROOT = OC_ROOT;
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');

type DbModule = typeof import('../../src/lib/db');
type RouteModule = typeof import('../../src/app/api/departments/route');

let db: ReturnType<DbModule['getDb']>;
let closeDb: DbModule['closeDb'];
let GET: RouteModule['GET'];
/** agents-table rows BEFORE this fixture seeds any (migrations seed their own): the delta basis. */
let baselineAgentRows = 0;

const NOW = '2026-12-08T12:00:00.000Z';

test.before(async () => {
  const dbMod = (await import('../../src/lib/db')) as DbModule;
  closeDb = dbMod.closeDb;
  db = dbMod.getDb();

  // Absolute row counts are coupled to the migrations' own baseline seeds
  // (cc-agent-count-dedupe-scope.test.ts's delta pattern): the fix's proof
  // measures the CHANGE its fixture makes, never the unrelated baseline.
  baselineAgentRows = (db.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n;

  db.prepare(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
  ).run(NOW, NOW);

  const insert = db.prepare(
    `INSERT INTO workspaces (id, name, slug, icon, description, sort_order, company_id, department_group)
     VALUES (?, ?, ?, ?, ?, ?, 'default', ?)`,
  );
  insert.run('ws-growth', 'Marketing', 'marketing', '📣', 'Growth', 10, 'marketing-growth');
  insert.run('ws-fin', 'Finance', 'billing-finance', '🧾', 'Money', 20, 'finance-legal');

  // Six agents rows on the workspaces — specialist rows a consolidated box
  // folds away. The declared count must still be the roster's 3, never 6.
  const insertAgent = db.prepare(
    `INSERT INTO agents (id, workspace_id, name, role, description, specialist_type, status, avatar_emoji, is_master)
     VALUES (?, ?, ?, ?, ?, 'permanent', 'standby', '🤖', 0)`,
  );
  for (let i = 0; i < 6; i++) {
    insertAgent.run(`agent-${i}`, 'ws-growth', `Specialist ${i}`, 'Specialist', 'Seeded specialist');
  }

  GET = ((await import('../../src/app/api/departments/route')) as RouteModule).GET;
});

test.after(() => {
  try {
    if (typeof closeDb === 'function') closeDb();
  } catch {
    /* best-effort */
  }
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

async function readBody(): Promise<Record<string, unknown>> {
  const res = (await GET()) as unknown as Response;
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.success, true);
  return body;
}

test('[WS5] /api/departments declares the CONFIGURED roster count, not the agents-table count', async () => {
  const body = await readBody();
  assert.equal(body.roster_agent_count, 3, 'the roster the box is configured with (openclaw.json)');
  const agentRows = (db.prepare('SELECT COUNT(*) AS n FROM agents').get() as { n: number }).n;
  assert.equal(agentRows - baselineAgentRows, 6, 'the seeded specialists sit in the agents table on TOP of the baseline');
  assert.notEqual(body.roster_agent_count, agentRows, 'the declared count is never the raw row count');
});

test('[WS5] the screens read exactly that field and never a raw agents count', async () => {
  const sidebar = ((await import('../../src/components/AgentsSidebar')) as typeof import('../../src/components/AgentsSidebar'));
  const byDept = ((await import('../../src/app/ceo-board/departments/_lib')) as typeof import('../../src/app/ceo-board/departments/_lib'));
  const byTask = ((await import('../../src/app/tasks/by-department/_lib')) as typeof import('../../src/app/tasks/by-department/_lib'));
  const body = await readBody();
  assert.equal(sidebar.rosterAgentCount(body), 3);
  assert.equal(byDept.rosterAgentCount(body), 3);
  assert.equal(byTask.rosterAgentCount(body), 3);
  // No declared field: no number — never a 6-row specialty count.
  assert.equal(sidebar.rosterAgentCount({ success: true, departments: body.departments }), null);
  assert.equal(byDept.rosterAgentCount({ success: true, departments: body.departments }), null);
  assert.equal(byTask.rosterAgentCount({ success: true, departments: body.departments }), null);
});

test('[WS5] an unreadable registry answers roster_agent_count: null, never a guess', async () => {
  const savedRoot = process.env.OPENCLAW_ROOT;
  try {
    process.env.OPENCLAW_ROOT = path.join(ROOT, 'no-such-root');
    const body = await readBody();
    assert.equal(body.roster_agent_count, null, 'an honest gap');
  } finally {
    process.env.OPENCLAW_ROOT = savedRoot;
  }
});
