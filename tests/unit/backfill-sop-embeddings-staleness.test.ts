/**
 * Unit tests — DEC8 WS14-b (order row E5): search data matches the procedure's
 * current text, and --check-stale tells the truth.
 *
 * On `main` this file fails: --check-stale counted ONLY a retired Google model,
 * so a live procedure with no vector at all exited 0 (a false green), and the
 * backfill skipped a row whose procedure had been edited after its vector was
 * made. Here the real script runs as a child process against a throwaway DB
 * built by the app's own migration chain (migration 191 adds content_sha), with
 * a stub local Ollama answering on a random port — no key, no network, no cost.
 *
 * Run: node --import tsx --test tests/unit/backfill-sop-embeddings-staleness.test.ts
 */

// C8 — DB isolation MUST be the first import (see tests/unit/c8-db-isolation-guard.test.ts).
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
const MODEL = 'embeddinggemma-2:740m';
const DIMS = 768;

function initSchemaViaRealMigrations(dbPath: string): void {
  const setupFile = path.join(path.dirname(dbPath), 'setup.mjs');
  fs.writeFileSync(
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

/** sha256 of the exact text buildSOPEmbedText makes for these fields. */
function embedTextSha(name: string, description: string | null, keywords: string | null): string {
  // Mirrors src/lib/sop-embeddings.ts buildSOPEmbedText with no steps.
  const parts = [name];
  if (description) parts.push(description);
  if (keywords) parts.push(keywords);
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(parts.join(' | '), 'utf8').digest('hex');
}

interface Row {
  id: string;
  description: string | null;
  hasVector: boolean;
  sha: 'match' | 'mismatch' | null;
  updatedAfterVector?: boolean;
}

function seed(dbPath: string, rows: Row[]): void {
  const db = new Database(dbPath);
  // A fresh DB is seeded with the shipped SOP library by the boot auto-seed.
  // Soft-delete those (a DELETE would let the auto-seed re-insert them on the
  // next boot — it skips by slug, so the rows must stay) and drop their vectors.
  // These tests count LIVE procedures; the fixture DB is throwaway.
  const stamp = new Date(0).toISOString();
  db.prepare('UPDATE sops SET deleted_at = ?').run(stamp);
  db.prepare('DELETE FROM sop_embeddings').run();
  const now = new Date().toISOString();
  const earlier = '2026-11-13T00:00:00.000Z';
  for (const r of rows) {
    const updated = r.updatedAfterVector ? now : earlier;
    db.prepare(
      `INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 'test-dept', 'test', '[]', ?, ?)`
    ).run(r.id, `SOP ${r.id}`, `slug-${r.id}`, r.description, earlier, updated);
    if (r.hasVector) {
      const sha =
        r.sha === 'match' ? embedTextSha(`SOP ${r.id}`, r.description, 'test')
        : r.sha === 'mismatch' ? 'deadbeef'.repeat(8)
        : null;
      db.prepare(
        `INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at, content_sha)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(r.id, Buffer.alloc(DIMS * 4), MODEL, DIMS, earlier, sha);
    }
  }
  db.close();
}

function runScript(dbPath: string, env: Record<string, string>, args: string[]):
  Promise<{ status: number | null; stdout: string; stderr: string }> {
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

function withFixtureDb(fn: (dbPath: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-stale-'));
    try {
      const dbPath = path.join(dir, 'mission-control.db');
      initSchemaViaRealMigrations(dbPath);
      await fn(dbPath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const ENV = {
  SOP_EMBEDDING_PROVIDER: 'ollama',
  GOOGLE_API_KEY: '',
  GOOGLE_AI_STUDIO_API_KEY: '',
  GEMINI_API_KEY: '',
  OPENAI_API_KEY: '',
};

test(
  'migration 191 adds content_sha (a fresh box carries it)',
  withFixtureDb(async (dbPath) => {
    const db = new Database(dbPath, { readonly: true });
    const cols = (db.prepare('PRAGMA table_info(sop_embeddings)').all() as { name: string }[]).map((c) => c.name);
    db.close();
    assert.ok(cols.includes('content_sha'), `content_sha missing from sop_embeddings; columns: ${cols.join(',')}`);
  })
);

test(
  '--check-stale exits 1 for a live procedure with NO vector (the false green on main)',
  withFixtureDb(async (dbPath) => {
    seed(dbPath, [{ id: 'no-vector', description: 'a', hasVector: false, sha: null }]);
    const r = await runScript(dbPath, ENV, ['--check-stale']);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}. stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /Live procedures with NO vector\s*: 1/);
    assert.match(r.stdout, /Rows that need an embed\s*: 1/);
  })
);

test(
  '--check-stale exits 1 when the procedure text changed after its vector (content_sha mismatch)',
  withFixtureDb(async (dbPath) => {
    seed(dbPath, [
      { id: 'edited-after', description: 'new text', hasVector: true, sha: 'mismatch' },
    ]);
    const r = await runScript(dbPath, ENV, ['--check-stale']);
    assert.equal(r.status, 1, `expected exit 1, got ${r.status}. stdout:\n${r.stdout}`);
    assert.match(r.stdout, /Vectors older than the SOP text\s*: 1/);
  })
);

test(
  '--check-stale exits 0 when every vector matches its current text, and a department-only change is NOT stale (WS6 move)',
  withFixtureDb(async (dbPath) => {
    seed(dbPath, [
      { id: 'fresh', description: 'a', hasVector: true, sha: 'match' },
    ]);
    const before = await runScript(dbPath, ENV, ['--check-stale']);
    assert.equal(before.status, 0, `stdout:\n${before.stdout}\nstderr:\n${before.stderr}`);

    // Migration 188's move rewrites `department` only. The embedded text never
    // contains the department, so the row must stay clean.
    const db = new Database(dbPath);
    db.prepare("UPDATE sops SET department = 'marketing-growth', home_department = 'marketing-growth', updated_at = ? WHERE id = 'fresh'")
      .run(new Date().toISOString());
    db.close();

    const after = await runScript(dbPath, ENV, ['--check-stale']);
    assert.equal(after.status, 0, `a department move must not be stale. stdout:\n${after.stdout}`);
  })
);

test(
  'one normal run embeds exactly the rows that need it and stamps the provably-unchanged ones without an embed',
  withFixtureDb(async (dbPath) => {
    seed(dbPath, [
      { id: 'missing', description: 'a', hasVector: false, sha: null },
      { id: 'changed', description: 'new text', hasVector: true, sha: 'mismatch' },
      { id: 'clean', description: 'a', hasVector: true, sha: 'match' },
      { id: 'unstamped-safe', description: 'a', hasVector: true, sha: null },
      { id: 'unstamped-dirty', description: 'a', hasVector: true, sha: null, updatedAfterVector: true },
    ]);

    let embedCalls = 0;
    const server = http.createServer((req, res) => {
      embedCalls++;
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ embeddings: [new Array(DIMS).fill(0)] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await runScript(dbPath, { ...ENV, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0']);
      assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
      assert.equal(embedCalls, 3, `exactly the 3 stale rows must be embedded. stdout:\n${r.stdout}`);
      assert.match(r.stdout, /SOPs to embed: 3/);

      const db = new Database(dbPath, { readonly: true });
      const rowOf = (id: string) =>
        db.prepare('SELECT content_sha, embedded_at FROM sop_embeddings WHERE sop_id = ?').get(id) as { content_sha: string | null; embedded_at: string };
      const clean = rowOf('clean');
      const stamped = rowOf('unstamped-safe');
      const missing = rowOf('missing');
      const changed = rowOf('changed');
      const dirty = rowOf('unstamped-dirty');
      const count = (db.prepare('SELECT COUNT(*) AS n FROM sop_embeddings').get() as { n: number }).n;
      db.close();

      assert.equal(clean.embedded_at, '2026-11-13T00:00:00.000Z', 'a clean row must not be re-embedded');
      assert.equal(stamped.embedded_at, '2026-11-13T00:00:00.000Z', 'a stamped row must not be re-embedded');
      assert.match(String(stamped.content_sha), /^[0-9a-f]{64}$/, 'the provably-unchanged row is stamped with a real sha');
      for (const [id, row] of [['missing', missing], ['changed', changed], ['unstamped-dirty', dirty]] as const) {
        assert.match(String(row.content_sha), /^[0-9a-f]{64}$/, `${id} is embedded and stamped`);
      }
      assert.equal(count, 5, 'no row is deleted or added');

      const after = await runScript(dbPath, { ...ENV, SOP_EMBEDDING_OLLAMA_URL: url }, ['--check-stale']);
      assert.equal(after.status, 0, `re-check must be clean. stdout:\n${after.stdout}`);
      assert.equal(embedCalls, 3, 'the re-check must not embed');
    } finally {
      server.close();
    }
  })
);

test(
  'Z28 B1 — a vector on the ACTIVE model but the WRONG WIDTH is its own bucket, and is re-embedded',
  withFixtureDb(async (dbPath) => {
    // Right model name, half the width. rankSOPsBySemantic() requires model AND
    // dims, so this row is invisible to search while a model-only count calls
    // the procedure covered. It must be reported and re-embedded.
    const db = new Database(dbPath);
    const at = '2026-11-13T00:00:00.000Z';
    try {
      db.prepare('UPDATE sops SET deleted_at = ?').run(new Date(0).toISOString());
      db.prepare('DELETE FROM sop_embeddings').run();
      db.prepare(
        `INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 'test-dept', 'test', '[]', ?, ?)`
      ).run('narrow', 'SOP narrow', 'slug-narrow', 'a', at, at);
      db.prepare(
        `INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at, content_sha)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('narrow', Buffer.alloc((DIMS / 2) * 4), MODEL, DIMS / 2, at, embedTextSha('SOP narrow', 'a', 'test'));
    } finally {
      db.close();
    }

    const before = await runScript(dbPath, ENV, ['--check-stale']);
    assert.equal(before.status, 1, `a wrong-width vector must fail the check. stdout:\n${before.stdout}`);
    assert.match(before.stdout, /Vectors on the active model, wrong width: 1/);
    // The width problem is NOT double-reported as a text problem.
    assert.match(before.stdout, /Vectors older than the SOP text\s*: 0/);

    let embedCalls = 0;
    const server = http.createServer((req, res) => {
      embedCalls++;
      req.resume();
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ embeddings: [new Array(DIMS).fill(0).map((_, i) => (i === 3 ? 1 : 0))] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const run1 = await runScript(dbPath, { ...ENV, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0']);
      assert.equal(run1.status, 0, `stdout:\n${run1.stdout}\nstderr:\n${run1.stderr}`);
      assert.match(run1.stdout, /SOPs to embed: 1\b/);
      assert.equal(embedCalls, 1, 'exactly the wrong-width row is embedded');

      const check = new Database(dbPath, { readonly: true });
      const row = check.prepare("SELECT embedding_dims, length(embedding) AS bytes FROM sop_embeddings WHERE sop_id='narrow'")
        .get() as { embedding_dims: number; bytes: number };
      check.close();
      assert.equal(row.embedding_dims, DIMS, 'the row is re-stored at the active width');
      assert.equal(row.bytes, DIMS * 4);

      const after = await runScript(dbPath, ENV, ['--check-stale']);
      assert.equal(after.status, 0, `stdout:\n${after.stdout}`);
      assert.match(after.stdout, /Vectors on the active model, wrong width: 0/);
    } finally {
      server.close();
    }
  })
);
