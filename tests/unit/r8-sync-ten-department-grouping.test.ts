/**
 * R8-SYNC — WF-08 (Fable plan, SUP-1796408333), item R8-SYNC.
 *
 * The consolidation moves every role from `departments/<specialty>/…` to
 * `departments/<department>/<specialty>/…`. Two things must survive that move:
 *
 *   1. agent-sync resolves an agent's department through the TEN-department
 *      grouping — the specialty still wins for workspace lookup (so an existing
 *      specialty workspace is never abandoned), and the department group is the
 *      answer when the tree has already collapsed to the group folder.
 *   2. the sop_embeddings row identity is `sops.id` and nothing else, so the
 *      same SOP has the same row identifier in the old layout and the migrated
 *      layout, and the backfill never re-keys a vector.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-sync-'));
Object.assign(process.env, {
  DATABASE_PATH: path.join(root, 'fixture.db'),
  CC_TEST_FIXTURE_ROOT: root,
  OPENCLAW_ROOT: path.join(root, 'openclaw'),
  OPENCLAW_COMPANY_ROOT: path.join(root, 'company'),
  WORKSPACE_BASE_PATH: root,
  OPENCLAW_WORKSPACE_ROOT: root,
  BCC_DEVICE_IDENTITY_DIR: path.join(root, 'identity'),
  OPENCLAW_CLI_BIN: '/usr/bin/false',
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
  OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  SOP_EMBEDDING_PROVIDER: 'openai',
  OPENAI_API_KEY: '',
  MC_INSTALLATION_ID: 'r8-sync-fixture',
});
delete process.env.MC_COMPANY_ID;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('r8-sync fixture forbids network');
};

let db: typeof import('../../src/lib/db');
let resolveAgentDeptWorkspace: typeof import('../../src/lib/openclaw/agent-sync')['resolveAgentDeptWorkspace'];
let sopEmbeddingRowKey: typeof import('../../src/lib/sop-embeddings')['sopEmbeddingRowKey'];
let sopDepartmentGroup: typeof import('../../src/lib/sop-embeddings')['sopDepartmentGroup'];

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb(); // full migration chain on the temp DB

  ({ resolveAgentDeptWorkspace } = await import('../../src/lib/openclaw/agent-sync'));
  ({ sopEmbeddingRowKey, sopDepartmentGroup } = await import('../../src/lib/sop-embeddings'));

  fs.mkdirSync(path.join(root, 'openclaw', 'agents', 'main'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'openclaw', 'openclaw.json'),
    JSON.stringify({ agents: { list: [{ id: 'main' }] } }),
  );

  db.run(
    `INSERT INTO workspaces (id, name, slug, description, sort_order)
     VALUES ('default', 'General', 'default', 'Structural default', 50000)`,
  );
  // A real specialty workspace (old layout).
  db.run(`INSERT INTO workspaces (id, name, slug) VALUES ('marketing', 'Marketing', 'marketing')`);
  // A department-group workspace (migrated layout) with NO specialty row.
  db.run(
    `INSERT INTO workspaces (id, name, slug) VALUES ('creative-media', 'Creative & Media', 'creative-media')`,
  );
});

test.after(() => {
  globalThis.fetch = originalFetch;
  db?.closeDb();
  fs.rmSync(root, { recursive: true, force: true });
});

test('R8-SYNC: agent-sync names the ten-department group, specialty workspace still wins', () => {
  const got = resolveAgentDeptWorkspace(db.getDb(), 'dept-marketing', 'Marketing Specialist');
  assert.equal(got.dept, 'marketing');
  assert.equal(got.workspaceId, 'marketing', 'the real specialty workspace is still the target');
  assert.equal(got.departmentGroup, 'marketing-growth');
});

test('R8-SYNC: agent-sync falls back to the department-group workspace on a migrated tree', () => {
  // `audio` has no workspace row on this fixture (presentations is always seeded
  // as an engine workspace by migration 114, so it can never play this case).
  const got = resolveAgentDeptWorkspace(db.getDb(), 'dept-audio', 'Audio Producer');
  assert.equal(got.departmentGroup, 'creative-media');
  assert.equal(
    got.workspaceId,
    'creative-media',
    'no audio workspace exists — the group workspace catches it instead of default',
  );
});

test('R8-SYNC: an unknown identity stays ungrouped and default, never force-filed', () => {
  const got = resolveAgentDeptWorkspace(db.getDb(), 'dept-my-own-team', 'Widget Wizard');
  assert.equal(got.dept, null);
  assert.equal(got.departmentGroup, null, 'a client-created identity has no home department');
  assert.equal(got.workspaceId, 'default');
});

test('R8-SYNC: department identifiers read through the ten groups', () => {
  assert.equal(sopDepartmentGroup('presentations'), 'creative-media');
  assert.equal(sopDepartmentGroup('marketing'), 'marketing-growth');
  assert.equal(sopDepartmentGroup('creative-media'), 'creative-media', 'a group id resolves to itself');
  assert.equal(sopDepartmentGroup('general-task'), 'general', 'DEC6 CORE-03: General Task homes in the eleventh department');
  assert.equal(sopDepartmentGroup('scheduling-dispatch'), 'operations-delivery');
  assert.equal(sopDepartmentGroup('my-own-team'), null);
  assert.equal(sopDepartmentGroup(null), null);
  assert.equal(sopDepartmentGroup(''), null);
});

test('R8-SYNC: the sop_embeddings row identity is the SOP id in both layouts', () => {
  const oldLayout = { id: 'role-library:presentations/deck-designer', department: 'presentations' };
  const migrated = { id: 'role-library:presentations/deck-designer', department: 'creative-media' };
  assert.equal(sopEmbeddingRowKey(oldLayout), 'role-library:presentations/deck-designer');
  assert.equal(
    sopEmbeddingRowKey(oldLayout),
    sopEmbeddingRowKey(migrated),
    'moving the file must never change the vector row identifier',
  );
  assert.throws(() => sopEmbeddingRowKey({ id: '  ' }), /sop id/i);
});
