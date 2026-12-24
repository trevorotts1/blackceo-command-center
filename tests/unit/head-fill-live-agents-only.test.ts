/**
 * An empty department head is filled only with an active card of an agent the
 * gateway runs now; otherwise it stays empty for the converter.
 *
 * The two shapes this pins, both from a real restart and a real upgrade boot:
 * heads filled with cards that were inactive or bound to no live agent, and
 * empty heads given their inactive `head-agent-<workspace>` card.
 */
import './_isolated-db';

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { schema } from '../../src/lib/db/schema';
import { ensureWorkspaceHeadAgents, runMigrations } from '../../src/lib/db/migrations';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-head-fill-'));
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

/** Run `fn` against this openclaw.json (null = no file) and an empty home; returns the head log lines. */
function withGateway(config: string | null, fn: () => void): string[] {
  const root = fs.mkdtempSync(path.join(sandbox, 'root-'));
  if (config !== null) fs.writeFileSync(path.join(root, 'openclaw.json'), config);
  const env: Record<string, string | undefined> = {
    HOME: root, OPENCLAW_ROOT: root, MASTER_FILES_DIR: undefined, ZERO_HUMAN_COMPANY_DIR: undefined, BLACKCEO_COMMAND_CENTER_ROOT: undefined,
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const set = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  };
  const lines: string[] = [];
  const log = console.log;
  set(env);
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try {
    fn();
  } finally {
    console.log = log;
    set(saved);
  }
  return lines.filter((line) => line.startsWith('[Auto-seed Heads]'));
}

const boot = (db: Database.Database, config: string | null) => withGateway(config, () => runMigrations(db));

// The whole chain runs once; every test starts from a copy of that booted board.
const template = (() => {
  const db = new Database(':memory:');
  db.exec(schema);
  db.prepare("INSERT INTO companies(id,name,slug) VALUES('client-co','Client Co','client-co')").run();
  boot(db, null);
  return db.serialize();
})();

type Card = { id: string; ws: string; bound?: string | null; active?: 0 | 1; role?: string; at?: string };
function board(cards: Card[]): Database.Database {
  const db = new Database(template);
  db.pragma('foreign_keys = ON');
  for (const ws of new Set(cards.map((c) => c.ws)))
    db.prepare("INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,'client-co')").run(ws, ws, ws);
  for (const c of cards)
    db.prepare("INSERT INTO agents(id,name,role,workspace_id,openclaw_agent_id,is_active,role_type,created_at) VALUES(?,?,'Specialist',?,?,?,?,?)")
      .run(c.id, c.id, c.ws, c.bound ?? null, c.active ?? 1, c.role ?? 'specialist', c.at ?? '2026-02-01');
  return db;
}
const headOf = (db: Database.Database, ws: string) =>
  (db.prepare('SELECT head_agent_id AS head FROM workspaces WHERE id = ?').get(ws) as { head: string | null }).head;
const emptyHeads = (db: Database.Database) =>
  (db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE archived_at IS NULL AND COALESCE(head_agent_id,'') = ''").get() as { n: number }).n;
const headCards = (db: Database.Database) =>
  db.prepare("SELECT id FROM agents WHERE id LIKE 'head-agent-%' ORDER BY id").all().map((r) => (r as { id: string }).id);
const dump = (db: Database.Database) =>
  JSON.stringify(['workspaces', 'agents'].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all()));

test('a restart fills a head only with an active card bound to a live agent', () => {
  const db = board([
    { id: 'alpha-retired', ws: 'alpha', bound: 'dept-alpha', active: 0, role: 'leadership' },
    { id: 'beta-unbound', ws: 'beta', role: 'leadership' },
    { id: 'gamma-gone', ws: 'gamma', bound: 'dept-gamma-old', role: 'leadership' },
    // The live card is neither the oldest nor the only leader here.
    { id: 'delta-retired', ws: 'delta', bound: 'dept-delta', active: 0, role: 'leadership', at: '2026-01-01' },
    { id: 'delta-unbound', ws: 'delta', role: 'leadership', at: '2026-01-02' },
    { id: 'delta-live', ws: 'delta', bound: 'dept-delta' },
    { id: 'dept-epsilon', ws: 'epsilon' },
    // Among live cards: leadership first, then the oldest, as before.
    { id: 'zeta-worker', ws: 'zeta', bound: 'zeta-1', at: '2026-01-01' },
    { id: 'zeta-lead-new', ws: 'zeta', bound: 'zeta-2', role: 'leadership', at: '2026-01-03' },
    { id: 'zeta-lead-old', ws: 'zeta', bound: 'zeta-3', role: 'leadership', at: '2026-01-02' },
  ]);
  const live = ['main', 'dept-alpha', 'dept-delta', 'dept-epsilon', 'zeta-1', 'zeta-2', 'zeta-3'];
  const roster = JSON.stringify({ agents: { entries: Object.fromEntries(live.map((id) => [id, { name: id }])) } });

  const lines = boot(db, roster);

  assert.equal(headOf(db, 'alpha'), null, 'an inactive card is never made head, even bound to a live agent');
  assert.equal(headOf(db, 'beta'), null, 'an active card bound to no agent is never made head');
  assert.equal(headOf(db, 'gamma'), null, 'an active card bound to an agent the gateway no longer runs is never made head');
  assert.equal(headOf(db, 'delta'), 'delta-live', 'filled through openclaw_agent_id');
  assert.equal(headOf(db, 'epsilon'), 'dept-epsilon', 'filled through the card\'s own registered id');
  assert.equal(headOf(db, 'zeta'), 'zeta-lead-old');
  assert.deepEqual(headCards(db), [], 'no head card is invented');
  assert.deepEqual(lines, [
    `[Auto-seed Heads] Filled 3 empty department head(s) with a live agent's card; left ${emptyHeads(db)} empty for the converter`,
  ]);

  const settled = dump(db);
  boot(db, roster);
  assert.equal(dump(db), settled, 'a second boot changes nothing');
  db.close();
});

test('an upgrade boot leaves a head empty when its only cards are inactive head-agent cards', () => {
  const departments = ['alpha', 'beta', 'gamma'];
  const db = board(departments.map((ws) => ({ id: `head-agent-${ws}`, ws, active: 0, role: 'leadership' })));

  boot(db, JSON.stringify({ agents: { list: [{ id: 'main' }, { id: 'dept-alpha' }] } }));

  for (const ws of departments) assert.equal(headOf(db, ws), null, `${ws} is left for the converter`);
  assert.deepEqual(headCards(db), departments.map((ws) => `head-agent-${ws}`), 'no other head card appears');
  assert.equal(
    (db.prepare("SELECT COUNT(*) AS n FROM agents WHERE id LIKE 'head-agent-%' AND is_active = 1").get() as { n: number }).n, 0,
    'and none is switched on',
  );
  db.close();
});

for (const [shape, config] of Object.entries({
  'no openclaw.json': null,
  'an openclaw.json that does not parse': '{ "agents": ',
  'a roster with no agents': '{"agents":{"entries":{},"list":[]}}',
})) {
  test(`nothing is filled from ${shape}`, () => {
    const db = board([{ id: 'dept-alpha', ws: 'alpha', bound: 'dept-alpha', role: 'leadership' }]);
    const before = dump(db);
    withGateway(config, () => {
      assert.equal(ensureWorkspaceHeadAgents(db).promoted, 0);
    });
    assert.equal(dump(db), before);
    db.close();
  });
}

test('before is_active and openclaw_agent_id exist, only a registered card id fills a head', () => {
  const cards: Card[] = [
    { id: 'alpha-unbound', ws: 'alpha', role: 'leadership' },
    { id: 'dept-beta', ws: 'beta' },
    { id: 'gamma-bound', ws: 'gamma', bound: 'dept-gamma' },
  ];
  const live = new Set(['dept-beta', 'dept-gamma']);

  const noActive = board(cards);
  noActive.exec('DROP INDEX IF EXISTS idx_agents_is_active; ALTER TABLE agents DROP COLUMN is_active');
  ensureWorkspaceHeadAgents(noActive, live);
  assert.deepEqual(['alpha', 'beta', 'gamma'].map((ws) => headOf(noActive, ws)), [null, 'dept-beta', 'gamma-bound']);
  noActive.close();

  const neither = board(cards);
  neither.exec('DROP INDEX IF EXISTS idx_agents_is_active; ALTER TABLE agents DROP COLUMN is_active; ALTER TABLE agents DROP COLUMN openclaw_agent_id');
  ensureWorkspaceHeadAgents(neither, live);
  assert.deepEqual(['alpha', 'beta', 'gamma'].map((ws) => headOf(neither, ws)), [null, 'dept-beta', null]);
  neither.close();
});
