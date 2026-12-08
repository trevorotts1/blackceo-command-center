/**
 * WF-08 — the ten real departments + `workspaces.department_group`.
 *
 * Plan: FABLE-PLAN-full-consolidation-NOW.md § WF-08 (SUP-1796407943, Wave 1).
 *
 * Proves:
 *   1. REAL_DEPARTMENTS is exactly the ten departments from the master document.
 *   2. Every existing DEFAULT_DEPARTMENTS team row (the 26-department floor,
 *      untouched) carries a `departmentGroup` that is one of the ten.
 *   3. The registry resolves specialties, the `dept-` prefix, and the two
 *      compatibility aliases to a department — and an unknown identifier to null.
 *   4. Migration 182 adds `workspaces.department_group` and backfills every
 *      existing row; it is idempotent and never overwrites a stamped value.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  DEFAULT_DEPARTMENTS,
  REAL_DEPARTMENTS,
  SPECIALTY_TO_DEPARTMENT,
  departmentGroupOf,
  specialtiesOfDepartment,
} from '../../src/lib/routing/departments.config';
import { migrations } from '../../src/lib/db/migrations';
import groupsFile from '../../src/lib/routing/department-groups.json';

const TEN = [
  'leadership-planning',
  'marketing-growth',
  'sales-partnerships',
  'creative-media',
  'technology-automation',
  'customer-success',
  'operations-delivery',
  'finance-legal',
  'quality-reliability',
  'personal-assistance',
];

test('WF-08: REAL_DEPARTMENTS is exactly the ten departments, in order', () => {
  assert.deepEqual(REAL_DEPARTMENTS.map((d) => d.slug), TEN);
  for (const d of REAL_DEPARTMENTS) {
    assert.ok(d.label.trim(), `${d.slug} has a label`);
    assert.ok(d.specialties.length > 0, `${d.slug} keeps its specialties`);
  }
});

test('WF-08: every existing team row (26 floor) carries a valid departmentGroup', () => {
  assert.equal(DEFAULT_DEPARTMENTS.length, 26, 'the 26-department floor is unchanged');
  for (const row of DEFAULT_DEPARTMENTS) {
    assert.ok(row.departmentGroup, `${row.id} must carry departmentGroup`);
    // DEC6 CORE-03: the General Task row homes in the eleventh department, `general`.
    assert.ok(
      [...TEN, 'general'].includes(row.departmentGroup!),
      `${row.id} -> ${row.departmentGroup} must be one of the ten or general`,
    );
  }
});

test('WF-08: every floor id is a registered specialty of the group it names', () => {
  for (const row of DEFAULT_DEPARTMENTS) {
    const group = row.departmentGroup === 'general'
      ? (() => {
          const g = (groupsFile as unknown as { departments: Record<string, { specialties: string[]; industry: string[]; library_only: string[]; compatibility: string[] }> }).departments.general;
          return { slug: 'general', specialties: g.specialties, industry: g.industry, libraryOnly: g.library_only, compatibility: g.compatibility };
        })()
      : REAL_DEPARTMENTS.find((d) => d.slug === row.departmentGroup);
    assert.ok(group, `${row.id}: group ${row.departmentGroup} exists`);
    const known = [...group!.specialties, ...group!.industry, ...group!.libraryOnly, ...group!.compatibility];
    assert.ok(
      known.includes(row.id),
      `${row.id} must be listed under ${group!.slug} (specialties/industry/library_only/compatibility)`,
    );
  }
});

test('WF-08: departmentGroupOf resolves specialties, dept- prefix, aliases, departments; unknown -> null', () => {
  assert.equal(departmentGroupOf('marketing'), 'marketing-growth');
  assert.equal(departmentGroupOf('dept-marketing'), 'marketing-growth');
  assert.equal(departmentGroupOf('podcast'), 'creative-media');
  assert.equal(departmentGroupOf('billing'), 'finance-legal'); // alias of billing-finance
  assert.equal(departmentGroupOf('legal-compliance'), 'finance-legal'); // alias of legal
  assert.equal(departmentGroupOf('accounting'), 'finance-legal'); // compatibility
  assert.equal(departmentGroupOf('creative'), 'creative-media'); // compatibility
  assert.equal(departmentGroupOf('sales-partnerships'), 'sales-partnerships'); // a department is its own group
  assert.equal(departmentGroupOf('Marketing'), 'marketing-growth'); // case-insensitive
  assert.equal(departmentGroupOf('my-own-team'), null);
  assert.equal(departmentGroupOf(''), null);
  assert.equal(departmentGroupOf(null), null);

  // The generated map and the resolver agree for every specialty.
  for (const [identifier, group] of Object.entries(SPECIALTY_TO_DEPARTMENT)) {
    assert.equal(departmentGroupOf(identifier), group, `${identifier} -> ${group}`);
  }
});

test('WF-08: specialtiesOfDepartment returns the kept floor for a department', () => {
  assert.deepEqual([...specialtiesOfDepartment('sales-partnerships')], ['sales']);
  assert.ok(specialtiesOfDepartment('creative-media').includes('podcast'));
  assert.deepEqual([...specialtiesOfDepartment('nope')], []);
});

// ── Migration 182 ────────────────────────────────────────────────────────────

const MIGRATION = migrations.find((m) => m.id === '182');

function fixtureDb(): Database.Database {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf08-deptgroup-'));
  const db = new Database(path.join(dir, 'fixture.db'));
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      company_id TEXT DEFAULT 'default'
    );
  `);
  const ins = db.prepare('INSERT INTO workspaces (id, name, slug, company_id) VALUES (?, ?, ?, ?)');
  const rows: [string, string, string, string][] = [
    ['master-orchestrator', 'CEO / COM', 'ceo', 'acme'],
    ['marketing', 'Marketing', 'marketing', 'acme'],
    ['sales', 'Sales', 'sales', 'acme'],
    ['ws-dept-sales', 'Dept Sales', 'dept-sales', 'acme'],
    ['presentations', 'Presentations', 'presentations', 'acme'],
    ['billing', 'Billing', 'billing', 'acme'],
    ['my-own-team', 'My Own Team', 'my-own-team', 'acme'],
    ['podcast', 'Podcast', 'podcast', 'default'],
  ];
  for (const r of rows) ins.run(...r);
  return db;
}

test('WF-08: migration 182 exists and is not replaced or renumbered', () => {
  assert.ok(MIGRATION, 'migration 182 must exist');
  assert.equal(MIGRATION!.id, '182');
  assert.ok(
    migrations.findIndex((m) => m.id === '183') > migrations.findIndex((m) => m.id === '182'),
    '183 was appended after 182, never inserted before it',
  );
});

test('WF-08: migration 182 adds department_group and backfills every identifiable row', () => {
  const db = fixtureDb();
  try {
    assert.equal(MIGRATION!.id, '182');
    MIGRATION!.up(db);

    const cols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes('department_group'), 'department_group column exists');

    const got = Object.fromEntries(
      (db.prepare('SELECT id, department_group FROM workspaces').all() as { id: string; department_group: string | null }[])
        .map((r) => [r.id, r.department_group]),
    );
    assert.equal(got['master-orchestrator'], 'leadership-planning');
    assert.equal(got['marketing'], 'marketing-growth');
    assert.equal(got['sales'], 'sales-partnerships');
    assert.equal(got['ws-dept-sales'], 'sales-partnerships', 'dept- prefixed slug resolves');
    assert.equal(got['presentations'], 'creative-media');
    assert.equal(got['billing'], 'finance-legal', 'alias resolves');
    assert.equal(got['podcast'], 'creative-media');
    assert.equal(got['my-own-team'], null, 'a custom team is never force-filed');
  } finally {
    db.close();
  }
});

test('WF-08: migration 182 is idempotent and never overwrites a stamped group', () => {
  const db = fixtureDb();
  try {
    MIGRATION!.up(db);
    db.prepare("UPDATE workspaces SET department_group = 'customer-success' WHERE id = 'marketing'").run();
    MIGRATION!.up(db); // second boot
    const marketing = db.prepare("SELECT department_group FROM workspaces WHERE id = 'marketing'").get() as {
      department_group: string;
    };
    assert.equal(marketing.department_group, 'customer-success', 'an explicit value is preserved');

    const count = db.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE department_group = 'marketing-growth'").get() as { n: number };
    assert.equal(count.n, 0, 'no duplicate backfill of the changed row');
  } finally {
    db.close();
  }
});
