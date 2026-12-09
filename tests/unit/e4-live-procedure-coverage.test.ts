/**
 * E4 (DEC8 order 6, "Every live procedure has search data").
 *
 * Proves `scripts/backfill-sop-embeddings.ts --check-stale` reports LIVE
 * PROCEDURE COVERAGE, not only rows on the retired Google model. On `main` the
 * check counted retired-model rows alone and exited 0 while a live procedure
 * had no vector at all (the operator Mac: "Engineering Service Change") — a
 * false green. These tests fail on `main` (no coverage numbers are printed)
 * and pass on the branch.
 *
 * Spawns the REAL script against a throwaway sqlite DB. `--check-stale` embeds
 * nothing and exits before provider resolution, so no key and no network are
 * needed — the tests unset every key to prove that.
 *
 * Run: node --import tsx --test tests/unit/e4-live-procedure-coverage.test.ts
 */

// C8 — DB isolation MUST be the first import (see tests/unit/c8-db-isolation-guard.test.ts).
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'backfill-sop-embeddings.ts');

/** Fresh DB with the app's own full migration chain (same pattern as the shipped-asset guard test). */
function initSchemaViaRealMigrations(dbPath: string): void {
  const setupFile = path.join(path.dirname(dbPath), 'setup.mjs');
  writeFileSync(
    setupFile,
    `import('${path.join(REPO_ROOT, 'src', 'lib', 'db', 'index.ts')}').then(m => { m.getDb(); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });\n`
  );
  const result = spawnSync('npx', ['tsx', setupFile], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_PATH: dbPath },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  if (result.status !== 0) {
    throw new Error(`fixture DB migration setup failed: ${result.stderr}\n${result.stdout}`);
  }
}

function seedSop(db: Database.Database, id: string, name: string, deleted: boolean): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO sops (id, name, slug, version, department, task_keywords, steps, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, 1, 'test-dept', 'test', '[]', ?, ?, ?)`
  ).run(id, name, `slug-${id}`, now, now, deleted ? now : null);
}

function seedVector(db: Database.Database, id: string, model: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(id, Buffer.alloc(8 * 4), model, 8, now);
}

function runCheck(dbPath: string, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const keys = ['OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_AI_STUDIO_API_KEY', 'GEMINI_API_KEY', 'SOP_EMBEDDING_PROVIDER'];
  const cleaned: NodeJS.ProcessEnv = { ...process.env };
  for (const k of keys) delete cleaned[k];
  const r = spawnSync('npx', ['tsx', SCRIPT, '--check-stale'], {
    cwd: REPO_ROOT,
    env: { ...cleaned, DATABASE_PATH: dbPath, ...env },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function withFixture(fn: (dbPath: string, dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e4-coverage-'));
  try {
    const dbPath = path.join(dir, 'mission-control.db');
    initSchemaViaRealMigrations(dbPath);
    // Every boot of the app's getDb() re-runs the idempotent starter-SOP seed,
    // so the fixture keeps it and covers it here; each test then seeds only the
    // rows its counts are about.
    coverAllLive(dbPath, 'gemini-embedding-2');
    fn(dbPath, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Give every live SOP a vector (the check itself seeds nothing; this is the fixture). */
function coverAllLive(dbPath: string, model: string): void {
  const db = new Database(dbPath);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at)
     SELECT id, zeroblob(32), ?, 8, ? FROM sops WHERE deleted_at IS NULL`
  ).run(model, now);
  db.close();
}

test('e4a — one live procedure with no vector makes --check-stale exit 1 and names the count (false green on main)', () => {
  withFixture((dbPath) => {
    const db = new Database(dbPath);
    seedSop(db, 'e4-covered', 'Covered Procedure', false);
    seedSop(db, 'e4-bare', 'Engineering Service Change', false);
    seedVector(db, 'e4-covered', 'gemini-embedding-2');
    db.close();

    const r = runCheck(dbPath);
    assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /Live procedures with no vector: 1/);
    assert.match(r.stdout, /1 live procedure\(s\) have NO search data/);
  });
});

test('e4b — a deleted procedure without a vector is not a gap; every live one covered exits 0', () => {
  withFixture((dbPath) => {
    const db = new Database(dbPath);
    seedSop(db, 'e4-live', 'Live Procedure', false);
    seedSop(db, 'e4-gone', 'Deleted Procedure', true);
    seedVector(db, 'e4-live', 'gemini-embedding-2');
    db.close();

    const r = runCheck(dbPath);
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /Live procedures with no vector: 0/);
    assert.match(r.stdout, /Every live procedure has search data/);
  });
});

test('e4c — a live vector on a model other than the active one fails, naming that count', () => {
  withFixture((dbPath) => {
    const db = new Database(dbPath);
    seedSop(db, 'e4-a', 'Procedure A', false);
    seedSop(db, 'e4-b', 'Procedure B', false);
    seedVector(db, 'e4-a', 'gemini-embedding-2');
    seedVector(db, 'e4-b', 'text-embedding-3-small');
    db.close();

    const r = runCheck(dbPath, { SOP_EMBEDDING_PROVIDER: 'google', GOOGLE_API_KEY: 'AIza-test-key-long-enough-1234567890' });
    assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /Live procedures with no vector: 0/);
    assert.match(r.stdout, /Active model\s*: gemini-embedding-2/);
    assert.match(r.stdout, /Live vectors off active model: 1/);
  });
});

test('e4d — no provider configured still reports coverage (no key needed, nothing embedded)', () => {
  withFixture((dbPath) => {
    const db = new Database(dbPath);
    seedSop(db, 'e4-bare', 'Engineering Service Change', false);
    db.close();

    const r = runCheck(dbPath);
    assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /Active model\s*: \(none configured\)/);
    assert.match(r.stdout, /Live procedures with no vector: 1/);
    assert.doesNotMatch(r.stdout, /No embedding provider is configured/);
  });
});
