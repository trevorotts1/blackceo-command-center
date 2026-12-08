/**
 * DEC6 CORE-03 — the Command Center knows General.
 *
 * General is the eleventh department (plan section 11): id `general`, label
 * "General", one specialty General Task, head `dept-general-task`. This suite
 * proves the four things the unit card names:
 *
 *   1. The vendored copy matches Onboarding's file byte for byte (digest pinned
 *      to CORE-02's checked commit, which is what Onboarding ships).
 *   2. General shows on the interview board, last, and is not removable.
 *   3. A General Task workspace row reads `general` after migration 186, and a
 *      second run changes nothing.
 *   4. The `default` bucket (seed.ts names it "General") a client CAN see is
 *      renamed "Unsorted"; its id does not change. A client-set name is never
 *      overwritten, and no other row is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  buildDepartmentBoard,
  isRemovableDepartment,
} from '../../src/components/interview/DepartmentBoard';
import {
  DEPARTMENTS,
  INTERVIEW_DEPARTMENTS,
  departmentOf,
  specialtiesOf,
} from '../../src/lib/routing/department-groups';
import { migrations } from '../../src/lib/db/migrations';

const ROOT = path.resolve(__dirname, '../..');
const GROUPS_JSON = path.join(ROOT, 'src/lib/routing/department-groups.json');

/** sha256 of Onboarding's 23-ai-workforce-blueprint/department-groups.json at CORE-02's checked commit. */
const ONBOARDING_GROUPS_SHA256 =
  'c23fa327135a2e8b0422b1d8f8115d8ae69351eb85481f771de4ccec8a31f83d';

// ── 1. the byte copy ─────────────────────────────────────────────────────────

test('CORE-03: the vendored group map is a byte copy of Onboarding’s', () => {
  const digest = crypto.createHash('sha256').update(fs.readFileSync(GROUPS_JSON)).digest('hex');
  assert.equal(digest, ONBOARDING_GROUPS_SHA256, 'department-groups.json must stay a byte copy');

  const file = JSON.parse(fs.readFileSync(GROUPS_JSON, 'utf8')) as {
    departments: Record<string, { label: string; specialties: string[] }>;
  };
  assert.deepEqual(Object.keys(file.departments).sort(), [
    'creative-media',
    'customer-success',
    'finance-legal',
    'general',
    'leadership-planning',
    'marketing-growth',
    'operations-delivery',
    'personal-assistance',
    'quality-reliability',
    'sales-partnerships',
    'technology-automation',
  ]);
  assert.equal(file.departments.general.label, 'General');
  assert.deepEqual(file.departments.general.specialties, ['general-task']);
  // General Task moved home; it is still on disk, just no longer Operations'.
  assert.equal(file.departments['operations-delivery'].specialties.includes('general-task'), false);
});

test('CORE-03: every General Task spelling resolves to the general department', () => {
  assert.equal(departmentOf('general'), 'general');
  assert.equal(departmentOf('general-task'), 'general');
  assert.equal(departmentOf('dept-general-task'), 'general', 'the head id resolves to its department');
  assert.equal(departmentOf('catch-all'), 'general', 'the legacy catch-all spellings follow it home');
  assert.deepEqual(specialtiesOf('general'), ['general-task']);
});

// ── 2. the interview board ───────────────────────────────────────────────────

test('CORE-03: General shows on the interview board, last, with its one specialty', () => {
  const cards = buildDepartmentBoard({}, {}, { includeGeneral: true });
  assert.equal(cards.length, DEPARTMENTS.length + 1);
  const general = cards[cards.length - 1];
  assert.equal(general.id, 'general');
  assert.equal(general.label, 'General');
  assert.deepEqual(general.specialties.map((s) => s.id), ['general-task']);
  assert.equal(general.total, 1);
  assert.equal(general.state, 'all', 'absence is a keep — General is always in the workforce');
  // The ten are unchanged and in their own order.
  assert.deepEqual(cards.slice(0, -1).map((c) => c.id), DEPARTMENTS.map((d) => d.id));
  assert.deepEqual(INTERVIEW_DEPARTMENTS.map((d) => d.id), cards.map((c) => c.id));
});

test('CORE-03: General has no remove control; every other department keeps one', () => {
  assert.equal(isRemovableDepartment('general'), false);
  for (const { id } of DEPARTMENTS) assert.equal(isRemovableDepartment(id), true, id);
  // The board wires the specialty remove control only through this predicate.
  const source = fs.readFileSync(path.join(ROOT, 'src/components/interview/DepartmentBoard.tsx'), 'utf8');
  assert.match(
    source,
    /onToggleSpecialty=\{\s*isRemovableDepartment\(department\.id\)/,
    'the only remove path on a core card is gated by isRemovableDepartment',
  );
  assert.equal((source.match(/onRemove=/g) ?? []).length, 1, 'onRemove exists on custom cards only');
});

// ── 3 + 4. the migration ─────────────────────────────────────────────────────

const M186 = migrations.find((m) => m.id === '186');

/** A fixture database carrying only what migration 186 touches. */
function generalFixture(): Database.Database {
  const db = new Database(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dec6-core03-')), 'f.db'));
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      department_group TEXT
    );
  `);
  const ins = db.prepare('INSERT INTO workspaces (id, name, slug, department_group) VALUES (?, ?, ?, ?)');
  ins.run('default', 'General', 'default', null); // the housekeeping bucket seed.ts names "General"
  ins.run('general-task', 'General Task', 'general-task', 'operations-delivery'); // stamped before General existed
  ins.run('ws-marketing', 'Marketing', 'marketing', 'marketing-growth');
  ins.run('ws-client-named', 'My Own Team', 'my-own-team', null); // a client-created team
  ins.run('ws-renamed-default', 'Client Label', 'client-label', 'quality-reliability'); // a client-set name
  return db;
}

const readRows = (db: Database.Database) =>
  db.prepare('SELECT id, name, department_group FROM workspaces ORDER BY id').all() as {
    id: string;
    name: string;
    department_group: string | null;
  }[];

test('CORE-03: migration 186 restamps General Task to `general` and renames the visible default bucket', () => {
  assert.ok(M186, 'migration 186 is registered');
  const db = generalFixture();
  try {
    M186!.up(db);
    const rows = readRows(db);
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.equal(byId.get('general-task')!.department_group, 'general', 'a General Task row reads `general`');
    assert.equal(byId.get('default')!.name, 'Unsorted', 'the client-visible bucket is no longer "General"');
    assert.equal(byId.get('default')!.id, 'default', 'its id does not change');
    assert.equal(byId.get('default')!.department_group, null, 'the structural bucket stays ungrouped');
    // Nothing shrinks: every other row is exactly as it was.
    assert.equal(byId.get('ws-marketing')!.department_group, 'marketing-growth');
    assert.equal(byId.get('ws-client-named')!.name, 'My Own Team');
    assert.equal(byId.get('ws-client-named')!.department_group, null);
    assert.equal(byId.get('ws-renamed-default')!.name, 'Client Label', 'a name the client set is never overwritten');
    assert.equal(rows.length, 5, 'no row added or removed');
  } finally {
    db.close();
  }
});

test('CORE-03: a second run of migration 186 changes nothing', () => {
  const db = generalFixture();
  try {
    M186!.up(db);
    const afterFirst = readRows(db);
    M186!.up(db);
    assert.deepEqual(readRows(db), afterFirst);
  } finally {
    db.close();
  }
});
