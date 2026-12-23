/**
 * The two head writers together, in the order the app runs them on a restart:
 * the boot (migrations, seeding, head filling), then the roster pass, both
 * reading the same openclaw.json. Two rounds over one board that carries the
 * three shapes a real pass got wrong, with neutral names.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { runMigrations } from '../../src/lib/db/migrations';
import { reconcileAgentRoster } from '../../src/lib/agents/roster-reconcile';
import { runtimeRegistryEntries } from '../../src/lib/openclaw/runtime-registry';
import { readOpenClawConfig } from '../../src/lib/runtime-model';

const LIVE = ['main', 'dept-alpha', 'dept-beta', 'dept-gamma', 'dept-delta', 'dept-zeta', 'dept-eta'];
const CLIENT_CARD = '00000000-0000-4000-8000-000000000011';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-boot-then-roster-'));
fs.writeFileSync(path.join(root, 'openclaw.json'), JSON.stringify({ agents: { entries: Object.fromEntries(LIVE.map((id) => [id, { name: id }])) } }));
Object.assign(process.env, { HOME: root, OPENCLAW_ROOT: root });
for (const key of ['MASTER_FILES_DIR', 'ZERO_HUMAN_COMPANY_DIR', 'BLACKCEO_COMMAND_CENTER_ROOT']) delete process.env[key];

const SET_ASIDE = '_archived-pre-refresh';
const trio = ['alpha', 'beta', 'gamma'];

const workspaces: [id: string, slug: string, company: string, head: string | null][] = [
  // S1: set-aside duplicates, not archived, next to the client's own departments.
  ...trio.map((t): [string, string, string, string] => [`old-${t}`, `old-${t}`, SET_ASIDE, `old-head-${t}`]),
  ...trio.map((t): [string, string, string, string] => [`dept-${t}`, t, 'client-co', `head-agent-dept-${t}`]),
  // S2: an old seed head of another department shares the id of delta's head.
  ['epsilon', 'epsilon', 'client-co', 'old-seed-head'],
  ['dept-delta', 'delta', 'client-co', 'head-agent-dept-delta'],
  // S3: a card for zeta's id in company 'default'.
  ['default', 'default', 'default', 'dept-zeta'],
  ['dept-zeta', 'zeta', 'client-co', 'head-agent-dept-zeta'],
  // Work for the boot step: one empty head with a live card, one without.
  ['dept-eta', 'eta', 'client-co', null],
  ['theta', 'theta', 'client-co', null],
  ['ceo', 'ceo', 'client-co', 'main'],
  // A shipped department with one client-made card (POST /api/agents): it must
  // keep its switch and its task through boot head filling and both passes.
  ['video', 'video', 'client-co', null],
];
// In table order: every card that must lose is listed before the one that must stay.
const cards: [id: string, workspace: string, bound: string | null, active: 0 | 1][] = [
  ...trio.map((t): [string, string, string, 1] => [`old-head-${t}`, `old-${t}`, `dept-${t}`, 1]),
  ...trio.map((t): [string, string, string, 0] => [`head-agent-dept-${t}`, `dept-${t}`, `dept-${t}`, 0]),
  ['old-seed-head', 'epsilon', 'dept-delta', 1],
  ['head-agent-dept-delta', 'dept-delta', 'dept-delta', 1],
  ['dept-zeta', 'default', null, 1],
  ['head-agent-dept-zeta', 'dept-zeta', 'dept-zeta', 0],
  ['eta-retired', 'dept-eta', null, 0],
  ['dept-eta', 'dept-eta', null, 1],
  ['head-agent-theta', 'theta', null, 0],
  ['main', 'ceo', null, 1],
];
const tasks: [id: string, card: string, workspace: string, status: string][] = [
  ...Array.from({ length: 19 }, (_, i): [string, string, string, string] =>
    [`s1-${i}`, `head-agent-dept-${trio[i % 3]}`, `dept-${trio[i % 3]}`, ['blocked', 'backlog', 'review'][i % 3]]),
  ['s1-old', 'old-head-beta', 'old-beta', 'blocked'],
  ['s2-a', 'head-agent-dept-delta', 'dept-delta', 'blocked'],
  ['s2-b', 'head-agent-dept-delta', 'dept-delta', 'blocked'],
  ['s2-old', 'old-seed-head', 'epsilon', 'assigned'],
  ['s3', 'head-agent-dept-zeta', 'dept-zeta', 'blocked'],
  ['s3-old', 'dept-zeta', 'default', 'assigned'],
  ['client-task', CLIENT_CARD, 'video', 'assigned'],
];

const inLive = LIVE.map(() => '?').join(',');
const isLive = (a: string) => `(${a}.id IN (${inLive}) OR ${a}.openclaw_agent_id IN (${inLive}))`;

function restart() {
  runMigrations(getDb());
  return reconcileAgentRoster(getDb(), runtimeRegistryEntries(readOpenClawConfig()));
}

test('boot head filling, then the roster pass, twice: live heads, no stranded task, nothing left to change', () => {
  const db = getDb(); // the app's own open: schema and every migration
  for (const company of ['client-co', SET_ASIDE, 'default']) run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [company, company, company]);
  for (const [id, slug, company] of workspaces) {
    run('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET company_id = excluded.company_id', [id, id, slug, company]);
  }
  for (const [id, workspace, bound, active] of cards) {
    run("INSERT INTO agents(id,name,role,role_type,workspace_id,openclaw_agent_id,is_active) VALUES(?,?,'Department Head','leadership',?,?,?)", [id, id, workspace, bound, active]);
  }
  // POST /api/agents: a uuid id, no role_type, specialist_type permanent in a workspace, active by default.
  run(
    `INSERT INTO agents (id, name, role, description, avatar_emoji, is_master, workspace_id, soul_md, user_md, agents_md, tools_md, memory_md, model, specialist_type, openclaw_agent_id, created_at, updated_at)
     VALUES (?, 'Grant Writer', 'Grant Writer', NULL, '🤖', 0, 'video', NULL, NULL, NULL, NULL, NULL, NULL, 'permanent', NULL, ?, ?)`,
    [CLIENT_CARD, new Date().toISOString(), new Date().toISOString()],
  );
  for (const [id, , , head] of workspaces) run('UPDATE workspaces SET head_agent_id = ? WHERE id = ?', [head, id]);
  for (const [id, card, workspace, status] of tasks) {
    run('INSERT INTO tasks(id,title,status,assigned_agent_id,workspace_id) VALUES(?,?,?,?,?)', [id, id, status, card, workspace]);
  }

  const first = restart();

  const head = Object.fromEntries(queryAll<{ id: string; head_agent_id: string | null }>('SELECT id, head_agent_id FROM workspaces').map((w) => [w.id, w.head_agent_id]));
  assert.deepEqual(Object.fromEntries(workspaces.map(([id]) => [id, head[id]])), {
    ...Object.fromEntries(trio.flatMap((t) => [[`dept-${t}`, `head-agent-dept-${t}`], [`old-${t}`, `head-agent-dept-${t}`]])),
    epsilon: 'head-agent-dept-delta', 'dept-delta': 'head-agent-dept-delta',
    default: 'head-agent-dept-zeta', 'dept-zeta': 'head-agent-dept-zeta',
    'dept-eta': 'dept-eta', // filled by the boot step
    theta: null, // no live agent: left for the converter
    ceo: 'main',
    video: null, // only a client-made card there: no live agent, left for the converter
  });
  assert.deepEqual(
    queryAll(`SELECT w.id, w.head_agent_id FROM workspaces w LEFT JOIN agents h ON h.id = w.head_agent_id
               WHERE w.archived_at IS NULL AND w.company_id = 'client-co'
                 AND (('dept-' || w.slug) IN (${inLive}) OR EXISTS (SELECT 1 FROM agents a WHERE a.workspace_id = w.id AND ${isLive('a')}))
                 AND NOT (COALESCE(h.is_active, 0) = 1 AND ${isLive('h')})`, [...LIVE, ...LIVE, ...LIVE, ...LIVE, ...LIVE]),
    [], 'every live client workspace that has a live agent is headed by an active card of a live agent');
  assert.deepEqual(
    queryAll(`SELECT t.id, a.id AS card FROM tasks t JOIN agents a ON a.id = t.assigned_agent_id
               WHERE t.status != 'done' AND t.archived_at IS NULL AND a.is_active != 1 AND ${isLive('a')}`, [...LIVE, ...LIVE]),
    [], 'no open task sits on an inactive card of a registered agent');
  assert.equal(queryAll('SELECT id FROM tasks WHERE assigned_agent_id IS NOT NULL').length, tasks.length, 'and none lost its card');
  assert.equal(first.movedTasks, 3, 'one per card that was switched off with work on it');
  assert.equal(queryOne<{ is_active: number }>('SELECT is_active FROM agents WHERE id = ?', [CLIENT_CARD])?.is_active, 1,
    'a client-made card inside a shipped department stays active');
  assert.deepEqual(queryOne('SELECT assigned_agent_id, workspace_id FROM tasks WHERE id = ?', ['client-task']),
    { assigned_agent_id: CLIENT_CARD, workspace_id: 'video' }, 'and its open task stays on it');
  assert.ok(first.unknownOriginCards.includes(CLIENT_CARD), 'and it is reported as a warning');
  for (const id of LIVE) {
    assert.equal(queryAll('SELECT id FROM agents WHERE is_active = 1 AND (id = ? OR openclaw_agent_id = ?)', [id, id]).length, 1, `${id}: one active card`);
  }

  // Old stamps, so a rewrite within the same millisecond still shows.
  const tables = ['agents', 'workspaces', 'tasks'];
  for (const table of tables) run(`UPDATE ${table} SET updated_at = '2026-01-01T00:00:00.000Z'`);
  const settled = tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());

  const second = restart();

  assert.deepEqual(tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()), settled, 'the second round changes nothing, updated_at included');
  assert.deepEqual([second.markedInactive, second.reactivated, second.movedTasks, second.created, second.renamedHeads], [0, 0, 0, 0, 0]);
  assert.ok(second.unknownOriginCards.includes(CLIENT_CARD), 'the warning stays the same on the second round');
  assert.equal(queryOne<{ is_active: number }>('SELECT is_active FROM agents WHERE id = ?', [CLIENT_CARD])?.is_active, 1);
  assert.deepEqual(queryOne('SELECT assigned_agent_id, workspace_id FROM tasks WHERE id = ?', ['client-task']),
    { assigned_agent_id: CLIENT_CARD, workspace_id: 'video' });
});
