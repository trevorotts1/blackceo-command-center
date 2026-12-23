/**
 * The roster pass switches a card off ONLY when it is provably ours, the same
 * origin rule the onboarding converter uses (`_proven_ours` in
 * 23-ai-workforce-blueprint/scripts/core_ceo_repair.py). A card a client made,
 * through POST /api/agents or POST /api/tasks/[id]/subagent, keeps its switch
 * and its open tasks and is reported as a warning. Our own seeders still retire.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { POST as createAgent } from '../../src/app/api/agents/route';
import { POST as registerSubagent } from '../../src/app/api/tasks/[id]/subagent/route';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { reconcileAgentRoster, isProvablyOurCard, type OriginCard } from '../../src/lib/agents/roster-reconcile';
import { ensurePreferenceTable } from '../../src/lib/routing/owner-direct-continuation';

process.env.CC_AGENTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-card-origin-')); // the create door writes a folder

const TABLES = ['agents', 'workspaces', 'tasks', 'task_executions', 'task_activities', 'task_execution_preferences'];
const PAST = '2026-01-01T00:00:00.000Z';
const NOW = '2026-12-23T20:00:00.000Z';
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HEX = (n: number) => n.toString(16).padStart(16, '0');
const registry = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const isActive = (id: string) =>
  queryOne<{ is_active: number }>('SELECT is_active FROM agents WHERE id = ?', [id])!.is_active;
const taskCard = (id: string) =>
  queryOne<{ assigned_agent_id: string; workspace_id: string }>(
    'SELECT assigned_agent_id, workspace_id FROM tasks WHERE id = ?', [id])!;

type Workspace = [id: string, slug: string, company: string, head: string | null];
function board(workspaces: Workspace[]) {
  const db = getDb();
  ensurePreferenceTable();
  db.pragma('foreign_keys = OFF');
  for (const table of [...TABLES, 'task_deliverables', 'task_persona_bundle']) run(`DELETE FROM ${table}`);
  for (const company of new Set(['client-co', ...workspaces.map((w) => w[2])])) {
    run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [company, company, company]);
  }
  for (const [id, slug, company, head] of workspaces) {
    run('INSERT INTO workspaces(id,name,slug,company_id,head_agent_id) VALUES(?,?,?,?,?)', [id, id, slug, company, head]);
  }
  db.pragma('foreign_keys = ON');
  return db;
}

/** A client's card, written by the REAL create-an-agent door. Returns its id. */
async function createAgentDoor(body: Record<string, unknown>): Promise<string> {
  const res = await createAgent(new NextRequest('http://localhost/api/agents', { method: 'POST', body: JSON.stringify(body) }));
  assert.equal(res.status, 201);
  return ((await res.json()) as { id: string }).id;
}

/** A card written by the REAL subagent door, on an existing task. Returns its id. */
async function subagentDoor(taskId: string, name: string): Promise<string> {
  const res = await registerSubagent(
    new NextRequest(`http://localhost/api/tasks/${taskId}/subagent`, { method: 'POST', body: JSON.stringify({ openclaw_session_id: `session-${name}`, agent_name: name }) }),
    { params: Promise.resolve({ id: taskId }) });
  assert.equal(res.status, 201);
  return ((await res.json()) as { agent_id: string }).agent_id;
}

function card(id: string, name: string, role: string, o: {
  role_type?: string | null; description?: string | null; bound?: string | null; active?: number; workspace?: string | null;
} = {}) {
  run(
    `INSERT INTO agents (id, name, role, role_type, description, workspace_id, openclaw_agent_id, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, name, role, o.role_type ?? null, o.description ?? null,
      o.workspace === undefined ? 'video' : o.workspace, o.bound ?? null, o.active ?? 1, NOW, NOW],
  );
}

function task(id: string, assigned: string, workspace: string) {
  run('INSERT INTO tasks(id,title,status,assigned_agent_id,workspace_id,department,archived_at) VALUES(?,?,?,?,?,?,NULL)',
    [id, id, 'assigned', assigned, workspace, 'video']);
}

test('create-agent door card inside a shipped department stays active with its task, through two passes, and is warned', async () => {
  const db = board([['video', 'video', 'client-co', null]]);
  const id = await createAgentDoor({ name: 'Grant Writer', role: 'Grant Writer', workspace_id: 'video' });
  task('t-grant', id, 'video');

  const first = reconcileAgentRoster(db, registry('dept-video'));
  assert.equal(isActive(id), 1, 'a client-made card in a shipped department stays active');
  assert.deepEqual(taskCard('t-grant'), { assigned_agent_id: id, workspace_id: 'video' }, 'its open task stays on it');
  assert.deepEqual(first.unknownOriginCards, [id], 'and it is reported as a warning');

  for (const table of ['agents', 'workspaces', 'tasks']) run(`UPDATE ${table} SET updated_at = ?`, [PAST]);
  const before = TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`));
  const second = reconcileAgentRoster(db, registry('dept-video'));
  assert.deepEqual(TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`)), before, 'a second pass changes nothing');
  assert.deepEqual(second.unknownOriginCards, [id]);
  assert.equal(isActive(id), 1);
  assert.deepEqual(taskCard('t-grant'), { assigned_agent_id: id, workspace_id: 'video' });
});

test('subagent door card stays active with its task and is warned, in a shipped department and in the default bucket', async () => {
  const db = board([['video', 'video', 'client-co', null], ['default', 'default', 'client-co', null]]);
  run("INSERT INTO tasks(id,title,status,workspace_id) VALUES('t-filed','t-filed','in_progress','video'),('t-kept','t-kept','assigned','default')");
  const filed = await subagentDoor('t-filed', 'spawned-helper');
  const kept = await subagentDoor('t-kept', 'other-helper');
  assert.equal(queryOne<{ workspace_id: string }>('SELECT workspace_id FROM agents WHERE id = ?', [filed])!.workspace_id, 'default');
  // The door leaves the card in `default`; filed in a shipped department it is the same card.
  run("UPDATE agents SET workspace_id = 'video' WHERE id = ?", [filed]);
  run("UPDATE tasks SET assigned_agent_id = ? WHERE id = 't-filed'", [filed]);
  run("UPDATE tasks SET assigned_agent_id = ? WHERE id = 't-kept'", [kept]);

  const first = reconcileAgentRoster(db, registry('dept-video'));
  assert.equal(isActive(filed), 1, 'the subagent-door card in a shipped department stays active');
  assert.equal(isActive(kept), 1, 'and one in the default bucket, as before');
  assert.deepEqual(taskCard('t-filed'), { assigned_agent_id: filed, workspace_id: 'video' });
  assert.deepEqual(taskCard('t-kept'), { assigned_agent_id: kept, workspace_id: 'default' });
  assert.deepEqual(first.unknownOriginCards, [filed, kept].sort());

  for (const table of ['agents', 'workspaces', 'tasks']) run(`UPDATE ${table} SET updated_at = ?`, [PAST]);
  const before = TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`));
  const second = reconcileAgentRoster(db, registry('dept-video'));
  assert.deepEqual(TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`)), before, 'a second pass changes nothing');
  assert.deepEqual(second.unknownOriginCards, [filed, kept].sort());
});

test('cards provably ours still switch off; unknown-origin lookalikes stay on, and an inactive unknown card stays off', () => {
  const db = board([['video', 'video', 'client-co', null]]);
  const seedText = 'The master orchestrator who coordinates all agents and manages the mission queue';
  const ours: string[] = [];
  const add = (id: string, name: string, role: string, o: Parameters<typeof card>[3] = {}) => {
    card(id, name, role, o);
    ours.push(id);
  };
  add('head-agent-video', 'Video Department Head', 'Department Head', { role_type: 'leadership' }); // migration 092 shape
  add('qc-agent-video', 'Video QC Specialist', 'QC Specialist', { role_type: 'qc' }); // migration 060 trio seed
  add('research-agent-video', 'Video Research Specialist', 'Research Specialist', { role_type: 'research' });
  add(HEX(0xa1), 'Grant Writing Department Head', 'Grant Writing Department Head'); // add-department.sh head / 16-hex minted head
  add(HEX(0xc3), 'QC Specialist -- Video', 'QC Specialist', { role_type: 'qc' }); // lib-trio-quad-rows.py
  add(HEX(0x17), 'Healer -- Video', 'Healer'); // 16-hex, trio title + "<role> -- <dept>" name, no role_type
  add('skill23-card', 'Healer -- Video', 'Healer', { role_type: 'healer' }); // Skill-23 pass row
  add('podcast-editor', 'Podcast Editor', 'Podcast Editor', { role_type: 'specialist' }); // seeded podcast id
  add('legacy-agent-dept-video', 'Video', 'Specialist'); // converter release_group shape
  add(UUID(2), 'Graphics Helper', 'Graphics Helper', { bound: 'dept-graphics' }); // bound to a shipped agent id
  add(UUID(3), 'Orchestrator', 'Team Lead & Orchestrator', { description: seedText }); // seed.ts text
  add('dept-garden-club', 'Garden Club', 'Garden Club'); // shipped-seed id pattern, as the converter reads it
  add('head-agent-no-workspace', 'Orphan Head', 'Department Head', { workspace: null }); // seed row with no workspace

  const unknown = [UUID(11), UUID(14), UUID(15), UUID(16), HEX(0x39), UUID(13), UUID(19)];
  card(UUID(11), 'Grant Writer', 'Grant Writer'); // create-agent door
  card(UUID(14), 'Healer -- Video', 'Healer'); // a name that merely looks like ours
  card(UUID(15), 'QC Specialist', 'QC Specialist'); // a title, not the 16-hex seeder row
  card(UUID(16), 'spawned', 'Sub-Agent', { description: 'Automatically created sub-agent' }); // subagent door
  card(HEX(0x39), 'Grant Reader', 'Grant Reader'); // add-role.sh / the client's "add a role" button
  card(UUID(13), 'Bot', 'Bot', { bound: 'dept-garden-bot' }); // a client's own dept- id is not a shipped id
  card(UUID(19), 'Garden Club', 'Garden Club');
  const inactiveUnknown = UUID(20);
  card(inactiveUnknown, 'Old Client Card', 'Old Client Card', { active: 0 });

  const result = reconcileAgentRoster(db, registry('dept-video'));
  for (const id of ours) assert.equal(isActive(id), 0, `${id} is provably ours and switches off`);
  for (const id of unknown) assert.equal(isActive(id), 1, `${id} is of unknown origin and stays active`);
  assert.equal(isActive(inactiveUnknown), 0, 'an inactive card of unknown origin is never switched back on');
  assert.deepEqual(result.unknownOriginCards, [...unknown].sort(), 'every active unknown-origin card is reported');
  assert.ok(!result.unknownOriginCards.includes(inactiveUnknown));

  for (const table of ['agents', 'workspaces', 'tasks']) run(`UPDATE ${table} SET updated_at = ?`, [PAST]);
  const before = TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`));
  const second = reconcileAgentRoster(db, registry('dept-video'));
  assert.deepEqual(TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`)), before, 'a second pass changes nothing');
  assert.deepEqual([second.markedInactive, second.reactivated, second.movedTasks, second.created], [0, 0, 0, 0]);
  assert.deepEqual(second.unknownOriginCards, result.unknownOriginCards);
});

test('client-created workspaces and rows with no workspace follow the same rules as before', () => {
  const db = board([['video', 'video', 'client-co', null], ['own-team', 'own-team', 'client-co', null]]);
  card('team-lead', 'Head Of Own Team', 'Head Of Own Team', { workspace: 'own-team' }); // departments route custom head
  card('team-member', 'Helper', 'Helper', { workspace: 'own-team' });
  card('no-ws-helper', 'Helper', 'Helper', { workspace: null }); // non-seed row with no workspace
  card('head-agent-no-workspace', 'Orphan Head', 'Department Head', { workspace: null }); // shipped seed row with no workspace
  card('no-ws-orchestrator', 'Orchestrator', 'Team Lead & Orchestrator', {
    workspace: null,
    description: 'The master orchestrator who coordinates all agents and manages the mission queue',
  }); // seed.ts text, no workspace: present rule keeps it active
  task('t-team', 'team-member', 'own-team');

  const result = reconcileAgentRoster(db, registry('dept-video'));
  assert.deepEqual([isActive('team-lead'), isActive('team-member')], [1, 1], 'a client team keeps its own cards');
  assert.deepEqual(taskCard('t-team'), { assigned_agent_id: 'team-member', workspace_id: 'own-team' });
  assert.equal(isActive('no-ws-helper'), 1, 'a non-seed row with no workspace stays active');
  assert.equal(isActive('no-ws-orchestrator'), 1, 'a seed.ts text row with no workspace stays active, as before');
  assert.equal(isActive('head-agent-no-workspace'), 0, 'a shipped seed row with no workspace switches off');
  assert.deepEqual(result.unknownOriginCards, ['no-ws-helper', 'team-lead', 'team-member']);

  for (const table of ['agents', 'workspaces', 'tasks']) run(`UPDATE ${table} SET updated_at = ?`, [PAST]);
  const before = TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`));
  const second = reconcileAgentRoster(db, registry('dept-video'));
  assert.deepEqual(TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`)), before, 'a second pass changes nothing');
  assert.deepEqual(second.unknownOriginCards, result.unknownOriginCards);
});

test('missing evidence reads unknown: no openclaw_agent_id column, or no value to judge by, leaves the card active', () => {
  const db = board([['video', 'video', 'client-co', null]]);
  card(UUID(2), 'Graphics Helper', 'Graphics Helper', { bound: 'dept-graphics' });
  card(UUID(3), 'Orchestrator', 'Team Lead & Orchestrator'); // the seed.ts role, without its description
  db.exec('ALTER TABLE agents DROP COLUMN openclaw_agent_id');
  const result = reconcileAgentRoster(db, registry('dept-video'));
  assert.deepEqual([isActive(UUID(2)), isActive(UUID(3))], [1, 1]);
  assert.deepEqual(result.unknownOriginCards, [UUID(2), UUID(3)]);
  assert.equal(isProvablyOurCard({ id: UUID(4) }), false);
});

/**
 * The same table of cards run through the converter's `_proven_ours`
 * (commit 018b1b7c84a619f6b6d86757c8dce37d269f6bed, empty receipt) and through
 * `isProvablyOurCard`: every row agrees, except three cards the converter knows
 * only from its receipt (folded agent, made card, rebound binding): without the
 * receipt the app reads them unknown and leaves them active.
 */
const ORIGIN_TABLE: Array<[writer: string, card: OriginCard, ours: boolean]> = [
  ['agent-sync.ts, client gateway agent', { id: 'client-synced-helper', name: 'Client Helper', role: 'Client Helper', role_type: 'specialist', description: 'Client Helper for the video department (synced from OpenClaw gateway).' }, false],
  ['agent-sync.ts, shipped id', { id: 'dept-graphics', name: 'Graphics', role: 'Graphics', role_type: 'specialist' }, true],
  ['roster-reconcile.ts, client gateway id', { id: 'client-synced-helper', name: 'Client Helper', role: 'Client Helper', description: 'Synced from the OpenClaw registry (client-synced-helper).' }, false],
  ['roster-reconcile.ts, shipped id', { id: 'dept-video', name: 'Video', role: 'Video', description: 'Synced from the OpenClaw registry (dept-video).' }, true],
  ['seed.ts orchestrator', { id: UUID(1), name: 'Orchestrator', role: 'Team Lead & Orchestrator', description: 'The master orchestrator who coordinates all agents and manages the mission queue' }, true],
  ['seed.ts demo agent', { id: UUID(2), name: 'Developer', role: 'Code & Automation', description: 'Writes code, creates automations, handles technical tasks' }, true],
  ['seed.ts role, other text', { id: UUID(3), name: 'Orchestrator', role: 'Team Lead & Orchestrator', description: 'Runs my launch' }, false],
  ['migrations 060 qc', { id: 'qc-agent-video', name: 'Video QC Specialist', role: 'QC Specialist', role_type: 'qc' }, true],
  ['migrations 065 research', { id: 'research-agent-video', name: 'Video Research Specialist', role: 'Research Specialist', role_type: 'research' }, true],
  ['migrations 065 da', { id: 'da-agent-video', name: "Video Devil's Advocate", role: "Devil's Advocate", role_type: 'devils-advocate' }, true],
  ['migrations 092 head', { id: 'head-agent-video', name: 'Video', role: 'Department Head', role_type: 'leadership' }, true],
  ['migrations 122 podcast', { id: 'podcast-editor', name: 'Podcast Editor', role: 'Podcast Editor', role_type: 'specialist' }, true],
  ['migrations podcast show-notes', { id: 'show-notes-writer', name: 'Show Notes Writer', role: 'Show Notes Writer' }, true],
  ['app departments/route.ts head', { id: HEX(0xa1), name: 'Grant Writing Department Head', role: 'Head Of Grant Writing', description: 'Heads the Grant Writing department in your AI workforce.' }, false],
  ['add-department.sh head', { id: HEX(0xb2), name: 'Grant Writing Department Head', role: 'Grant Writing Department Head', description: 'Heads the Grant Writing department in your AI workforce.' }, true],
  ['add-department.sh qc', { id: HEX(0xc3), name: 'QC Specialist -- Grant Writing', role: 'QC Specialist', role_type: 'qc', description: 'Quality control gate for the Grant Writing department. Reviews all deliverables before sign-off.' }, true],
  ['lib-trio-quad-rows.py deep-research', { id: HEX(0xd4), name: 'Deep Research Specialist -- Grant Writing', role: 'Deep Research Specialist', role_type: 'deep-research' }, true],
  ['lib-trio-quad-rows.py da', { id: HEX(0xe5), name: "Devil's Advocate -- Grant Writing", role: "Devil's Advocate", role_type: 'devils-advocate' }, true],
  ['lib-trio-quad-rows.py healer', { id: HEX(0xf6), name: 'Healer -- Grant Writing', role: 'Healer', role_type: 'healer' }, true],
  ['add-department.sh healer, no role_type', { id: HEX(0x17), name: 'Healer -- Grant Writing', role: 'Healer' }, true],
  ['seed-dashboard-content.py head', { id: HEX(0x28), name: 'Grant Writing Lead', role: 'Grant Writing Department Head', description: 'Heads the Grant Writing department in your AI workforce.' }, true],
  ['add-role.sh role', { id: HEX(0x39), name: 'Grant Reader', role: 'Grant Reader', description: 'Reads grant applications.' }, false],
  ['welcome_action.py fixture row', { id: 'ag_head', name: 'Anthology Department Head', role: 'Anthology Department Head' }, false],
  ['converter release_group', { id: 'legacy-agent-dept-video', name: 'Video', role: 'Specialist' }, true],
  // Converter with its receipt: true. App has no receipt: unknown, left active.
  ['converter receipt: folded agent', { id: UUID(4), name: 'Old Helper', role: 'Specialist', openclaw_agent_id: 'old-helper' }, false],
  ['converter receipt: made card', { id: 'converter-made-bot', name: 'Bot', role: 'Bot' }, false],
  ['converter receipt: rebound binding', { id: UUID(5), name: 'Old Helper', role: 'Specialist' }, false],
  ['converter receipt: restored agent', { id: UUID(6), name: 'Was Restored', role: 'Specialist', openclaw_agent_id: 'was-restored' }, false],
  ['client create-agent door', { id: UUID(11), name: 'Grant Writer', role: 'Grant Writer' }, false],
  ['create-agent door, shipped binding', { id: UUID(12), name: 'Graphics Helper', role: 'Graphics Helper', openclaw_agent_id: 'dept-graphics' }, true],
  ['create-agent door, client dept- id binding', { id: UUID(13), name: 'Bot', role: 'Bot', openclaw_agent_id: 'dept-garden-bot' }, false],
  ['create-agent door, healer-looking name', { id: UUID(14), name: 'Healer -- Video', role: 'Healer' }, false],
  ['create-agent door, QC title no role_type', { id: UUID(15), name: 'QC Specialist', role: 'QC Specialist' }, false],
  ['subagent door', { id: UUID(16), name: 'spawned-helper', role: 'Sub-Agent', description: 'Automatically created sub-agent' }, false],
  ['subagent door, title-looking name', { id: UUID(17), name: 'QC Specialist -- Grant Writing', role: 'Sub-Agent', description: 'Automatically created sub-agent' }, false],
  ['gateway sync, a dept- id we do not ship (the seed id pattern matches)', { id: 'dept-garden-club', name: 'Garden Club', role: 'Garden Club' }, true],
  ['client card bound to client dept- id', { id: UUID(18), name: 'Bot', role: 'Bot', openclaw_agent_id: 'dept-garden-bot' }, false],
  ['standard CEO id', { id: 'main', name: 'CEO', role: 'CEO' }, true],
  ['standard desk id', { id: 'dept-rescue-rangers', name: 'Rescue', role: 'Rescue' }, true],
  ['standard kept id', { id: 'dept-podcast', name: 'Podcast', role: 'Podcast' }, true],
];

test('isProvablyOurCard agrees with the converter on every writer shape and client door', () => {
  for (const [writer, c, expected] of ORIGIN_TABLE) {
    assert.equal(isProvablyOurCard(c), expected, writer);
  }
});
