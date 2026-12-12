/**
 * ROUND C C4 — stub fixtures only, no live network. Hang-forever stub must
 * time out + retry bounded, other items complete; permanent-fail item named,
 * step finishes; rerun missing only.
 * Run: node --import tsx --import ./tests/setup/no-owner-telegram.ts --import ./tests/setup/tmp-sandbox.ts --test tests/unit/backfill-embed-timeout-retry.test.ts
 */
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
import { embedWithTimeoutRetry } from '../../scripts/backfill-sop-embeddings';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'backfill-sop-embeddings.ts');
const MODEL = 'embeddinggemma-2:740m';
const DIMS = 768;

function initSchema(dbPath: string): void {
  const setupFile = path.join(path.dirname(dbPath), 'setup.mjs');
  fs.writeFileSync(setupFile, `import('${path.join(REPO_ROOT, 'src', 'lib', 'db', 'index.ts')}').then(m => { m.getDb(); process.exit(0); }).catch(e => { console.error(e); process.exit(1); });\n`);
  const r = spawnSync('npx', ['tsx', setupFile], { cwd: REPO_ROOT, env: { ...process.env, DATABASE_PATH: dbPath }, encoding: 'utf-8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`setup failed: ${r.stderr}\n${r.stdout}`);
}
function seed(dbPath: string, ids: string[]): void {
  const db = new Database(dbPath);
  const stamp = new Date(0).toISOString();
  db.prepare('UPDATE sops SET deleted_at = ?').run(stamp);
  db.prepare('DELETE FROM sop_embeddings').run();
  const earlier = '2026-11-13T00:00:00.000Z';
  for (const id of ids) {
    db.prepare(`INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 'test-dept', 'test', '[]', ?, ?)`).run(id, `SOP ${id}`, `slug-${id}`, 'a', earlier, earlier);
  }
  db.close();
}
function runScript(dbPath: string, env: Record<string, string>, args: string[]): Promise<{ status: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn('npx', ['tsx', SCRIPT, ...args], { cwd: REPO_ROOT, env: { ...process.env, DATABASE_PATH: dbPath, ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr, ms: Date.now() - t0 }));
  });
}
const baseEnv = { SOP_EMBEDDING_PROVIDER: 'ollama', GOOGLE_API_KEY: '', GOOGLE_AI_STUDIO_API_KEY: '', GEMINI_API_KEY: '', OPENAI_API_KEY: '' };
type Mode = 'ok' | 'hang-first-then-ok' | 'always-hang' | 'always-fail-match' | 'quota429';
function stubServer(getMode: (text: string) => Promise<Mode> | Mode) {
  const counts = new Map<string, number>();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      let text = '';
      try { text = (JSON.parse(body).input as string) ?? body; } catch { text = body; }
      const n = (counts.get(text) ?? 0) + 1; counts.set(text, n);
      const mode = await getMode(text);
      if (mode === 'always-hang') return; // never respond: socket held, no CPU/network completion
      if (mode === 'hang-first-then-ok' && n === 1) return;
      if (mode === 'always-fail-match') { res.statusCode = 500; res.end('stub fail'); return; }
      if (mode === 'quota429') { res.statusCode = 429; res.end('quota exceeded'); return; }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ embeddings: [new Array(DIMS).fill(0)] }));
    });
  });
  return { server, counts };
}
async function withStub(modeFor: (text: string) => Promise<Mode> | Mode, fn: (url: string, counts: Map<string, number>) => Promise<void>) {
  const { server, counts } = stubServer(modeFor);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await fn(url, counts); } finally { server.closeAllConnections?.(); server.close(); }
}
function withDb(ids: string[], fn: (dbPath: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c4r-'));
    try { const dbPath = path.join(dir, 'mission-control.db'); initSchema(dbPath); seed(dbPath, ids); await fn(dbPath); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}
const hasVector = (dbPath: string, id: string): boolean => {
  const db = new Database(dbPath, { readonly: true });
  const row = db.prepare('SELECT sop_id FROM sop_embeddings WHERE sop_id = ?').get(id);
  db.close(); return Boolean(row);
};

test('unit: hang times out, retry succeeds', async () => {
  let calls = 0;
  const out = await embedWithTimeoutRetry(async () => { calls++; if (calls === 1) return new Promise<number>(() => {}); return 42; }, { timeoutMs: 50, retries: 2 });
  assert.equal(out, 42); assert.equal(calls, 2);
});
test('unit: permanent hang throws bounded', async () => {
  let calls = 0;
  await assert.rejects(embedWithTimeoutRetry(async () => { calls++; return new Promise<number>(() => {}); }, { timeoutMs: 40, retries: 1 }), /timeout/);
  assert.equal(calls, 2);
});

test('stub hang first try then ok: item completes, others complete, bounded', withDb(['hang1', 'ok1', 'ok2'], async (dbPath) => {
  await withStub((text) => (text.includes('SOP hang1') ? 'hang-first-then-ok' : 'ok'), async (url) => {
    const r = await runScript(dbPath, { ...baseEnv, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0', '--timeout-ms=300', '--retries=2', '--deadline-ms=60000']);
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.ok(r.ms < 30_000, `bounded, took ${r.ms}ms`);
    assert.match(r.stdout, /Embedded: 3, Failed: 0, Skipped: 0/);
    assert.ok(hasVector(dbPath, 'hang1') && hasVector(dbPath, 'ok1') && hasVector(dbPath, 'ok2'));
    const rerun = await runScript(dbPath, { ...baseEnv, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0', '--timeout-ms=300', '--retries=2']);
    assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
    assert.match(rerun.stdout, /SOPs to embed: 0/);
  });
}));

test('stub permanent fail: item named, others complete, step finishes bounded, rerun missing only', withDb(['bad1', 'ok1'], async (dbPath) => {
  let failBad = true;
  await withStub((text) => (text.includes('SOP bad1') && failBad ? 'always-fail-match' : 'ok'), async (url) => {
    const env = { ...baseEnv, SOP_EMBEDDING_OLLAMA_URL: url };
    const args = ['--batch-delay-ms=0', '--timeout-ms=300', '--retries=1'];
    const r1 = await runScript(dbPath, env, args);
    assert.equal(r1.status, 1, `stdout:\n${r1.stdout}\nstderr:\n${r1.stderr}`);
    assert.ok(r1.ms < 30_000, `bounded, took ${r1.ms}ms`);
    assert.match(r1.stdout, /Embedded: 1, Failed: 1/);
    assert.match(r1.stdout, /Failed ids: bad1/);
    assert.equal(hasVector(dbPath, 'bad1'), false);
    assert.equal(hasVector(dbPath, 'ok1'), true);
    failBad = false;
    const r2 = await runScript(dbPath, env, args);
    assert.equal(r2.status, 0, `stdout:\n${r2.stdout}\nstderr:\n${r2.stderr}`);
    assert.match(r2.stdout, /SOPs to embed: 1/);
    assert.equal(hasVector(dbPath, 'bad1'), true);
  });
}));

test('stub always hang one item, others complete, bounded named skip', withDb(['hangx', 'ok1'], async (dbPath) => {
  await withStub((text) => (text.includes('SOP hangx') ? 'always-hang' : 'ok'), async (url) => {
    const r = await runScript(dbPath, { ...baseEnv, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0', '--timeout-ms=250', '--retries=1']);
    assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.ok(r.ms < 30_000, `bounded, took ${r.ms}ms`);
    assert.match(r.stdout, /Embedded: 1, Failed: 1/);
    assert.match(r.stdout, /Failed ids: hangx/);
    assert.equal(hasVector(dbPath, 'ok1'), true);
    assert.equal(hasVector(dbPath, 'hangx'), false);
  });
}));

test('stub quota 429: failed counted (not 0), named, rest skipped resumable', withDb(['q1', 'rest1', 'rest2'], async (dbPath) => {
  await withStub((text) => (text.includes('SOP q1') ? 'quota429' : 'ok'), async (url) => {
    const r = await runScript(dbPath, { ...baseEnv, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0', '--timeout-ms=300', '--retries=2']);
    assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.ok(r.ms < 30_000, `bounded, took ${r.ms}ms`);
    assert.match(r.stdout, /Embedded: 0, Failed: 1, Skipped: 2, Total: 3/);
    assert.match(r.stdout, /Failed ids: q1/);
    assert.match(r.stdout, /Skipped ids: rest1,rest2/);
    assert.equal(hasVector(dbPath, 'q1'), false);
    assert.equal(hasVector(dbPath, 'rest1'), false);
  });
}));

test('stub many permanent fails: counts exact, id list bounded to 20', withDb(Array.from({length: 25}, (_, i) => `bad${i}`), async (dbPath) => {
  await withStub(() => 'always-fail-match', async (url) => {
    const r = await runScript(dbPath, { ...baseEnv, SOP_EMBEDDING_OLLAMA_URL: url }, ['--batch-delay-ms=0', '--timeout-ms=300', '--retries=0']);
    assert.equal(r.status, 1, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /Embedded: 0, Failed: 25, Skipped: 0, Total: 25/);
    assert.match(r.stdout, /Failed ids: bad0,[^\n]* \(\+5 more\)/);
    const line = (r.stdout.match(/Failed ids:.*$/m) || [''])[0];
    assert.ok(line.length < 300, `id line bounded, len=${line.length}: ${line}`);
  });
}));
