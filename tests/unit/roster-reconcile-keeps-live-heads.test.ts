/**
 * The roster pass cannot leave a consolidated board without its heads.
 *
 * `reconcileAgentRoster` keeps ONE active row per registered agent id over the
 * whole table. On a consolidated board every live workspace, folded specialties
 * included, names the one active card of a live agent as its head. Each shape
 * below is a board where another row is the same registered agent; the REAL pass
 * runs on it and must keep the head, not whichever row the table lists first.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDb, queryAll, run } from '../../src/lib/db';
import { ensureWorkspaceHeadAgents } from '../../src/lib/db/migrations';
import { reconcileAgentRoster } from '../../src/lib/agents/roster-reconcile';
import { resolveDepartmentHead } from '../../src/lib/routing/executor-runtime';

const REGISTRY = ['main', 'dept-general-task', 'dept-marketing-growth', 'dept-custom-a', 'dept-custom-b'].map((id) => ({ id, name: id }));
const LIVE = new Set(REGISTRY.map((e) => e.id));
const HEAD = 'head-agent-dept-marketing-growth';

type Card = [id: string, workspace: string, bound: string | null, active: number, role?: string];
/** Rows in table order: `before` the consolidated heads, then the heads, then `after`. */
function board(before: Card[], after: Card[] = []) {
  const db = getDb();
  db.pragma('foreign_keys = OFF');
  for (const table of ['tasks', 'agents', 'workspaces']) run(`DELETE FROM ${table}`);
  for (const company of ['client-a', 'client-b']) run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [company, company, company]);
  const workspaces: [string, string, string, string, string | null][] = [
    ['ceo', 'ceo', 'client-a', 'main', 'leadership-planning'],
    ['general-task', 'general-task', 'client-a', 'dept-general-task', 'general'],
    ['dept-marketing-growth', 'marketing-growth', 'client-a', HEAD, 'marketing-growth'],
    ['marketing', 'marketing', 'client-a', HEAD, 'marketing-growth'],
    ['communications', 'communications', 'client-a', HEAD, 'marketing-growth'],
    ['custom-a', 'custom-a', 'client-a', 'dept-custom-a', null],
    ['custom-b', 'custom-b', 'client-b', '0123456789abcdef', null],
  ];
  for (const [id, slug, company, head, group] of workspaces)
    run('INSERT INTO workspaces(id,name,slug,company_id,head_agent_id,department_group) VALUES(?,?,?,?,?,?)', [id, slug.replace('-', ' '), slug, company, head, group]);
  run("INSERT INTO workspaces(id,name,slug,company_id,head_agent_id,archived_at) VALUES('legal','Legal','legal','client-a','head-agent-legal','2026-01-01')");
  const heads: Card[] = [
    ['main', 'ceo', 'main', 1],
    ['dept-general-task', 'general-task', 'dept-general-task', 1],
    [HEAD, 'dept-marketing-growth', 'dept-marketing-growth', 1],
    ['dept-custom-a', 'custom-a', 'dept-custom-a', 1, 'Head Of Custom A'],
    ['0123456789abcdef', 'custom-b', 'dept-custom-b', 1, 'Head Of Custom B'],
  ];
  for (const [id, workspace, bound, active, role] of [...before, ...heads, ...after])
    run('INSERT INTO agents(id,name,role,workspace_id,openclaw_agent_id,is_active,is_master) VALUES(?,?,?,?,?,?,?)', [id, id, role ?? 'Specialist', workspace, bound, active, id === 'main' ? 1 : 0]);
  db.pragma('foreign_keys = ON');
  return db;
}
const dump = () => JSON.stringify([
  queryAll('SELECT id,name,workspace_id,openclaw_agent_id,is_active,is_master,status FROM agents ORDER BY rowid'),
  queryAll('SELECT id,company_id,head_agent_id,archived_at FROM workspaces ORDER BY id'),
]);

const shapes: Record<string, [Card[], Card[]?]> = {
  'old cards retired and unbound, before the head in the table': [[['head-agent-marketing', 'marketing', null, 0], ['qc-agent-marketing', 'marketing', null, 0]]],
  'an old card still bound to the same agent, before the head': [[['head-agent-marketing', 'marketing', 'dept-marketing-growth', 0]]],
  'a card whose own id is the registered id, before the head bound to it': [[['dept-marketing-growth', 'marketing', null, 0]]],
  'the same card added by the gateway sync, after the head': [[], [['dept-marketing-growth', 'ceo', null, 1]]],
  'a card in a client-created team bound to the same agent, before the head': [[['team-helper', 'custom-a', 'dept-marketing-growth', 1], ['team-member', 'custom-a', null, 1]]],
  'another company\'s old card bound to the same agent, before the head': [[['old-card-b', 'custom-b', 'dept-marketing-growth', 1]]],
  'the card an archived workspace names, bound to the same agent, before the head': [[['head-agent-legal', 'legal', 'dept-marketing-growth', 1]]],
};

for (const [shape, [before, after]] of Object.entries(shapes)) {
  test(`heads survive the roster pass: ${shape}`, () => {
    const db = board(before, after);
    const wanted = queryAll('SELECT id, head_agent_id FROM workspaces ORDER BY id');
    reconcileAgentRoster(db, REGISTRY);

    const headless = queryAll<{ slug: string; head_agent_id: string; bound: string | null; is_active: number | null }>(
      `SELECT w.slug, w.head_agent_id, a.openclaw_agent_id AS bound, a.is_active FROM workspaces w LEFT JOIN agents a ON a.id = w.head_agent_id
        WHERE w.archived_at IS NULL`).filter((w) => w.is_active !== 1 || !(LIVE.has(w.head_agent_id) || LIVE.has(w.bound ?? '')));
    assert.deepEqual(headless, [], 'every live workspace has an active head on a live agent');
    for (const { id } of REGISTRY) {
      assert.equal(queryAll('SELECT id FROM agents WHERE is_active = 1 AND (id = ? OR openclaw_agent_id = ?)', [id, id]).length, 1, `${id}: one active row`);
    }
    if (before.some(([id]) => id === 'team-member')) {
      assert.equal(queryAll("SELECT 1 FROM agents WHERE id = 'team-member' AND is_active = 1").length, 1, 'a client team keeps its own card');
    }
    assert.deepEqual(queryAll('SELECT id, head_agent_id FROM workspaces ORDER BY id'), wanted, 'no head pointer moved');
    assert.equal(resolveDepartmentHead('marketing', { companyId: 'client-a' }).agentId, HEAD);

    const settled = dump();
    const second = reconcileAgentRoster(db, REGISTRY);
    assert.deepEqual([second.markedInactive, second.reactivated, second.created, second.renamedHeads], [0, 0, 0, 0]);
    // The boot repair pass finds nothing to fill either.
    const boot = ensureWorkspaceHeadAgents(db);
    assert.deepEqual([boot.promoted, boot.created], [0, 0]);
    assert.equal(dump(), settled, 'a second pass changes nothing');
  });
}

test('two live heads for one registered agent: the one heading the agent\'s own department stays and heads both', () => {
  const db = board([['head-agent-marketing', 'marketing', 'dept-marketing-growth', 1]]);
  run("UPDATE workspaces SET head_agent_id = 'head-agent-marketing' WHERE id = 'marketing'");
  reconcileAgentRoster(db, REGISTRY);
  assert.deepEqual(queryAll("SELECT id FROM agents WHERE is_active = 1 AND openclaw_agent_id = 'dept-marketing-growth'"), [{ id: HEAD }]);
  assert.deepEqual(queryAll("SELECT DISTINCT head_agent_id FROM workspaces WHERE id IN ('marketing', 'dept-marketing-growth')"), [{ head_agent_id: HEAD }]);
});
