/**
 * WF-08 — the Python build-state sync carries `department_group` onto
 * `workspaces`, using the SAME department registry as the TypeScript config.
 *
 * Plan: FABLE-PLAN-full-consolidation-NOW.md § WF-08 (SUP-1796407943, Wave 1).
 *
 * Proves:
 *   1. scripts/sync-departments-from-build-state.py seeds each build department
 *      with its department_group (explicit entry value wins; otherwise the
 *      registry resolves it; a custom department stays NULL).
 *   2. The script's registry is byte-for-byte the TypeScript registry's map, so
 *      the two readers of departments.json cannot drift.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { SPECIALTY_TO_DEPARTMENT } from '../../src/lib/routing/departments.config';

const ROOT = path.resolve(__dirname, '../..');
const SCRIPT = path.join(ROOT, 'scripts', 'sync-departments-from-build-state.py');

function runPy(code: string, args: string[] = []) {
  const out = spawnSync('python3', ['-I', '-c', code, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (out.status !== 0) {
    throw new Error(`python failed (${out.status}): ${out.stderr || out.stdout}`);
  }
  return out.stdout;
}

const LOADER = `
import importlib.util, json, sys
root, script = sys.argv[1], sys.argv[2]
sys.path.insert(0, root + "/shared-utils")
spec = importlib.util.spec_from_file_location("sync_departments", script)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
`;

test('WF-08: the Python registry equals the TypeScript registry', () => {
  const stdout = runPy(
    LOADER +
      `print(json.dumps(mod.DEPARTMENT_GROUP_OF, sort_keys=True))`,
    [ROOT, SCRIPT],
  );
  const pythonMap = JSON.parse(stdout);
  assert.deepEqual(pythonMap, { ...SPECIALTY_TO_DEPARTMENT }, 'Python and TS department maps must be identical');
});

test('WF-08: the build-state sync stamps department_group on every workspace', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf08-sync-'));
  const dbPath = path.join(tmp, 'mission-control.db');

  const stdout = runPy(
    LOADER +
      `
db_path = sys.argv[3]
departments = [
    {"id": "marketing", "name": "Marketing"},
    {"id": "dept-sales", "name": "Sales"},
    {"id": "presentations", "name": "Presentations", "department_group": "customer-success"},
    {"id": "my-own-team", "name": "My Own Team"},
]
company = {"slug": "acme", "name": "Acme", "industry": "services",
           "brand_primary": "#000", "brand_accent": "#111", "brand_text": "#222"}
mod.reseed_workspaces(db_path, departments, company, prune=False)
print("ok")
`,
    [ROOT, SCRIPT, dbPath],
  );
  assert.equal(stdout.trim().split('\n').pop(), 'ok');

  const check = runPy(
    `
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
rows = dict(conn.execute("SELECT id, department_group FROM workspaces").fetchall())
print(json.dumps(rows, sort_keys=True))
`,
    [dbPath],
  );
  const got = JSON.parse(check);
  assert.equal(got['marketing'], 'marketing-growth');
  assert.equal(got['sales'], 'sales-partnerships', 'the dept- prefix is stripped, then resolved');
  assert.equal(got['presentations'], 'customer-success', 'an explicit department_group on the entry wins');
  assert.equal(got['my-own-team'], null, 'a custom team is never force-filed');

  // A second run is idempotent and adds no rows.
  const again = runPy(
    LOADER +
      `
db_path = sys.argv[3]
departments = [
    {"id": "marketing", "name": "Marketing"},
    {"id": "dept-sales", "name": "Sales"},
    {"id": "presentations", "name": "Presentations", "department_group": "customer-success"},
    {"id": "my-own-team", "name": "My Own Team"},
]
company = {"slug": "acme", "name": "Acme", "industry": "services",
           "brand_primary": "#000", "brand_accent": "#111", "brand_text": "#222"}
mod.reseed_workspaces(db_path, departments, company, prune=False)
print("ok")
`,
    [ROOT, SCRIPT, dbPath],
  );
  assert.equal(again.trim().split('\n').pop(), 'ok');
  const count = runPy(
    `import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("SELECT COUNT(*) FROM workspaces").fetchone()[0])`,
    [dbPath],
  );
  assert.equal(Number(count.trim()), 4, 're-running sync never duplicates a workspace');
});
