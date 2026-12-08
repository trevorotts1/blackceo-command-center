/**
 * F-22 (I-36) — ONE department resolver.
 *
 * Before this item two registries disagreed: `departmentGroupOf` matched the
 * hand-kept SPECIALTY_TO_DEPARTMENT table, while every screen called
 * `departmentOf`, which runs `canonicalDeptSlug` first. Measured on main
 * (2026-12-05): of the 40 `ALIAS_MAP` keys, 33 disagreed.
 *
 * Proves:
 *   1. Both resolvers agree for every ALIAS_MAP key, and neither returns null
 *      where the other names a department.
 *   2. The registry is generated from the vendored department-groups.json.
 *   3. Migration 183, on a temp database rewound to pre-182 and seeded with
 *      old-style rows: `ceo` and `video-production` get the right department, a
 *      client-style `customer-success` team is NOT stamped as the shipped
 *      department, an operator-set value is unchanged, a second run changes
 *      nothing, and the task count is unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  REAL_DEPARTMENTS,
  SPECIALTY_TO_DEPARTMENT,
  departmentGroupForWorkspaceRow,
  departmentGroupOf,
} from '../../src/lib/routing/departments.config';
import { DEPARTMENT_ORDER, departmentOf } from '../../src/lib/routing/department-groups';
import { migrations } from '../../src/lib/db/migrations';

const ROOT = path.resolve(__dirname, '../..');

/** Every `'key': 'value',` pair inside canonical-slug.ts's ALIAS_MAP literal. */
function aliasMapKeys(): string[] {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/routing/canonical-slug.ts'), 'utf8');
  const start = src.indexOf('const ALIAS_MAP: Record<string, string> = {');
  assert.ok(start >= 0, 'canonical-slug.ts still carries the ALIAS_MAP literal');
  const block = src.slice(start, src.indexOf('\n};', start));
  return [...block.matchAll(/^\s{2}'([a-z0-9-]+)':\s*'[a-z0-9-]+',?\s*$/gm)].map((m) => m[1]);
}

test('F-22: the two resolvers agree for every ALIAS_MAP key', () => {
  const keys = aliasMapKeys();
  assert.equal(keys.length, 40, `ALIAS_MAP carries 40 keys (got ${keys.length})`);
  const diffs: string[] = [];
  for (const key of keys) {
    const group = departmentGroupOf(key);
    const screen = departmentOf(key);
    if ((group ?? 'custom') !== screen) diffs.push(`${key}: group=${group} departmentOf=${screen}`);
  }
  assert.deepEqual(diffs, [], `resolvers disagree on ${diffs.length} of ${keys.length}: ${diffs.join('; ')}`);
});

test('F-22: a department id resolves to itself; a workspace row that IS one is not stamped', () => {
  for (const id of DEPARTMENT_ORDER) {
    assert.equal(departmentGroupOf(id), id, `${id} resolves to itself (sopDepartmentGroup depends on it)`);
    assert.equal(
      departmentGroupForWorkspaceRow({ id, slug: id, name: id }),
      null,
      `${id} is a group container, never a member of itself`,
    );
  }
});

test('F-22: a client-created identity stays null / custom', () => {
  assert.equal(departmentGroupOf('my-client-invented-team'), null);
  assert.equal(departmentOf('my-client-invented-team'), 'custom');
  assert.equal(departmentGroupForWorkspaceRow({ id: 'u-1', slug: 'my-own-team', name: 'My Own Team' }), null);
});

test('F-22: the registry is generated from the vendored department-groups.json', () => {
  const file = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/lib/routing/department-groups.json'), 'utf8')) as {
    departments: Record<string, { label: string; specialties: string[]; charter: string }>;
  };
  assert.deepEqual(
    REAL_DEPARTMENTS.map((d) => d.slug),
    DEPARTMENT_ORDER,
    'the registry carries exactly the ten departments, in listing order',
  );
  for (const dept of REAL_DEPARTMENTS) {
    const frag = file.departments[dept.slug];
    assert.ok(frag, `${dept.slug} exists in the vendored file`);
    assert.equal(dept.label, frag.label, `${dept.slug} label comes from the file`);
    assert.equal(dept.charter, frag.charter, `${dept.slug} charter comes from the file`);
    assert.deepEqual([...dept.specialties], frag.specialties, `${dept.slug} specialties come from the file`);
  }
  // Editing the file must move the map — no second hand-kept copy.
  assert.equal(SPECIALTY_TO_DEPARTMENT['brand-partnerships'], 'sales-partnerships');
});

// ── Migration 183 ────────────────────────────────────────────────────────────

const M183 = migrations.find((m) => m.id === '183');

/** A pre-182 database: workspaces with NO department_group, plus a task table. */
function pre182Db(): Database.Database {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfc-f22-'));
  const db = new Database(path.join(dir, 'fixture.db'));
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      company_id TEXT DEFAULT 'default'
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      workspace_id TEXT,
      title TEXT
    );
  `);
  const ins = db.prepare('INSERT INTO workspaces (id, name, slug) VALUES (?, ?, ?)');
  const rows: [string, string, string][] = [
    ['master-orchestrator', 'CEO / COM', 'ceo'], // the I-36 wrong-for-the-CEO-row case
    ['video', 'Video', 'video-production'], // an old specialty spelling
    ['ws-1', 'Customer Success Team', 'customer-success'], // a client team
    ['ws-2', 'Marketing', 'marketing'],
  ];
  for (const r of rows) ins.run(...r);
  db.prepare("INSERT INTO tasks (id, workspace_id, title) VALUES ('t1', 'master-orchestrator', 'a')").run();
  db.prepare("INSERT INTO tasks (id, workspace_id, title) VALUES ('t2', 'video', 'b')").run();
  return db;
}

const groupsOf = (db: Database.Database) =>
  Object.fromEntries(
    (db.prepare('SELECT id, department_group FROM workspaces').all() as { id: string; department_group: string | null }[]).map(
      (r) => [r.id, r.department_group],
    ),
  );

test('F-22: migration 183 re-stamps only NULL rows, on a database rewound to pre-182', () => {
  const db = pre182Db();
  try {
    assert.equal(M183?.id, '183', 'migration 183 exists');

    // An operator already chose a department for one row; it must survive.
    db.exec('ALTER TABLE workspaces ADD COLUMN department_group TEXT');
    db.prepare("UPDATE workspaces SET department_group = 'customer-success' WHERE id = 'ws-2'").run();
    const tasksBefore = (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;

    M183!.up(db);
    const got = groupsOf(db);

    assert.equal(got['master-orchestrator'], 'leadership-planning', 'the CEO row gets its real department');
    assert.equal(got['video'], 'creative-media', 'video-production lands in Creative & Media');
    assert.equal(got['ws-1'], null, 'a client-style customer-success team is NOT stamped as the shipped department');
    assert.equal(got['ws-2'], 'customer-success', 'an operator-set value is never overwritten');
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n,
      tasksBefore,
      'task count unchanged',
    );

    // Second run: nothing changes.
    const before = JSON.stringify(groupsOf(db));
    M183!.up(db);
    assert.equal(JSON.stringify(groupsOf(db)), before, 'a second run is a true no-op');
  } finally {
    db.close();
  }
});

test('F-22: migration 183 is no-op on a NULL-free board and on a missing column board', () => {
  const db = pre182Db();
  try {
    M183!.up(db); // adds the column then stamps
    const first = JSON.stringify(groupsOf(db));
    M183!.up(db);
    assert.equal(JSON.stringify(groupsOf(db)), first);
  } finally {
    db.close();
  }
});
