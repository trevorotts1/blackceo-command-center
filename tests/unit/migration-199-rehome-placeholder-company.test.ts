/**
 * Migration 199 + db:seed structural row: archive placeholder company rows (never
 * delete), one-time re-home of placeholder workspaces, ambiguity safety,
 * idempotency.
 *
 * Proves against a REAL migrated DB shape (companies + workspaces rows, never
 * an empty DB):
 *   1. One-time re-home: with ONE real company, workspaces holding a placeholder
 *      company_id ('default', 'my-company', ...) move to the real company id and
 *      the placeholder companies rows are ARCHIVED (kept — count unchanged).
 *   2. Idempotency: re-running migration 199 changes zero bytes/rows.
 *   3. Ambiguity safety: two real companies -> nothing is guessed or moved.
 *   4. Unbranded box (no real company row) -> nothing is moved or archived.
 *   5. Legacy companies table without archived_at gets the soft-archive columns.
 *   6. db:seed attributes the structural 'default' workspace to the real
 *      company when one exists, and re-homes a stale placeholder-owned row.
 */
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { schema } from '../../src/lib/db/schema';
import { runMigrations, migrationIds } from '../../src/lib/db/migrations';
import { isPlaceholderCompany, resolveSeedingCompanyId } from '../../src/lib/db/branding-seed';

function tmpDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bc-u2-199-${tag}-`));
}

function withIsolatedHome<T>(fn: () => T): T {
  const isolatedHome = tmpDir('home');
  const saved = {
    HOME: process.env.HOME,
    MASTER_FILES_DIR: process.env.MASTER_FILES_DIR,
    ZERO_HUMAN_COMPANY_DIR: process.env.ZERO_HUMAN_COMPANY_DIR,
    BLACKCEO_COMMAND_CENTER_ROOT: process.env.BLACKCEO_COMMAND_CENTER_ROOT,
  };
  process.env.HOME = isolatedHome;
  delete process.env.MASTER_FILES_DIR;
  delete process.env.ZERO_HUMAN_COMPANY_DIR;
  delete process.env.BLACKCEO_COMMAND_CENTER_ROOT;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
}

/** A DB at the schema shape with every migration EXCEPT 199 marked applied. */
function dbBefore199(tag: string): { dbPath: string; db: Database.Database; dir: string } {
  const dir = tmpDir(tag);
  const dbPath = path.join(dir, 'mission-control.test.db');
  const db = new Database(dbPath);
  db.exec(schema);
  db.exec(
    "CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT DEFAULT (datetime('now')))",
  );
  const mark = db.prepare('INSERT OR IGNORE INTO _migrations (id, name) VALUES (?, ?)');
  for (const id of migrationIds()) {
    if (id !== '199') mark.run(id, 'pre-applied-for-test');
  }
  return { dbPath, db, dir };
}

function runMigration199(db: Database.Database): void {
  db.prepare("DELETE FROM _migrations WHERE id = '199'").run();
  withIsolatedHome(() => runMigrations(db));
}

function companiesRows(db: Database.Database) {
  return db
    .prepare('SELECT id, slug, name, archived_at, archived_reason FROM companies ORDER BY id')
    .all() as { id: string; slug: string; name: string; archived_at: string | null; archived_reason: string | null }[];
}

function workspaceCompany(db: Database.Database, id: string): string | undefined {
  return (db.prepare('SELECT company_id FROM workspaces WHERE id = ?').get(id) as { company_id: string } | undefined)
    ?.company_id;
}

test('migration 199 re-homes placeholder workspaces and archives placeholder companies (never deletes)', () => {
  const { db, dir } = dbBefore199('rehome');
  try {
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')").run();
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('my-company', 'My Company', 'my-company')").run();
    db.prepare(
      "INSERT INTO companies (id, name, slug) VALUES ('harbor-consulting', 'Harbor Consulting', 'harbor-consulting')",
    ).run();
    const ws = db.prepare('INSERT INTO workspaces (id, name, slug, company_id) VALUES (?, ?, ?, ?)');
    ws.run('default', 'Unsorted', 'default', 'default');
    ws.run('podcast', 'Podcast', 'podcast', 'default');
    ws.run('legacy', 'Legacy', 'legacy', 'my-company');
    ws.run('marketing', 'Marketing', 'marketing', 'harbor-consulting');

    runMigration199(db);

    const companies = companiesRows(db);
    assert.equal(companies.length, 3, 'placeholder company rows are KEPT — never deleted');
    const byId = Object.fromEntries(companies.map((c) => [c.id, c]));
    assert.ok(byId['default'].archived_at, 'default placeholder row is archived');
    assert.ok(byId['my-company'].archived_at, 'my-company placeholder row is archived');
    assert.match(byId['default'].archived_reason || '', /harbor-consulting/);
    assert.ok(!byId['harbor-consulting'].archived_at, 'the real company row stays live');

    for (const id of ['default', 'podcast', 'legacy', 'marketing']) {
      assert.equal(workspaceCompany(db, id), 'harbor-consulting', `${id} re-homed to the real company`);
    }
    const liveIds = (
      db.prepare('SELECT DISTINCT company_id FROM workspaces WHERE archived_at IS NULL').all() as {
        company_id: string;
      }[]
    ).map((r) => r.company_id);
    assert.deepEqual(liveIds, ['harbor-consulting'], 'persona contexts see exactly one company id');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 199 is idempotent: a second run changes nothing', () => {
  const { db, dir } = dbBefore199('idempotent');
  try {
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')").run();
    db.prepare(
      "INSERT INTO companies (id, name, slug) VALUES ('harbor-consulting', 'Harbor Consulting', 'harbor-consulting')",
    ).run();
    db.prepare("INSERT INTO workspaces (id, name, slug, company_id) VALUES ('podcast', 'Podcast', 'podcast', 'default')").run();

    runMigration199(db);
    const before = {
      companies: companiesRows(db),
      workspaces: db.prepare('SELECT id, company_id, archived_at FROM workspaces ORDER BY id').all(),
    };
    runMigration199(db);
    assert.deepEqual(companiesRows(db), before.companies);
    assert.deepEqual(
      db.prepare('SELECT id, company_id, archived_at FROM workspaces ORDER BY id').all(),
      before.workspaces,
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 199 refuses to guess on a multi-company board: nothing moves or archives', () => {
  const { db, dir } = dbBefore199('ambiguous');
  try {
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')").run();
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('acme', 'Acme', 'acme')").run();
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('beta', 'Beta', 'beta')").run();
    const ws = db.prepare('INSERT INTO workspaces (id, name, slug, company_id) VALUES (?, ?, ?, ?)');
    ws.run('default', 'Unsorted', 'default', 'default');
    ws.run('marketing', 'Marketing', 'marketing', 'acme');

    runMigration199(db);

    assert.equal(workspaceCompany(db, 'default'), 'default', 'ambiguous board: placeholder row left untouched');
    assert.equal(workspaceCompany(db, 'marketing'), 'acme');
    const byId = Object.fromEntries(companiesRows(db).map((c) => [c.id, c]));
    assert.ok(!byId['default'].archived_at, 'ambiguous board: placeholder company row NOT archived');
    assert.ok(!byId['acme'].archived_at);
    assert.ok(!byId['beta'].archived_at);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 199 leaves an unbranded box (no real company) untouched', () => {
  const { db, dir } = dbBefore199('unbranded');
  try {
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')").run();
    db.prepare("INSERT INTO workspaces (id, name, slug, company_id) VALUES ('default', 'Unsorted', 'default', 'default')").run();

    runMigration199(db);

    assert.equal(workspaceCompany(db, 'default'), 'default');
    assert.ok(!companiesRows(db)[0].archived_at);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 199 adds the archive columns to a legacy companies table', () => {
  const { db, dir } = dbBefore199('legacy');
  try {
    // Legacy companies table (pre-199: no archived_at / archived_reason columns).
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('DROP TABLE companies');
    db.exec(`CREATE TABLE companies (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
      industry TEXT, logo_url TEXT, config TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    )`);
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare("INSERT INTO companies (id, name, slug) VALUES ('my-company', 'My Company', 'my-company')").run();
    db.prepare(
      "INSERT INTO companies (id, name, slug) VALUES ('harbor-consulting', 'Harbor Consulting', 'harbor-consulting')",
    ).run();
    db.prepare("INSERT INTO workspaces (id, name, slug, company_id) VALUES ('marketing', 'Marketing', 'marketing', 'my-company')").run();

    runMigration199(db);

    const cols = (db.prepare('PRAGMA table_info(companies)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes('archived_at') && cols.includes('archived_reason'));
    assert.equal(companiesRows(db).length, 2, 'legacy placeholder row kept, not deleted');
    const archived = db
      .prepare("SELECT archived_at FROM companies WHERE id = 'my-company'")
      .get() as { archived_at: string | null };
    assert.ok(archived.archived_at);
    assert.equal(workspaceCompany(db, 'marketing'), 'harbor-consulting');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('db:seed attributes the structural default workspace to the real company and re-homes a stale placeholder row', () => {
  const dir = tmpDir('seed');
  const dbPath = path.join(dir, 'mission-control.test.db');
  const isoHome = path.join(dir, 'home');
  const isoCompany = path.join(dir, 'company');
  const isoOc = path.join(dir, 'openclaw');
  fs.mkdirSync(isoHome, { recursive: true });
  fs.mkdirSync(isoCompany, { recursive: true });
  fs.mkdirSync(isoOc, { recursive: true });
  try {
    // A migrated box whose one real company row already exists (db:push ran first).
    const seedDb = new Database(dbPath);
    seedDb.exec(schema);
    seedDb
      .prepare("INSERT INTO companies (id, name, slug) VALUES ('harbor-consulting', 'Harbor Consulting', 'harbor-consulting')")
      .run();
    seedDb.close();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_PATH: dbPath,
      DEMO_SEED: '',
      HOME: isoHome,
      ZERO_HUMAN_COMPANY_DIR: isoCompany,
      OPENCLAW_ROOT: isoOc,
      DISABLE_CRON: '1',
      DISABLE_BRIDGE_BOOTSTRAP: '1',
      MC_COMPANY_ID: '',
      COMPANY_NAME: '',
      COMPANY_SLUG: '',
    };
    delete env.MASTER_FILES_DIR;
    delete env.BLACKCEO_COMMAND_CENTER_ROOT;
    const run = () => {
      const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/lib/db/seed.ts'], {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
        timeout: 120000,
      });
      assert.equal(r.status, 0, r.stderr + r.stdout);
    };

    run();
    let db = new Database(dbPath, { readonly: true });
    assert.equal(
      workspaceCompany(db, 'default'),
      'harbor-consulting',
      'the structural default workspace is attributed to the real company, not the placeholder',
    );
    const defaultCompany = db
      .prepare("SELECT archived_at FROM companies WHERE id = 'default'")
      .get() as { archived_at: string | null } | undefined;
    assert.ok(defaultCompany && defaultCompany.archived_at, 'the placeholder company row is archived, kept');
    db.close();

    // A stale placeholder-owned structural row is re-homed on the next seed run.
    db = new Database(dbPath);
    db.prepare("UPDATE workspaces SET company_id = 'default' WHERE id = 'default'").run();
    db.close();

    run();
    db = new Database(dbPath, { readonly: true });
    assert.equal(workspaceCompany(db, 'default'), 'harbor-consulting');
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM companies WHERE id = 'harbor-consulting'").get() as { n: number }).n,
      1,
    );
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an archived my-company placeholder row never resolves as the real company', () => {
  assert.equal(isPlaceholderCompany({ id: 'my-company', name: 'My Company', slug: 'my-company' }), true);
  assert.equal(isPlaceholderCompany({ id: 'x', name: 'Legacy', slug: 'my-company' }), true);
  assert.equal(isPlaceholderCompany({ id: 'company', name: 'Company', slug: 'company' }), true);
  assert.equal(isPlaceholderCompany({ id: 'harbor-consulting', name: 'Harbor Consulting', slug: 'harbor-consulting' }), false);

  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT, slug TEXT, archived_at TEXT, archived_reason TEXT)`);
    db.prepare("INSERT INTO companies (id, name, slug, archived_at, archived_reason) VALUES ('my-company', 'My Company', 'my-company', '2027-01-01T00:00:00Z', 'archived')").run();
    db.prepare("INSERT INTO companies (id, name, slug, archived_at, archived_reason) VALUES ('harbor-consulting', 'Harbor Consulting', 'harbor-consulting', NULL, NULL)").run();
    assert.equal(resolveSeedingCompanyId(db, null), 'harbor-consulting');
  } finally {
    db.close();
  }
});
