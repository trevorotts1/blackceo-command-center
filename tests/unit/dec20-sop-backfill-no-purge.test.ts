/**
 * Dec 20 incident: the backfill picked OpenAI (Google key lived in ~/.openclaw/secrets/.env),
 * deleted every Gemini row BEFORE embedding, hit a 429 and left sop_embeddings empty.
 *
 *  (a) a failed run leaves existing vectors in place and exits non-zero
 *  (b) keys resolve from ~/.openclaw/secrets/.env (never printed)
 *  (c) rows built by a provider whose key is present keep that provider
 *
 * Run: node --import tsx --test tests/unit/dec20-sop-backfill-no-purge.test.ts
 */
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { providerForExistingRows } from '../../src/lib/sop-embeddings';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'backfill-sop-embeddings.ts');
const GOOGLE_SECRET = 'AIzaFAKEfakeFAKEfake0123456789';

test('providerForExistingRows keeps the provider that built the rows when its key is present', () => {
  const gem = [{ embedding_model: 'gemini-embedding-2', cnt: 3300 }];
  const oai = [{ embedding_model: 'text-embedding-3-small', cnt: 10 }];
  assert.equal(providerForExistingRows(gem, true, true), 'google');
  assert.equal(providerForExistingRows(oai, true, true), 'openai'); // both keys: do not switch
  assert.equal(providerForExistingRows(gem, false, true), null); // its key is gone: no opinion
  assert.equal(providerForExistingRows([], true, true), null);
});

function makeFixture(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dec20-backfill-'));
  const dbPath = path.join(dir, 'mission-control.db');
  const setup = path.join(dir, 'setup.mjs');
  writeFileSync(setup, `import('${path.join(REPO_ROOT, 'src', 'lib', 'db', 'index.ts')}').then(m => { m.getDb(); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });\n`);
  const r = spawnSync('npx', ['tsx', setup], { cwd: REPO_ROOT, env: { ...process.env, DATABASE_PATH: dbPath }, encoding: 'utf-8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const db = new Database(dbPath);
  const at = new Date(Date.now() - 86_400_000).toISOString();
  db.prepare(
    `INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, created_at, updated_at)
     VALUES ('live1', 'SOP live1', 'slug-live1', 'd', 1, 'test-dept', 'test', '[]', ?, ?)`
  ).run(at, at);
  db.prepare(
    `INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at, content_sha)
     VALUES ('live1', ?, 'gemini-embedding-2', 3072, ?, NULL)`
  ).run(Buffer.alloc(3072 * 4), at);
  db.close();
  return { dir, dbPath };
}

function run(dir: string, dbPath: string, extraEnv: Record<string, string>, args: string[]) {
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: home, DATABASE_PATH: dbPath, SOP_EMBEDDING_MAX_RETRIES: '0',
    ...extraEnv,
  };
  const r = spawnSync('npx', ['tsx', SCRIPT, ...args], { cwd: REPO_ROOT, env, encoding: 'utf-8', timeout: 60_000 });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

test('failed provider run leaves existing vectors in place and exits non-zero', () => {
  const { dir, dbPath } = makeFixture();
  try {
    const res = run(dir, dbPath, { SOP_EMBEDDING_PROVIDER: 'ollama', SOP_EMBEDDING_OLLAMA_URL: 'http://127.0.0.1:1' }, []);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /Existing vectors were left in place/);
    const db = new Database(dbPath, { readonly: true });
    const row = db.prepare("SELECT embedding_model FROM sop_embeddings WHERE sop_id='live1'").get() as { embedding_model: string } | undefined;
    db.close();
    assert.equal(row?.embedding_model, 'gemini-embedding-2', 'existing Gemini vector must survive a failed run');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Google key in ~/.openclaw/secrets/.env is used (not OpenAI) and never printed', () => {
  const { dir, dbPath } = makeFixture();
  try {
    mkdirSync(path.join(dir, 'home', '.openclaw', 'secrets'), { recursive: true });
    writeFileSync(path.join(dir, 'home', '.openclaw', 'secrets', '.env'), `GOOGLE_API_KEY=${GOOGLE_SECRET}\n`);
    const res = run(dir, dbPath, { OPENAI_API_KEY: 'sk-fakefakefakefake0123' }, ['--dry-run']);
    assert.match(res.out, /Provider: google \(gemini-embedding-2/, res.out);
    assert.ok(!res.out.includes(GOOGLE_SECRET), 'key value must never be printed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Provider that answers the first two calls, then fails (500 or 429) mid-run.
function flakyOllama(failCode: number): Promise<{ url: string; close: () => void; calls: () => number }> {
  let n = 0;
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      n++;
      if (n === 3) { res.writeHead(failCode); res.end(failCode === 429 ? 'quota exceeded' : 'boom'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3, 0.4]] }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address() as { port: number };
    resolve({ url: `http://127.0.0.1:${port}`, close: () => srv.close(), calls: () => n });
  }));
}

function runAsync(dir: string, dbPath: string, extraEnv: Record<string, string>): Promise<{ status: number | null; out: string }> {
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  return new Promise((resolve) => {
    const c = spawn('npx', ['tsx', SCRIPT, '--batch-delay-ms=0'], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: home, DATABASE_PATH: dbPath, SOP_EMBEDDING_MAX_RETRIES: '0', ...extraEnv },
    });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (status) => resolve({ status, out }));
  });
}

for (const code of [500, 429]) {
  test(`provider error (${code}) mid-run after some vectors succeeded writes none of them (no model mix)`, async () => {
    const { dir, dbPath } = makeFixture();
    const srv = await flakyOllama(code);
    try {
      const res = await runAsync(dir, dbPath, {
        SOP_EMBEDDING_PROVIDER: 'ollama', SOP_EMBEDDING_OLLAMA_URL: srv.url,
        SOP_EMBEDDING_MODEL: 'fake-embed', SOP_EMBEDDING_DIMS: '4',
      });
      assert.ok(srv.calls() >= 3, res.out);
      assert.equal(res.status, 1, res.out);
      const db = new Database(dbPath, { readonly: true });
      const rows = db.prepare('SELECT embedding_model AS m, COUNT(*) AS c FROM sop_embeddings GROUP BY 1').all();
      db.close();
      assert.deepEqual(rows, [{ m: 'gemini-embedding-2', c: 1 }], res.out);
    } finally { srv.close(); rmSync(dir, { recursive: true, force: true }); }
  });
}
