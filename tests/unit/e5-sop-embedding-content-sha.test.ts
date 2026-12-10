/**
 * ROW E5 (DEC8 order 6, spec addendum WS14-b) — search data matches the
 * procedure's CURRENT text.
 *
 * Fails on main: main has no `content_sha` column, no `computeSOPContentSha`,
 * and `--check-stale` never looks at procedure text — 426 operator-Mac rows
 * written Nov 13 were silently serving procedures edited Dec 7/8.
 *
 * Proves:
 *   e5-t1  migration 191 adds `sop_embeddings.content_sha` and is idempotent
 *   e5-t2  computeSOPContentSha is stable and ignores non-embedded fields
 *          (a pure `department` move is never stale; description/keywords/steps are)
 *   e5-t3  --check-stale: a procedure whose description changed after its vector
 *          (sha recorded) is counted stale and exits 1
 *   e5-t4  --check-stale: a row with NO content_sha whose procedure was NOT edited
 *          after its vector is NOT stale; edited after it IS stale
 *   e5-t5  one normal run (stub Ollama, no network) re-embeds exactly the stale
 *          row, records content_sha on it, and leaves the fresh row's
 *          embedded_at byte-identical — a second --check-stale then reports 0
 *   e5-t6  a procedure that only changed `department` is NOT re-embedded
 *
 * Run: node --import tsx --test tests/unit/e5-sop-embedding-content-sha.test.ts
 */
// C8 — DB isolation FIRST (see tests/unit/c8-db-isolation-guard.test.ts).
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'backfill-sop-embeddings.ts');
const MIGRATION_191 = '191';

function initSchema(dbPath: string): void {
  const setupFile = path.join(path.dirname(dbPath), 'setup.mjs');
  fs.writeFileSync(
    setupFile,
    `import('${path.join(REPO_ROOT, 'src', 'lib', 'db', 'index.ts')}').then(m => { m.getDb(); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });\n`
  );
  const r = spawnSync('npx', ['tsx', setupFile], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_PATH: dbPath },
    encoding: 'utf-8',
    timeout: 90_000,
  });
  if (r.status !== 0) throw new Error(`fixture DB migration setup failed: ${r.stderr}\n${r.stdout}`);
}

function runScript(
  dbPath: string,
  env: Record<string, string>,
  args: string[]
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn('npx', ['tsx', SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_PATH: dbPath, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

type SopSeed = {
  id: string;
  name?: string;
  description?: string | null;
  department?: string;
  task_keywords?: string;
  steps?: string;
};

function insertSop(db: Database.Database, seed: SopSeed, at: string): void {
  db.prepare(
    `INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`
  ).run(
    seed.id,
    seed.name ?? `SOP ${seed.id}`,
    `slug-${seed.id}`,
    seed.description ?? null,
    seed.department ?? 'test-dept',
    seed.task_keywords ?? 'test',
    seed.steps ?? JSON.stringify([{ name: 'step1' }]),
    at,
    at
  );
}

/** Insert a vector row; content_sha omitted (NULL) unless given. */
function insertVector(
  db: Database.Database,
  id: string,
  at: string,
  opts: { model?: string; contentSha?: string | null } = {}
): void {
  const cols = ['sop_id', 'embedding', 'embedding_model', 'embedding_dims', 'embedded_at'];
  const vals: unknown[] = [id, Buffer.alloc(768 * 4), opts.model ?? 'embeddinggemma-2:740m', 768, at];
  if (opts.contentSha !== undefined) {
    cols.push('content_sha');
    vals.push(opts.contentSha);
  }
  db.prepare(
    `INSERT OR REPLACE INTO sop_embeddings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
  ).run(...vals);
}

function makeFixtureDb(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e5-content-sha-'));
  const dbPath = path.join(dir, 'mission-control.db');
  initSchema(dbPath);
  // The real migration chain seeds the starter SOP library (18 rows) and the
  // app re-seeds any MISSING row on every boot. Soft-delete them instead: the
  // seeder skips existing ids, and every live-row query here filters
  // `deleted_at IS NULL`. The fixture then contains only the rows this test
  // inserts, which matters because every assertion counts EMBED CALLS.
  const db = new Database(dbPath);
  db.exec("UPDATE sops SET deleted_at = '2026-01-01T00:00:00.000Z'");
  db.exec('DELETE FROM sop_embeddings;');
  db.close();
  return { dir, dbPath };
}

const OLLAMA_ENV = (url: string) => ({
  SOP_EMBEDDING_PROVIDER: 'ollama',
  SOP_EMBEDDING_OLLAMA_URL: url,
  GOOGLE_API_KEY: '',
  GEMINI_API_KEY: '',
  GOOGLE_AI_STUDIO_API_KEY: '',
});

test('e5-t1 migration 191 adds sop_embeddings.content_sha and is idempotent', () => {
  const { dir, dbPath } = makeFixtureDb();
  try {
    const db = new Database(dbPath, { readonly: true });
    const cols = (db.prepare('PRAGMA table_info(sop_embeddings)').all() as { name: string }[]).map((c) => c.name);
    db.close();
    assert.ok(cols.includes('content_sha'), `content_sha missing; columns: ${cols.join(', ')}`);

    // Re-running the whole chain must leave the schema unchanged (idempotent ALTER path).
    initSchema(dbPath);
    const again = new Database(dbPath, { readonly: true });
    const cols2 = (again.prepare('PRAGMA table_info(sop_embeddings)').all() as { name: string }[]).map((c) => c.name);
    const applied = again
      .prepare('SELECT COUNT(*) AS n FROM _migrations WHERE id = ?')
      .get(MIGRATION_191) as { n: number };
    again.close();
    assert.deepEqual(cols2, cols);
    assert.equal(applied.n, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e5-t2 computeSOPContentSha: stable; department move is not a text change; description/keywords/steps are', async () => {
  const { computeSOPContentSha } = await import('../../src/lib/sop-embeddings');
  const base = { name: 'Invoice chase', description: 'Chase unpaid invoices', task_keywords: 'billing,followup',
    steps: JSON.stringify([{ name: 'Find unpaid' }, { name: 'Send reminder' }]) };

  assert.equal(computeSOPContentSha(base), computeSOPContentSha({ ...base }));
  assert.match(computeSOPContentSha(base), /^[0-9a-f]{64}$/);

  // The hash input does not include department, so a department move is invisible to it.
  const moved = { ...base, department: 'finance' } as typeof base;
  assert.equal(computeSOPContentSha(moved), computeSOPContentSha(base));

  assert.notEqual(computeSOPContentSha({ ...base, description: 'Chase overdue invoices' }), computeSOPContentSha(base));
  assert.notEqual(computeSOPContentSha({ ...base, task_keywords: 'billing' }), computeSOPContentSha(base));
  assert.notEqual(
    computeSOPContentSha({ ...base, steps: JSON.stringify([{ name: 'Find unpaid' }, { name: 'Email customer' }]) }),
    computeSOPContentSha(base)
  );
});

test('e5-t3 --check-stale: description edited after a sha-recorded vector is stale, exit 1', async () => {
  const { dir, dbPath } = makeFixtureDb();
  const db = new Database(dbPath);
  const vectorAt = '2026-11-13T10:00:00.000Z';
  const editedAt = '2026-12-08T09:00:00.000Z';
  try {
    // Vector made Nov 13 from the ORIGINAL description.
    insertSop(db, { id: 'stale-1', description: 'original text' }, vectorAt);
    const { computeSOPContentSha } = await import('../../src/lib/sop-embeddings');
    const originalSha = computeSOPContentSha({
      name: 'SOP stale-1', description: 'original text', task_keywords: 'test', steps: JSON.stringify([{ name: 'step1' }]),
    });
    insertVector(db, 'stale-1', vectorAt, { contentSha: originalSha });
    // Procedure edited Dec 8 — its sha no longer matches.
    db.prepare('UPDATE sops SET description = ?, updated_at = ? WHERE id = ?').run('edited text', editedAt, 'stale-1');

    // A fresh row: sha recorded and still matching.
    insertSop(db, { id: 'fresh-1' }, vectorAt);
    insertVector(db, 'fresh-1', vectorAt, { contentSha: computeSOPContentSha({
      name: 'SOP fresh-1', description: null, task_keywords: 'test', steps: JSON.stringify([{ name: 'step1' }]),
    }) });
    db.close();

    const server = http.createServer((req, res) => { req.resume(); res.statusCode = 500; res.end(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await runScript(dbPath, OLLAMA_ENV(url), ['--check-stale']);
      assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stdout, /procedure text changed after its vector\): 1/);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e5-t4 --check-stale: no sha + not edited after vector = NOT stale; no sha + edited after = stale', async () => {
  const { dir, dbPath } = makeFixtureDb();
  const db = new Database(dbPath);
  try {
    // Predates migration 191 but its procedure has not been touched since the vector: provably fresh.
    insertSop(db, { id: 'old-fresh' }, '2026-11-13T10:00:00Z');
    insertVector(db, 'old-fresh', '2026-11-13T10:00:00Z');
    // Predates migration 191 AND the procedure was edited afterwards: may be behind its text.
    insertSop(db, { id: 'old-stale' }, '2026-12-08T09:00:00Z');
    insertVector(db, 'old-stale', '2026-11-13T10:00:00Z');
    db.close();

    const server = http.createServer((req, res) => { req.resume(); res.statusCode = 500; res.end(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await runScript(dbPath, OLLAMA_ENV(url), ['--check-stale']);
      assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stdout, /no recorded text hash, procedure edited after its vector\): 1/);
      assert.match(r.stdout, /procedure text changed after its vector\): 0/);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e5-t5 one run re-embeds exactly the stale row, leaves the fresh row untouched, then --check-stale is 0', async () => {
  const { dir, dbPath } = makeFixtureDb();
  const db = new Database(dbPath);
  const vectorAt = '2026-11-13T10:00:00.000Z';
  const editedAt = '2026-12-08T09:00:00.000Z';
  try {
    const { computeSOPContentSha } = await import('../../src/lib/sop-embeddings');

    // Stale: vector on the original text, procedure edited after it.
    insertSop(db, { id: 'run-stale', description: 'before' }, vectorAt);
    const beforeSha = computeSOPContentSha({
      name: 'SOP run-stale', description: 'before', task_keywords: 'test', steps: JSON.stringify([{ name: 'step1' }]),
    });
    insertVector(db, 'run-stale', vectorAt, { contentSha: beforeSha });
    db.prepare('UPDATE sops SET description = ?, updated_at = ? WHERE id = ?').run('after', editedAt, 'run-stale');

    // Fresh: sha recorded and matching.
    insertSop(db, { id: 'run-fresh' }, vectorAt);
    insertVector(db, 'run-fresh', vectorAt, { contentSha: computeSOPContentSha({
      name: 'SOP run-fresh', description: null, task_keywords: 'test', steps: JSON.stringify([{ name: 'step1' }]),
    }) });
    const freshEmbeddedAtBefore = (db.prepare("SELECT embedded_at FROM sop_embeddings WHERE sop_id='run-fresh'")
      .get() as { embedded_at: string }).embedded_at;
    db.close();

    let embedCalls = 0;
    const server = http.createServer((req, res) => {
      embedCalls++;
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ embeddings: [new Array(768).fill(0).map((_, i) => (i === 3 ? 1 : 0))] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await runScript(dbPath, OLLAMA_ENV(url), ['--batch-delay-ms=0']);
      assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stdout, /SOPs to embed: 1\b/);

      const check = new Database(dbPath, { readonly: true });
      const staleRow = check.prepare("SELECT content_sha FROM sop_embeddings WHERE sop_id='run-stale'")
        .get() as { content_sha: string } | undefined;
      const freshRow = check.prepare("SELECT embedded_at, content_sha FROM sop_embeddings WHERE sop_id='run-fresh'")
        .get() as { embedded_at: string; content_sha: string };
      check.close();
      assert.ok(staleRow, 'stale row must still exist');
      assert.match(String(staleRow.content_sha), /^[0-9a-f]{64}$/, 'stale row must get today\'s content_sha');
      assert.equal(freshRow.embedded_at, freshEmbeddedAtBefore, 'fresh row must not be re-embedded');
      assert.equal(embedCalls, 1, 'exactly the one stale row is embedded');

      const after = await runScript(dbPath, OLLAMA_ENV(url), ['--check-stale']);
      assert.equal(after.status, 0, `stdout:\n${after.stdout}\nstderr:\n${after.stderr}`);
      assert.match(after.stdout, /procedure text changed after its vector\): 0/);
      assert.match(after.stdout, /no recorded text hash, procedure edited after its vector\): 0/);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('e5-t6 a procedure whose only change is department is NOT re-embedded', async () => {
  const { dir, dbPath } = makeFixtureDb();
  const db = new Database(dbPath);
  const vectorAt = '2026-11-13T10:00:00.000Z';
  const movedAt = '2026-12-09T08:00:00.000Z';
  try {
    const { computeSOPContentSha } = await import('../../src/lib/sop-embeddings');
    insertSop(db, { id: 'moved-1', department: 'marketing' }, vectorAt);
    insertVector(db, 'moved-1', vectorAt, { contentSha: computeSOPContentSha({
      name: 'SOP moved-1', description: null, task_keywords: 'test', steps: JSON.stringify([{ name: 'step1' }]),
    }) });
    // Migration 188's move: department changes, embed text does not.
    db.prepare('UPDATE sops SET department = ?, updated_at = ? WHERE id = ?').run('marketing-growth', movedAt, 'moved-1');
    db.close();

    let embedCalls = 0;
    const server = http.createServer((req, res) => { embedCalls++; req.resume(); res.statusCode = 500; res.end(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await runScript(dbPath, OLLAMA_ENV(url), ['--batch-delay-ms=0']);
      assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.match(r.stdout, /SOPs to embed: 0\b/);
      assert.equal(embedCalls, 0, 'a pure department move must never call the embed endpoint');

      const check = await runScript(dbPath, OLLAMA_ENV(url), ['--check-stale']);
      assert.equal(check.status, 0, `stdout:\n${check.stdout}\nstderr:\n${check.stderr}`);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
