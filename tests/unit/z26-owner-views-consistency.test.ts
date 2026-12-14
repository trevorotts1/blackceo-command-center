/**
 * Z26 — keep owner views and in-flight tasks consistent (B1–B4).
 *
 * Four defects of one class: a correct new card can still leave OLD work,
 * questions or counts attached to a retired agent, and an open page can keep
 * showing a stale number. Each block fails on the frozen base and passes here.
 *
 *   B1  /api/workspaces?stats=true counted soft-archived tasks, so the
 *       sidebar's open-task badge disagreed with the board it links to
 *       (/api/tasks hides archived rows by default).
 *   B3  Nothing moved OPEN work off an agent the roster reconciled away
 *       (`agents.is_active = 0`, migration 189): the row still exists, so the
 *       phantom healer's "no agents row" scan never matched, and dispatch kept
 *       skipping the card forever. The heal now covers retired rows, names the
 *       reason `assigned_agent_retired`, and never touches a completed card.
 *   B4  A workspace whose `department_group` is a SPECIALTY (`video`,
 *       `presentations`, `podcast`) fell into "Your custom teams" on every
 *       screen, losing its Creative & Media home.
 *
 * B2 (the mounted sidebar's refresh) is exercised by the WS5 render suite:
 * the existing renders drive the real component over stubbed endpoints, and
 * the coalesced loader keeps every count in one pass — see
 * tests/unit/ws5/sidebar.render.test.tsx.
 *
 * Hermetic: DATABASE_PATH and OPENCLAW_ROOT point at throwaway temp paths.
 * Node built-in test runner under tsx (`npm run test:unit`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'z26-owner-views-'));
const OC_ROOT = path.join(ROOT, 'oc');
fs.mkdirSync(path.join(OC_ROOT, 'agents'), { recursive: true });
fs.writeFileSync(
  path.join(OC_ROOT, 'openclaw.json'),
  JSON.stringify({ agents: { entries: { main: { name: 'CEO' } } } }),
);
process.env.OPENCLAW_ROOT = OC_ROOT;
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';

type DbModule = typeof import('../../src/lib/db');
type WorkspacesRoute = typeof import('../../src/app/api/workspaces/route');
type HealerModule = typeof import('../../src/lib/jobs/heal-phantom-assignments');
type ByDept = typeof import('../../src/app/tasks/by-department/_lib');
type Sidebar = typeof import('../../src/components/AgentsSidebar');

let db: ReturnType<DbModule['getDb']>;
let closeDb: DbModule['closeDb'];
let workspacesGET: WorkspacesRoute['GET'];
let healPhantomAssignmentsBatch: HealerModule['healPhantomAssignmentsBatch'];
let PHANTOM_RETIRED_REASON: HealerModule['PHANTOM_RETIRED_REASON'];
let PHANTOM_HEALED_REASON: HealerModule['PHANTOM_HEALED_REASON'];
let byDept: ByDept;
let sidebar: Sidebar;

const NOW = '2026-12-13T12:00:00.000Z';

test.before(async () => {
  const dbMod = (await import('../../src/lib/db')) as DbModule;
  closeDb = dbMod.closeDb;
  db = dbMod.getDb();

  db.prepare(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
  ).run(NOW, NOW);

  const insertWs = db.prepare(
    `INSERT INTO workspaces (id, name, slug, icon, description, sort_order, company_id, department_group)
     VALUES (?, ?, ?, ?, ?, ?, 'default', ?)`,
  );
  insertWs.run('ws-video', 'Video', 'video', '🎬', 'Video team', 10, 'video');
  insertWs.run('ws-brand', 'Branding', 'branding-dept', '🎨', 'Client team', 20, '');

  // B1 gets its own department so no other fixture row moves its totals.
  insertWs.run('ws-b1', 'B1 Dept', 'b1-dept', '📊', 'B1 fixture', 30, 'operations-delivery');

  const insertAgent = db.prepare(
    `INSERT INTO agents (id, workspace_id, name, role, description, specialist_type, status, avatar_emoji, is_master)
     VALUES (?, ?, ?, ?, ?, 'permanent', 'standby', '🤖', 0)`,
  );
  insertAgent.run('agent-live', 'ws-video', 'Live Worker', 'Specialist', 'Runs the video desk');
  insertAgent.run('agent-retired', 'ws-video', 'Retired Worker', 'Specialist', 'Reconciled away');

  // Z26/B3 — the retired row is KEPT (history) and marked inactive, exactly the
  // shape reconcileAgentRoster leaves behind.
  const hasIsActive = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[])
    .some((c) => c.name === 'is_active');
  if (hasIsActive) db.prepare("UPDATE agents SET is_active = 0 WHERE id = 'agent-retired'").run();
  else db.prepare("DELETE FROM agents WHERE id = 'agent-retired'").run();

  const insertTask = db.prepare(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, assigned_agent_id, archived_at)
     VALUES (?, ?, ?, 'medium', ?, ?, ?)`,
  );
  // B1 — one live card and one soft-archived card on the SAME department.
  insertTask.run('t-b1-live', 'Live card', 'in_progress', 'ws-b1', 'agent-live', null);
  insertTask.run('t-b1-done', 'Done card', 'done', 'ws-b1', 'agent-live', null);
  insertTask.run('t-b1-archived', 'Archived card', 'backlog', 'ws-b1', 'agent-live', NOW);
  // B3 — an OPEN card parked on the retired agent, and a COMPLETED one.
  insertTask.run('t-retired-open', 'Stuck on retired agent', 'assigned', 'ws-video', 'agent-retired', null);
  insertTask.run('t-retired-done', 'Finished by a retired agent', 'done', 'ws-video', 'agent-retired', null);
  insertTask.run('t-open', 'Open card', 'in_progress', 'ws-video', 'agent-live', null);

  workspacesGET = ((await import('../../src/app/api/workspaces/route')) as WorkspacesRoute).GET;
  const healer = (await import('../../src/lib/jobs/heal-phantom-assignments')) as HealerModule;
  healPhantomAssignmentsBatch = healer.healPhantomAssignmentsBatch;
  PHANTOM_RETIRED_REASON = healer.PHANTOM_RETIRED_REASON;
  PHANTOM_HEALED_REASON = healer.PHANTOM_HEALED_REASON;
  byDept = (await import('../../src/app/tasks/by-department/_lib')) as ByDept;
  sidebar = (await import('../../src/components/AgentsSidebar')) as Sidebar;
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

const taskRow = (id: string) =>
  db.prepare('SELECT assigned_agent_id FROM tasks WHERE id = ?').get(id) as
    | { assigned_agent_id: string | null }
    | undefined;

/* ── B1 — the badge counts what the board shows ─────────────────────────── */

test('[Z26/B1] /api/workspaces?stats=true counts only non-archived tasks', async () => {
  const req = {
    nextUrl: { searchParams: new URLSearchParams('stats=true') },
  } as unknown as Parameters<WorkspacesRoute['GET']>[0];
  const res = (await workspacesGET(req)) as unknown as Response;
  const body = (await res.json()) as Array<{
    id: string;
    taskCounts: { total: number; done: number; in_progress: number };
  }>;
  const video = body.find((w) => w.id === 'ws-b1');
  assert.ok(video, 'the B1 department is in the payload');
  // Live: t-b1-live (in_progress) + t-b1-done (done). t-b1-archived is hidden by the board.
  assert.equal(video!.taskCounts.total, 2, 'archived cards are not counted');
  assert.equal(video!.taskCounts.done, 1);
  assert.equal(video!.taskCounts.in_progress, 1);
});

/* ── B3 — open work follows off a retired agent, history stays put ──────── */

test('[Z26/B3] the heal moves OPEN work off a reconciled-away agent, naming the reason', () => {
  const before = taskRow('t-retired-open');
  assert.equal(before?.assigned_agent_id, 'agent-retired', 'fixture starts stuck on the retired agent');

  const result = healPhantomAssignmentsBatch({ healedBy: 'z26-test' });
  assert.ok(result.healed >= 1, 'the open card was healed');

  assert.equal(taskRow('t-retired-open')?.assigned_agent_id, null, 'open work is unassigned so it re-routes');

  const events = db
    .prepare("SELECT metadata FROM events WHERE task_id = 't-retired-open' AND type = 'phantom_agent_healed'")
    .all() as { metadata: string | null }[];
  assert.equal(events.length, 1, 'exactly one durable event');
  const meta = JSON.parse(events[0].metadata ?? '{}') as { reason?: string; dead_agent_id?: string };
  assert.equal(meta.reason, PHANTOM_RETIRED_REASON, 'a retired row is not reported as missing');
  assert.equal(meta.dead_agent_id, 'agent-retired');

  // The retired row itself is untouched — only the ASSIGNMENT moved.
  const row = db.prepare("SELECT name FROM agents WHERE id = 'agent-retired'").get() as { name: string } | undefined;
  if (row) assert.equal(row.name, 'Retired Worker', 'the retired agent row is preserved for history');
});

test('[Z26/B3] a COMPLETED card is never replayed off its historical agent', () => {
  healPhantomAssignmentsBatch({ healedBy: 'z26-test' });
  const done = taskRow('t-retired-done');
  if (done) {
    assert.equal(
      done.assigned_agent_id,
      'agent-retired',
      'a done card keeps the record of who finished it',
    );
  }
  const events = db
    .prepare("SELECT id FROM events WHERE task_id = 't-retired-done' AND type = 'phantom_agent_healed'")
    .all();
  assert.equal(events.length, 0, 'no heal event for a completed card');
});

test('[Z26/B3] a card on a LIVE agent is never touched', () => {
  healPhantomAssignmentsBatch({ healedBy: 'z26-test' });
  assert.equal(taskRow('t-open')?.assigned_agent_id, 'agent-live');
  assert.equal(taskRow('t-b1-live')?.assigned_agent_id, 'agent-live');
  assert.equal(taskRow('t-b1-done')?.assigned_agent_id, 'agent-live');
});

test('[Z26/B3] the missing-row reason is unchanged (existing boxes keep their vocabulary)', async () => {
  // A truly absent id still reports assigned_agent_missing. The tasks FK would
  // refuse the insert, so write it the way the defect actually arrives on a box:
  // a foreign-keys-off migration window / raw SQL (documented in the healer).
  db.prepare(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, assigned_agent_id, archived_at)
     VALUES ('t-phantom', 'No such agent', 'backlog', 'medium', 'ws-video', NULL, NULL)`,
  ).run();
  db.pragma('foreign_keys = OFF');
  db.prepare("UPDATE tasks SET assigned_agent_id = 'agent-does-not-exist' WHERE id = 't-phantom'").run();
  db.pragma('foreign_keys = ON');
  healPhantomAssignmentsBatch({ healedBy: 'z26-test' });
  assert.equal(taskRow('t-phantom')?.assigned_agent_id, null);
  const events = db
    .prepare("SELECT metadata FROM events WHERE task_id = 't-phantom' AND type = 'phantom_agent_healed'")
    .all() as { metadata: string | null }[];
  assert.equal(events.length, 1);
  assert.equal((JSON.parse(events[0].metadata ?? '{}') as { reason?: string }).reason, PHANTOM_HEALED_REASON);
});

/* ── B4 — a specialty group keeps its logical home ─────────────────────── */

test('[Z26/B4] department_group = "video" files under Creative & Media on every screen', () => {
  const row = { id: 'ws-video', name: 'Video', description: '', slug: 'video', department_group: 'video' };

  const byHeading = byDept.groupWorkspacesByHeading([row]);
  const creative = byHeading.groups.find((g) => g.id === 'creative-media');
  assert.ok(creative, 'Creative & Media is a heading');
  assert.deepEqual(creative!.workspaces.map((w) => w.id), ['ws-video'], 'the Video team stays in Creative & Media');
  assert.equal(byHeading.emptyGroupIds.length, 0, 'a specialty group is not a custom team');

  const rail = sidebar.groupItemsByHeading([{ id: 'ws-video', department_group: 'video' }]);
  const railCreative = rail.find((g) => g.heading.id === 'creative-media');
  assert.deepEqual(railCreative!.items.map((i) => i.id), ['ws-video']);
});

test('[Z26/B4] a real department id still wins outright (no regression)', () => {
  const byHeading = byDept.groupWorkspacesByHeading([
    { id: 'ws-sales', name: 'Sales', description: '', slug: 'sales', department_group: 'sales-partnerships' },
  ]);
  const sales = byHeading.groups.find((g) => g.id === 'sales-partnerships');
  assert.deepEqual(sales!.workspaces.map((w) => w.id), ['ws-sales']);
});

test('[Z26/B4] an empty department_group is still a custom team, and an unknown group still goes custom', () => {
  const byHeading = byDept.groupWorkspacesByHeading([
    { id: 'ws-brand', name: 'Branding', description: '', slug: 'branding-dept', department_group: '' },
    { id: 'ws-unknown', name: 'Unknown', description: '', slug: 'acme-internal', department_group: 'acme-internal' },
  ]);
  const custom = byHeading.groups.find((g) => g.id === 'custom');
  assert.deepEqual([...custom!.workspaces.map((w) => w.id)].sort(), ['ws-brand', 'ws-unknown']);
  assert.deepEqual(byHeading.emptyGroupIds, ['ws-brand'], 'the empty-group row is still reported');
});
