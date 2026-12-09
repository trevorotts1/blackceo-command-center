/**
 * CORE-20 — head names and the morning report on the dashboard.
 *
 * Requirement 3 (the dashboard shows the company) and conflict 24 (the
 * "Head of" fallback): each department shows the display name of the head its
 * tasks would resolve to (CORE-01: `dept-<department_group>`, General keeps
 * `dept-general-task`), falling back to "Head Of <label>" with a capital O.
 * The overview shows the latest morning report CORE-18 records.
 *
 * Published-only proof:
 *   • a roster name "Head Of Marketing & Growth - Tom" appears on that department;
 *   • with no roster entry the "Head Of <label>" fallback appears;
 *   • a workspace with no department group keeps today's exact line;
 *   • the rail's group header shows the roster name, else the fallback;
 *   • the report card shows the stored report and is absent when there is none.
 *
 * Hermetic: DATABASE_PATH, OPENCLAW_ROOT and HOME all point at throwaway temp
 * paths; the test runner is launched with HOME=$(mktemp -d).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core20-heads-'));
const OC_ROOT = path.join(ROOT, 'oc');
fs.mkdirSync(path.join(OC_ROOT, 'agents'), { recursive: true });
fs.writeFileSync(
  path.join(OC_ROOT, 'openclaw.json'),
  JSON.stringify({
    agents: {
      list: [{ id: 'dept-marketing-growth', name: 'Head Of Marketing & Growth - Tom' }],
    },
  }),
);
process.env.OPENCLAW_ROOT = OC_ROOT;
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');

type DbModule = typeof import('../../src/lib/db');
type RouteModule = typeof import('../../src/app/api/departments/route');
type SidebarModule = typeof import('../../src/components/AgentsSidebar');
type MorningReportModule = typeof import('../../src/lib/morning-report');

let db: ReturnType<DbModule['getDb']>;
let closeDb: DbModule['closeDb'];
let GET: RouteModule['GET'];
let departmentHeadLabel: SidebarModule['departmentHeadLabel'];
let latestMorningReport: MorningReportModule['latestMorningReport'];
let MORNING_REPORT_EVENT_TYPE: MorningReportModule['MORNING_REPORT_EVENT_TYPE'];

const NOW = '2026-12-06T12:00:00.000Z';

test.before(async () => {
  const dbMod = (await import('../../src/lib/db')) as DbModule;
  closeDb = dbMod.closeDb;
  db = dbMod.getDb();

  db.prepare(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
  ).run(NOW, NOW);

  const insert = db.prepare(
    `INSERT INTO workspaces (id, name, slug, icon, description, sort_order, company_id, department_group)
     VALUES (?, ?, ?, ?, ?, ?, 'default', ?)`,
  );
  // Two grouped departments: one has a roster entry, one has none.
  insert.run('ws-growth', 'Marketing', 'marketing', '📣', 'Growth', 10, 'marketing-growth');
  insert.run('ws-fin', 'Finance', 'billing-finance', '🧾', 'Money', 20, 'finance-legal');
  // A client-created team: no department group, its own head agent.
  insert.run('ws-custom', 'My Team', 'my-team', '', 'Client-created', 30, null);

  db.prepare(
    `INSERT INTO agents (id, workspace_id, name, role, description, specialist_type, status, avatar_emoji, is_master)
     VALUES ('agent-nova', 'ws-custom', 'Nova', 'Team Lead', 'Leads the custom team', 'permanent', 'standby', '⭐', 0)`,
  ).run();
  db.prepare(`UPDATE workspaces SET head_agent_id = 'agent-nova' WHERE id = 'ws-custom'`).run();

  GET = ((await import('../../src/app/api/departments/route')) as RouteModule).GET;
  departmentHeadLabel = ((await import('../../src/components/AgentsSidebar')) as SidebarModule).departmentHeadLabel;
  latestMorningReport = ((await import('../../src/lib/morning-report')) as MorningReportModule)
    .latestMorningReport;
  MORNING_REPORT_EVENT_TYPE = ((await import('../../src/lib/morning-report')) as MorningReportModule)
    .MORNING_REPORT_EVENT_TYPE;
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

async function readDepartments(): Promise<Array<Record<string, unknown>>> {
  const res = (await GET()) as unknown as Response;
  const body = (await res.json()) as { success: boolean; departments: Array<Record<string, unknown>> };
  assert.equal(body.success, true);
  return body.departments;
}

test('[CORE-20] a department shows the roster name its tasks would resolve to', async () => {
  const byId = new Map((await readDepartments()).map((d) => [d.id, d]));
  assert.equal(
    byId.get('ws-growth')!.headTitle,
    'Head Of Marketing & Growth - Tom',
    'the head runtime entry name must be shown, not the old "Head of <name>"',
  );
});

test('[CORE-20] with no roster entry the "Head Of <label>" fallback appears', async () => {
  const byId = new Map((await readDepartments()).map((d) => [d.id, d]));
  assert.equal(byId.get('ws-fin')!.headTitle, 'Head Of Finance & Legal');
});

test('[CORE-20] a workspace with no department group keeps today’s exact line', async () => {
  const byId = new Map((await readDepartments()).map((d) => [d.id, d]));
  assert.equal(byId.get('ws-custom')!.headTitle, 'Nova');
});

test('[CORE-20] the rail group header shows the roster name, else "Head Of <label>"', () => {
  const rows = [{ department: 'marketing-growth', headTitle: 'Head Of Marketing & Growth - Tom' }];
  assert.equal(
    departmentHeadLabel(rows, 'marketing-growth', 'Marketing & Growth'),
    'Head Of Marketing & Growth - Tom',
  );
  assert.equal(departmentHeadLabel([], 'marketing-growth', 'Marketing & Growth'), 'Head Of Marketing & Growth');
});

test('[CORE-20] the overview shows the latest morning report and is absent when there is none', () => {
  // The type the JOB writes: the card must read that exact name, or it can
  // never show a real report (DEC8 WS18 reviewer: the two constants drifted).
  const row = (id: string, type: string, createdAt: string) => ({
    id,
    type,
    message: 'Good morning. Here is Fixture Co for Monday, December 7.',
    created_at: createdAt,
  });
  assert.equal(latestMorningReport([]), null);
  assert.equal(latestMorningReport([row('a', 'task_done', '2026-12-06T09:00:00.000Z')]), null);
  const latest = latestMorningReport([
    row('old', 'owner_morning_report_sent', '2026-12-05T07:30:00.000Z'),
    row('new', 'owner_morning_report_sent', '2026-12-06T07:30:00.000Z'),
    row('other', 'task_done', '2026-12-06T09:00:00.000Z'),
  ]);
  assert.equal(latest?.id, 'new');
  assert.equal(MORNING_REPORT_EVENT_TYPE, 'owner_morning_report_sent');
});
