/**
 * ROW A24 — the Command Center's department-head fallback reads the build-state
 * file the converter writes.
 *
 * Measured on the operator Mac, 2026-12-09:
 *   • `agents.defaults.workspace` is `~/clawd` — a folder with NO
 *     `.workforce-build-state.json` (`ls` ENOENT).
 *   • `core-company-convert.py` writes `rosterModel` into
 *     `<openclaw root>/workspace/.workforce-build-state.json`, which exists.
 *   • `coreRosterModel()` read only `buildStatePath()` (the workspace above), so
 *     the marker could never be seen and the fallback stayed off forever — even
 *     after a successful conversion. That is the gap order A24 names.
 *
 * The cases:
 *   • marker only at `<root>/workspace` and the workspace has no state file:
 *     the fallback FIRES (fails on main, which returns null);
 *   • marker only at the workspace path: the fallback still fires (the
 *     original, tested behaviour — no regression);
 *   • no marker anywhere: nothing fires (a pre-core box is byte-for-byte today).
 *
 * Hermetic: OPENCLAW_ROOT, OPENCLAW_WORKSPACE_ROOT and DATABASE_PATH all point
 * at throwaway temp paths.
 */

import '../unit/_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'row-a24-buildstate-'));
const OC_ROOT = path.join(ROOT, 'oc');
const AGENTS = path.join(OC_ROOT, 'agents');
const WORKSPACE = path.join(ROOT, 'workspace-no-state'); // the ~/clawd shape
fs.mkdirSync(AGENTS, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

process.env.OPENCLAW_ROOT = OC_ROOT;
process.env.OPENCLAW_WORKSPACE_ROOT = WORKSPACE;

const CONFIG = path.join(OC_ROOT, 'openclaw.json');
const ROOT_STATE = path.join(OC_ROOT, 'workspace', '.workforce-build-state.json');
const WS_STATE = path.join(WORKSPACE, '.workforce-build-state.json');

function roster(ids: string[]): void {
  fs.writeFileSync(CONFIG, JSON.stringify({ agents: { list: ids.map((id) => ({ id })) } }));
}
function folder(id: string): void {
  fs.mkdirSync(path.join(AGENTS, id), { recursive: true });
}
function writeState(target: string, body: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(body));
}
function clearStates(): void {
  for (const p of [ROOT_STATE, WS_STATE]) fs.rmSync(p, { force: true });
}

let run: typeof import('../../src/lib/db')['run'];
let queryOne: typeof import('../../src/lib/db')['queryOne'];
let closeDb: typeof import('../../src/lib/db')['closeDb'];
let resolveSpecialistSessionKey: typeof import('../../src/lib/routing/executor-runtime')['resolveSpecialistSessionKey'];

const SID = 'row-a24-session';

test.before(async () => {
  ({ run, queryOne, closeDb } = await import('../../src/lib/db'));
  ({ resolveSpecialistSessionKey } = await import('../../src/lib/routing/executor-runtime'));

  run("INSERT INTO companies(id,name,slug) VALUES('a24-co','A24','a24-co')");
  run("INSERT INTO workspaces(id,name,slug,company_id,department_group) VALUES('ws-a24','Marketing','retired-specialty','a24-co','marketing-growth')");
  run("INSERT INTO agents(id,name,role,is_master,status,workspace_id) VALUES('a-a24','Mira','graphics-legacy',0,'standby','ws-a24')");

  roster(['dept-marketing-growth']);
  // The retired specialty's folder is kept on disk on purpose.
  for (const id of ['dept-graphics-legacy', 'dept-marketing-growth']) folder(id);
});

test.after(() => {
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function resolve(): string | null {
  const agent = queryOne<import('../../src/lib/types').Agent>('SELECT * FROM agents WHERE id=?', ['a-a24'])!;
  return resolveSpecialistSessionKey(agent, SID, 'ws-a24', 'row-a24');
}

test('ROW A24: the marker is honoured where the converter writes it even when the workspace has no build state', () => {
  clearStates();
  writeState(ROOT_STATE, { rosterModel: 'core-v1', coreCompanyPhase: 'retired' });
  // The workspace folder has NO .workforce-build-state.json — the ~/clawd shape.
  assert.equal(fs.existsSync(WS_STATE), false);
  assert.equal(resolve(), `agent:dept-marketing-growth:${SID}`);
});

test('ROW A24: the marker in the workspace build state still fires (no regression)', () => {
  clearStates();
  writeState(WS_STATE, { rosterModel: 'core-v1' });
  assert.equal(resolve(), `agent:dept-marketing-growth:${SID}`);
});

test('ROW A24: neither file carries the marker — nothing fires, exactly as before', () => {
  clearStates();
  writeState(ROOT_STATE, { coreCompanyPhase: 'retired' });
  writeState(WS_STATE, { phase: 'added' });
  // Pre-core order: the folder alone resolves (dept-graphics-legacy), never the
  // head. A fired fallback would answer dept-marketing-growth — so this pins it.
  assert.equal(resolve(), `agent:dept-graphics-legacy:${SID}`);
});
