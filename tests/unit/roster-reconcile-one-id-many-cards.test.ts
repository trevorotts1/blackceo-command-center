/**
 * One registered agent, several cards: the roster pass keeps the card that heads
 * the client's live workspace, moves the open tasks to it BEFORE it switches the
 * others off, and leaves no live workspace with an inactive head.
 *
 * S1, S2 and S3 are the shapes a real pass got wrong, with neutral names. Each is
 * run twice: on the board as it was before that pass, and on the board it left.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { reconcileAgentRoster } from '../../src/lib/agents/roster-reconcile';
import { validateExecutionCompletion } from '../../src/lib/execution-attempts';
import { normalizeIntakeForDispatch } from '../../src/lib/jobs/intake-advance-sweep';
import { expectedPersonaManifest, requirePersonaConformanceForCompletion } from '../../src/lib/persona-conformance';
import { ensurePreferenceTable } from '../../src/lib/routing/owner-direct-continuation';

const SET_ASIDE = '_archived-pre-refresh';
const PAST = '2026-01-01T00:00:00.000Z';
const TABLES = ['agents', 'workspaces', 'tasks', 'task_executions', 'task_activities', 'task_execution_preferences'];

type Workspace = [id: string, slug: string, company: string, head: string | null, archivedAt?: string];
type Card = [id: string, workspace: string, bound: string | null, active: number, role?: string];
type TaskRow = [id: string, card: string, workspace: string, status: string, archivedAt?: string];

/** Rows go in as listed, so the order of `cards` is the table order the pass reads. */
function board(workspaces: Workspace[], cards: Card[], tasks: TaskRow[] = []) {
  const db = getDb();
  ensurePreferenceTable();
  db.pragma('foreign_keys = OFF');
  for (const table of [...TABLES, 'task_deliverables', 'task_persona_bundle']) run(`DELETE FROM ${table}`);
  for (const [id, slug, company, head, archivedAt] of workspaces) {
    run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [company, company, company]);
    run('INSERT INTO workspaces(id,name,slug,company_id,head_agent_id,archived_at) VALUES(?,?,?,?,?,?)', [id, id, slug, company, head, archivedAt ?? null]);
  }
  for (const [id, workspace, bound, active, role] of cards) {
    run('INSERT INTO agents(id,name,role,workspace_id,openclaw_agent_id,is_active) VALUES(?,?,?,?,?,?)', [id, id, role ?? 'Specialist', workspace, bound, active]);
  }
  for (const [id, card, workspace, status, archivedAt] of tasks) {
    run('INSERT INTO tasks(id,title,status,assigned_agent_id,workspace_id,department,archived_at) VALUES(?,?,?,?,?,?,?)', [id, id, status, card, workspace, 'alpha', archivedAt ?? null]);
  }
  db.pragma('foreign_keys = ON');
  return db;
}

const registry = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const rows = () => TABLES.map((table) => queryAll(`SELECT * FROM ${table} ORDER BY rowid`));
const activeCards = () => queryAll<{ id: string }>('SELECT id FROM agents WHERE is_active = 1 ORDER BY id').map((a) => a.id);
const heads = () => Object.fromEntries(queryAll<{ id: string; head_agent_id: string | null }>('SELECT id, head_agent_id FROM workspaces').map((w) => [w.id, w.head_agent_id]));
const taskCards = () => Object.fromEntries(queryAll<{ id: string; assigned_agent_id: string }>('SELECT id, assigned_agent_id FROM tasks').map((t) => [t.id, t.assigned_agent_id]));

/** What must hold after every pass, then a second pass that may not write one row. */
function settled(ids: string[]) {
  assert.deepEqual(
    queryAll(`SELECT w.id, w.head_agent_id FROM workspaces w LEFT JOIN agents a ON a.id = w.head_agent_id
               WHERE w.archived_at IS NULL AND w.head_agent_id IS NOT NULL AND COALESCE(a.is_active, 0) != 1`),
    [], 'every live workspace, in any company, has an active head');
  for (const id of ids) {
    assert.equal(queryAll('SELECT id FROM agents WHERE is_active = 1 AND (id = ? OR openclaw_agent_id = ?)', [id, id]).length, 1, `${id}: one active card`);
  }
  assert.deepEqual(
    queryAll(`SELECT t.id FROM tasks t JOIN agents a ON a.id = t.assigned_agent_id
               WHERE t.status != 'done' AND t.archived_at IS NULL AND a.is_active = 0`),
    [], 'no open task sits on a card that is switched off');
  // An old stamp, so a rewrite within the same millisecond still shows.
  for (const table of ['agents', 'workspaces', 'tasks']) run(`UPDATE ${table} SET updated_at = ?`, [PAST]);
  const before = rows();
  const second = reconcileAgentRoster(getDb(), registry(...ids));
  assert.deepEqual([second.markedInactive, second.reactivated, second.movedTasks, second.created, second.renamedHeads], [0, 0, 0, 0, 0]);
  assert.deepEqual(rows(), before, 'a second pass changes nothing, updated_at included');
}

for (const [when, wasActive] of [['before the bad pass', 1], ['after the bad pass', 0]] as const) {
  test(`S1: set-aside duplicates listed first never beat the client's live heads (${when})`, () => {
    const teams = ['alpha', 'beta', 'gamma'];
    const ids = ['main', ...teams.map((t) => `dept-${t}`)];
    const stranded: TaskRow[] = Array.from({ length: 19 }, (_, i) => {
      const team = teams[i % 3];
      return [`task-${i}`, `head-agent-dept-${team}`, `dept-${team}`, ['blocked', 'backlog', 'review'][i % 3]];
    });
    const db = board(
      [
        ['ceo', 'ceo', 'client-co', 'main'],
        ...teams.map((t): Workspace => [`old-${t}`, `old-${t}`, SET_ASIDE, `old-head-${t}`]),
        ...teams.map((t): Workspace => [`dept-${t}`, t, 'client-co', `head-agent-dept-${t}`]),
        ['folded-alpha', 'folded-alpha', 'client-co', 'head-agent-dept-alpha'],
      ],
      [
        ...teams.map((t): Card => [`old-head-${t}`, `old-${t}`, `dept-${t}`, 1]),
        ...teams.map((t): Card => [`head-agent-dept-${t}`, `dept-${t}`, `dept-${t}`, wasActive]),
        ['main', 'ceo', 'main', 1],
      ],
      [...stranded, ['old-task', 'old-head-beta', 'old-beta', 'blocked']],
    );
    const result = reconcileAgentRoster(db, registry(...ids));

    assert.deepEqual(activeCards(), [...teams.map((t) => `head-agent-dept-${t}`), 'main']);
    assert.equal(heads()['folded-alpha'], 'head-agent-dept-alpha');
    assert.equal(result.movedTasks, 1, 'the 19 are already on the cards that stay');
    assert.deepEqual(taskCards(), { ...Object.fromEntries(stranded.map(([id, card]) => [id, card])), 'old-task': 'head-agent-dept-beta' });
    assert.equal(queryOne<{ workspace_id: string }>("SELECT workspace_id FROM tasks WHERE id = 'old-task'")!.workspace_id, 'old-beta', 'set-aside work does not surface on the live board');
    settled(ids);
  });

  test(`S2: of two live heads, the one in the agent's own department stays (${when})`, () => {
    const db = board(
      [
        ['beta', 'beta', 'client-co', 'old-seed-head'],
        ['dept-alpha', 'alpha', 'client-co', 'head-agent-dept-alpha'],
      ],
      [
        ['old-seed-head', 'beta', 'dept-alpha', 1],
        ['head-agent-dept-alpha', 'dept-alpha', 'dept-alpha', wasActive],
      ],
      [
        ['blocked-1', 'head-agent-dept-alpha', 'dept-alpha', 'blocked'],
        ['blocked-2', 'head-agent-dept-alpha', 'dept-alpha', 'blocked'],
        ['beta-task', 'old-seed-head', 'beta', 'assigned'],
      ],
    );
    const result = reconcileAgentRoster(db, registry('dept-alpha'));

    assert.deepEqual(activeCards(), ['head-agent-dept-alpha']);
    assert.deepEqual(heads(), { beta: 'head-agent-dept-alpha', 'dept-alpha': 'head-agent-dept-alpha' });
    assert.equal(result.movedTasks, 1);
    assert.deepEqual([...new Set(Object.values(taskCards()))], ['head-agent-dept-alpha']);
    assert.equal(queryOne<{ workspace_id: string }>("SELECT workspace_id FROM tasks WHERE id = 'beta-task'")!.workspace_id, 'beta', 'its workspace now names the card as head, so it stays there');
    assert.equal(normalizeIntakeForDispatch('beta-task'), true, 'the app can still start it');
    settled(['dept-alpha']);
  });

  test(`S3: a card in company 'default' never beats the client's live head (${when})`, () => {
    const db = board(
      [
        ['default', 'default', 'default', 'dept-alpha'],
        ['dept-alpha', 'alpha', 'client-co', 'head-agent-dept-alpha'],
      ],
      [
        ['dept-alpha', 'default', null, 1],
        ['head-agent-dept-alpha', 'dept-alpha', 'dept-alpha', wasActive],
      ],
      [
        ['blocked-1', 'head-agent-dept-alpha', 'dept-alpha', 'blocked'],
        ['default-task', 'dept-alpha', 'default', 'assigned'],
      ],
    );
    const result = reconcileAgentRoster(db, registry('dept-alpha'));

    assert.deepEqual(activeCards(), ['head-agent-dept-alpha']);
    assert.equal(result.movedTasks, 1);
    assert.deepEqual(taskCards(), { 'blocked-1': 'head-agent-dept-alpha', 'default-task': 'head-agent-dept-alpha' });
    assert.deepEqual(queryOne("SELECT workspace_id, department FROM tasks WHERE id = 'default-task'"), { workspace_id: 'dept-alpha', department: 'alpha' });
    assert.equal(normalizeIntakeForDispatch('default-task'), true, 'the app can still start it');
    settled(['dept-alpha']);
  });
}

const W: Record<string, Workspace> = {
  client: ['client', 'client-lane', 'client-co', null],
  other: ['other', 'other-lane', 'client-co', null],
  fallback: ['fallback', 'fallback', 'default', null],
  aside: ['aside', 'aside', SET_ASIDE, null],
  closed: ['closed', 'closed', 'client-co', null, PAST],
};
const headed = (workspace: Workspace, head: string): Workspace => [workspace[0], workspace[1], workspace[2], head, workspace[4]];
const order: Record<string, [Workspace[], Card[], string]> = {
  'between two client heads, neither in its own department, the active one stays':
    [[headed(W.client, 'a'), headed(W.other, 'b')], [['a', 'client', 'dept-x', 0], ['b', 'other', 'dept-x', 1]], 'b'],
  'both active: the first in the table stays':
    [[headed(W.client, 'a'), headed(W.other, 'b')], [['b', 'other', 'dept-x', 1], ['a', 'client', 'dept-x', 1]], 'b'],
  "a client card that heads nothing beats a 'default' head":
    [[W.client, headed(W.fallback, 'a')], [['a', 'fallback', 'dept-x', 1], ['b', 'client', 'dept-x', 0]], 'b'],
  "a 'default' card beats a set-aside head":
    [[W.client, headed(W.aside, 'a'), W.fallback], [['a', 'aside', 'dept-x', 1], ['b', 'fallback', 'dept-x', 0]], 'b'],
  "a 'default' card beats a card in an archived workspace":
    [[headed(W.closed, 'a'), W.fallback], [['a', 'closed', 'dept-x', 1], ['b', 'fallback', 'dept-x', 0]], 'b'],
  'the only card stays, even in a set-aside company':
    [[W.client, headed(W.aside, 'a')], [['a', 'aside', 'dept-x', 0]], 'a'],
};
for (const [name, [workspaces, cards, kept]] of Object.entries(order)) {
  test(`order: ${name}`, () => {
    reconcileAgentRoster(board(workspaces, cards), registry('dept-x'));
    assert.deepEqual(activeCards(), [kept]);
    settled(['dept-x']);
  });
}

test("a box whose only company is 'default' keeps the same card as before", () => {
  const db = board(
    [['beta', 'beta', 'default', 'old-head'], ['alpha', 'alpha', 'default', 'own-head'], ['gamma', 'gamma', 'default', null]],
    [['spare', 'gamma', 'dept-alpha', 1], ['old-head', 'beta', 'dept-alpha', 0], ['own-head', 'alpha', 'dept-alpha', 1],
      ['first', 'gamma', 'dept-gamma', 0], ['second', 'gamma', 'dept-gamma', 1]],
  );
  reconcileAgentRoster(db, registry('dept-alpha', 'dept-gamma'));
  assert.deepEqual(activeCards(), ['first', 'old-head'], 'a live head first, then table order; no slug or active rule');
  settled(['dept-alpha', 'dept-gamma']);
});

test("a client-created team keeps its own cards and their work", () => {
  const db = board(
    [['dept-alpha', 'alpha', 'client-co', 'head-agent-dept-alpha'], ['team', 'own-team', 'client-co', 'team-lead']],
    [['team-lead', 'team', null, 1, 'Head Of Own Team'], ['team-member', 'team', null, 1],
      ['old-head', 'team', 'dept-alpha', 1], ['head-agent-dept-alpha', 'dept-alpha', 'dept-alpha', 1]],
    [['team-task', 'team-member', 'team', 'assigned']],
  );
  const result = reconcileAgentRoster(db, registry('dept-alpha'));
  assert.deepEqual(activeCards(), ['head-agent-dept-alpha', 'team-lead', 'team-member']);
  assert.equal(heads().team, 'team-lead');
  assert.equal(result.movedTasks, 0);
  assert.deepEqual(taskCards(), { 'team-task': 'team-member' });
  settled(['dept-alpha']);
});

/** Two client cards of one agent; the work sits on the one that is switched off. */
const twoCards = (tasks: TaskRow[]) => board(
  [['alpha-old', 'alpha-old', 'client-co', null], ['dept-alpha', 'alpha', 'client-co', 'kept']],
  [['old', 'alpha-old', 'dept-alpha', 1], ['kept', 'dept-alpha', 'dept-alpha', 1]],
  tasks,
);

test('every open status moves; done and archived tasks stay where they were finished', () => {
  const open = ['backlog', 'inbox', 'planning', 'pending_dispatch', 'assigned', 'in_progress', 'review', 'testing', 'blocked'];
  const db = twoCards([
    ...open.map((status): TaskRow => [status, 'old', 'alpha-old', status]),
    ['done', 'old', 'alpha-old', 'done'],
    ['archived', 'old', 'alpha-old', 'blocked', PAST],
  ]);
  assert.equal(reconcileAgentRoster(db, registry('dept-alpha')).movedTasks, open.length);
  assert.deepEqual(
    queryAll("SELECT id FROM tasks WHERE assigned_agent_id = 'old' AND workspace_id = 'alpha-old' ORDER BY id"),
    [{ id: 'archived' }, { id: 'done' }]);
  assert.equal(queryAll("SELECT id FROM tasks WHERE assigned_agent_id = 'kept' AND workspace_id = 'dept-alpha' AND status = id").length, open.length, 'no status changed');
  assert.equal(normalizeIntakeForDispatch('assigned'), true, 'the app can start it on the card that stays');
  settled(['dept-alpha']);
});

test('work in progress and work in review can still finish on the card that stays', () => {
  const db = twoCards([['running', 'old', 'alpha-old', 'in_progress'], ['finished', 'old', 'alpha-old', 'review']]);
  const bundle = { voice: { audience_persona: { id: 'voice-one' } }, decision_context: { input_revision: 0 } };
  for (const [task, state] of [['running', 'running'], ['finished', 'succeeded']]) {
    run(`INSERT INTO task_executions(id,task_id,assignment_version,agent_id,workspace_id,generation,worker_context,session_key,session_id,state,lease_owner,lease_expires_at,idempotency_key,created_at,updated_at)
         VALUES(?,?,0,'old','alpha-old',1,?,?,?,?,'lease',?,?,?,?)`,
      [`run-${task}`, task, JSON.stringify(['alpha-old', null, 'dept-alpha', 'client-co']), `key-${task}`, `session-${task}`, state, PAST, `once-${task}`, PAST, PAST]);
    run("UPDATE tasks SET persona_contract_version = 1, routing_reason = '[owner-direct] named worker' WHERE id = ?", [task]);
    run('INSERT INTO task_execution_preferences(task_id,preference,executor_agent_id,created_at,updated_at) VALUES(?,?,?,?,?)', [task, 'named_worker', 'old', PAST, PAST]);
  }
  run("INSERT INTO task_persona_bundle(task_id,bundle_json,confirm_state,created_at) VALUES('finished',?,'pending',?)", [JSON.stringify(bundle), PAST]);
  run("INSERT INTO task_deliverables(id,task_id,deliverable_type,title,path) VALUES('file-1','finished','url','Result','https://example.com/result')");
  const sha256 = createHash('sha256').update('https://example.com/result').digest('hex');
  const report = { kind: 'persona_used', execution_id: 'run-finished', ...expectedPersonaManifest(bundle), conformance_passed: true, artifacts: [{ deliverable_id: 'file-1', sha256 }] };
  run("INSERT INTO task_activities(id,task_id,agent_id,activity_type,message,metadata) VALUES('note','finished','old','completed','Evidence',?)", [JSON.stringify(report)]);
  run("INSERT INTO task_activities(id,task_id,agent_id,activity_type,message) VALUES('history','finished','old','updated','Written by the old card')");
  const state = () => ({
    running: validateExecutionCompletion('running', { executionId: 'run-running' }),
    finished: requirePersonaConformanceForCompletion('finished'),
  });
  const canFinish = { running: null, finished: { pass: true, reason: 'current_persona_declaration_verified' } };
  assert.deepEqual(state(), canFinish, 'before the move');

  assert.equal(reconcileAgentRoster(db, registry('dept-alpha')).movedTasks, 2);
  assert.deepEqual(state(), canFinish, 'after the move');
  assert.deepEqual(queryAll('SELECT DISTINCT executor_agent_id, policy_revision FROM task_execution_preferences'), [{ executor_agent_id: 'kept', policy_revision: 2 }]);
  assert.deepEqual(queryAll('SELECT DISTINCT assigned_agent_id, routing_reason, assignment_version FROM tasks'), [{ assigned_agent_id: 'kept', routing_reason: '[owner-direct] named worker', assignment_version: 1 }]);
  assert.equal(queryOne<{ agent_id: string }>("SELECT agent_id FROM task_activities WHERE id = 'history'")!.agent_id, 'old', 'the history of the card is not rewritten');
  settled(['dept-alpha']);
});

test('a task move that fails rolls the whole pass back: no card is switched off', () => {
  const db = twoCards([['first', 'old', 'alpha-old', 'assigned'], ['second', 'old', 'alpha-old', 'blocked']]);
  run("UPDATE workspaces SET head_agent_id = 'old' WHERE id = 'alpha-old'");
  db.exec("CREATE TRIGGER fail_move BEFORE UPDATE OF assigned_agent_id ON tasks WHEN OLD.id = 'second' BEGIN SELECT RAISE(ABORT, 'disk says no'); END");
  try {
    const before = rows();
    assert.throws(() => reconcileAgentRoster(db, registry('dept-alpha')), /disk says no/);
    assert.deepEqual(rows(), before);
  } finally {
    db.exec('DROP TRIGGER fail_move');
  }
});
