/**
 * CORE-01 — the Command Center checks the roster and falls back to the
 * department head.
 *
 * Proof required by the unit:
 *   • a registered specialty agent resolves to itself;
 *   • a folder with no roster entry is skipped and the department head is used;
 *   • a custom workspace resolves to its own agent;
 *   • neither found: held as today (null → no_specialist_runtime);
 *   • both callers give the same answer;
 *   • a box with no `rosterModel` marker behaves exactly as before.
 *
 * Hermetic: OPENCLAW_ROOT, the build-state workspace and DATABASE_PATH all point
 * at throwaway temp paths. The test runner is launched with HOME=$(mktemp -d)
 * so no probe can reach the operator's own ~/.openclaw.
 */

import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core01-fallback-'));
const OC_ROOT = path.join(ROOT, 'oc');
const AGENTS = path.join(OC_ROOT, 'agents');
const WORKSPACE_ROOT = path.join(ROOT, 'workspace');
fs.mkdirSync(AGENTS, { recursive: true });
fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });

process.env.OPENCLAW_ROOT = OC_ROOT;
process.env.OPENCLAW_WORKSPACE_ROOT = WORKSPACE_ROOT;

const CONFIG = path.join(OC_ROOT, 'openclaw.json');
const STATE = path.join(WORKSPACE_ROOT, '.workforce-build-state.json');

/** Registry = the roster. Only these runtime ids exist, as far as routing may see. */
function roster(ids: string[]): void {
  fs.writeFileSync(CONFIG, JSON.stringify({ agents: { list: ids.map((id) => ({ id })) } }));
}

/** Folder on disk. A retired agent's folder is kept on purpose. */
function folder(id: string): void {
  fs.mkdirSync(path.join(AGENTS, id), { recursive: true });
}

function marker(rosterModel: string | null): void {
  fs.writeFileSync(
    STATE,
    JSON.stringify(rosterModel ? { rosterModel, phase: 'added' } : { phase: 'added' }),
  );
}

let run: typeof import('../../src/lib/db')['run'];
let queryOne: typeof import('../../src/lib/db')['queryOne'];
let closeDb: typeof import('../../src/lib/db')['closeDb'];
let resolveSpecialistSessionKey: typeof import('../../src/lib/routing/executor-runtime')['resolveSpecialistSessionKey'];
let DEPARTMENT_HEAD_FALLBACK: typeof import('../../src/lib/routing/executor-runtime')['DEPARTMENT_HEAD_FALLBACK'];

const SID = 'core01-session';

test.before(async () => {
  ({ run, queryOne, closeDb } = await import('../../src/lib/db'));
  ({ resolveSpecialistSessionKey, DEPARTMENT_HEAD_FALLBACK } = await import('../../src/lib/routing/executor-runtime'));

  run("INSERT INTO companies(id,name,slug) VALUES('core01-co','Core01','core01-co')");
  // W1: service team in a real department, no department folder of its own.
  run("INSERT INTO workspaces(id,name,slug,company_id,department_group) VALUES('ws-web','Web','delivery-team','core01-co','technology-automation')");
  // W2: department whose specialty folder exists on disk but is retired off the roster.
  run("INSERT INTO workspaces(id,name,slug,company_id,department_group) VALUES('ws-market','Marketing','retired-team','core01-co','marketing-growth')");
  // W3: a client's own custom team — no department group (never force-filed).
  run("INSERT INTO workspaces(id,name,slug,company_id) VALUES('ws-custom','Grant Writing','grant-writing','core01-co')");
  // W4: nothing resolves.
  run("INSERT INTO workspaces(id,name,slug,company_id,department_group) VALUES('ws-empty','QA','empty-team','core01-co','quality-reliability')");
  // W5: General Task — its head has always been dept-general-task.
  run("INSERT INTO workspaces(id,name,slug,company_id,department_group) VALUES('ws-general','General Task','general-team','core01-co','general')");

  run("INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES('a-web','Hana','web-development',0,'standby','ws-web')");
  run("INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES('a-market','Mira','graphics-legacy',0,'standby','ws-market')");
  run("INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES('a-custom','Gus','writer',0,'standby','ws-custom')");
  run("INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES('a-empty','Quinn','qa',0,'standby','ws-empty')");
  run("INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES('a-general','Gale','analyst',0,'standby','ws-general')");

  // Folders: the two specialty runtimes, the custom team's own folder, both heads.
  for (const id of ['dept-web-development', 'dept-graphics-legacy', 'grant-writing', 'dept-marketing-growth', 'dept-general-task']) folder(id);
});

test.after(() => {
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function resolve(agentId: string, workspaceId: string): string | null {
  const agent = queryOne<import('../../src/lib/types').Agent>('SELECT * FROM agents WHERE id=?', [agentId])!;
  return resolveSpecialistSessionKey(agent, SID, workspaceId, 'core01-test');
}

test('CORE-01 exports the marker constant the converter looks for', () => {
  assert.equal(DEPARTMENT_HEAD_FALLBACK, 'core-v1');
});

test('core box: a registered specialty agent resolves to itself', () => {
  marker('core-v1');
  roster(['dept-web-development', 'dept-graphics-legacy', 'grant-writing', 'dept-marketing-growth', 'dept-general-task']);
  assert.equal(resolve('a-web', 'ws-web'), `agent:dept-web-development:${SID}`);
});

test('core box: a folder with no roster entry is skipped and the department head is used', () => {
  marker('core-v1');
  // dept-graphics-legacy has a folder but was retired: not on the roster.
  roster(['dept-marketing-growth', 'dept-general-task']);
  assert.equal(resolve('a-market', 'ws-market'), `agent:dept-marketing-growth:${SID}`);
});

test('core box: a custom workspace resolves to its own agent', () => {
  marker('core-v1');
  roster(['grant-writing']);
  assert.equal(resolve('a-custom', 'ws-custom'), `agent:grant-writing:${SID}`);
});

test('core box: General resolves to dept-general-task, never dept-general', () => {
  marker('core-v1');
  roster(['dept-general-task']);
  assert.equal(resolve('a-general', 'ws-general'), `agent:dept-general-task:${SID}`);
});

test('core box: neither found is held exactly as today (null, no agent:main)', () => {
  marker('core-v1');
  roster(['dept-general-task']);
  assert.equal(resolve('a-empty', 'ws-empty'), null);
});

test('a box with no rosterModel marker behaves exactly as before: folder alone still resolves', () => {
  marker(null);
  // Not on the roster — on a pre-core box that is invisible, as it always was.
  roster(['dept-marketing-growth']);
  assert.equal(resolve('a-market', 'ws-market'), `agent:dept-graphics-legacy:${SID}`);
});

test('a box with no rosterModel marker never falls back to the department head', () => {
  marker(null);
  roster(['dept-marketing-growth']);
  assert.equal(resolve('a-empty', 'ws-empty'), null);
});

test('both dispatch callers use the one shared resolver', async () => {
  const routeSrc = fs.readFileSync(path.resolve(__dirname, '../../src/app/api/tasks/[id]/dispatch/route.ts'), 'utf8');
  assert.ok(
    /import\s*\{\s*resolveSpecialistSessionKey\s*\}\s*from\s*'@\/lib\/routing\/executor-runtime'/.test(routeSrc),
    'the dispatch route must import the shared resolver',
  );
  assert.ok(
    !/function\s+resolveSpecialistSessionKey/.test(routeSrc),
    'the dispatch route must not carry a private copy of the resolver',
  );
  // task-dispatcher re-exports the same function object (one answer for both callers).
  const dispatcher = await import('../../src/lib/task-dispatcher');
  assert.equal(
    dispatcher.resolveSpecialistSessionKey,
    resolveSpecialistSessionKey,
    'task-dispatcher and executor-runtime must hand out the very same resolver',
  );
});
