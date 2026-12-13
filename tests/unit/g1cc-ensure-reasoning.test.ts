/**
 * G1/G2 (CC): ensure-reasoning merge guard.
 *  - stripped fixture (missing reasoning/levels/context) comes out restored
 *  - full fixture keeps byte-identical fields (no churn)
 *  - unknown fields survive; existing contextWindow/maxTokens never overwritten
 *  - no invented 128000: missing context with no metadata stays a reported gap
 *  - QC fixes: openai/google CHAT models are guarded (only per-model embedding
 *    ids skip); gaps include maxTokens; checkReasoningGaps is PRE-MERGE, so a
 *    stripped stored config fails verify even though the merge could restore it
 *
 * Run: node --import tsx --test tests/unit/g1cc-ensure-reasoning.test.ts
 */
import './_isolated-db'; // FIRST: C8 guard flags better-sqlite3 reach without isolation
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureReasoningInConfig, checkReasoningGaps, preMergeGaps, REASONING_LEVELS } from '../../src/lib/openclaw/ensure-reasoning';
// better-sqlite3 is a CC dependency; used ONLY to build the temp registry DB
// fixture below (never the live DB — DATABASE_PATH points at the temp file).
import Database from 'better-sqlite3';

const LEVELS = [...REASONING_LEVELS];

function strippedConfig(): Record<string, unknown> {
  return {
    agents: { defaults: { model: { primary: 'deepseek/deepseek-flash' } } },
    models: {
      providers: {
        deepseek: { apiKey: 'REF', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] },
        ollama: { models: [{ id: 'glm-5.3-flash:cloud', reasoning: true, contextWindow: 1048576, maxTokens: 65536, customField: 'keep-me' }] },
        google: { models: [{ id: 'embedding-001' }] },
      },
    },
    unknownRootField: { nested: [1, 2, 3] },
  };
}

function fullConfig(): Record<string, unknown> {
  return {
    models: {
      providers: {
        deepseek: {
          models: [{
            id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: true,
            contextWindow: 1048576, maxTokens: 8192,
            compat: { supportsReasoningEffort: true, supportedReasoningEfforts: [...LEVELS] },
            extraModelField: 'untouched',
          }],
        },
      },
    },
  };
}

function providersOf(config: Record<string, unknown>): Record<string, any> {
  return (config.models as any).providers;
}

test('restores a stripped entry: reasoning on, five levels, real context from metadata', () => {
  const { config, fixes, gaps } = ensureReasoningInConfig(strippedConfig(), {
    'deepseek/deepseek-flash': { contextWindow: 1048576, maxTokens: 8192 },
  });
  const ds = providersOf(config).deepseek.models[0];
  assert.equal(ds.reasoning, true);
  assert.deepEqual(ds.compat.supportedReasoningEfforts, LEVELS);
  assert.equal(ds.compat.supportsReasoningEffort, true);
  assert.equal(ds.contextWindow, 1048576);
  assert.equal(ds.maxTokens, 8192);
  assert.deepEqual(fixes.map((f) => `${f.provider}/${f.modelId}`).sort(), ['deepseek/deepseek-flash', 'ollama/glm-5.3-flash:cloud']);
  assert.deepEqual(gaps, []);
});

test('QC: openai/google CHAT models are guarded; only embedding ids skip', () => {
  const cfg = {
    models: {
      providers: {
        openai: { models: [{ id: 'gpt-5.6-sol' }, { id: 'text-embedding-3-small' }] },
        google: { models: [{ id: 'gemini-2.5-flash' }, { id: 'gemini-embedding-001' }] },
      },
    },
  };
  const { config, fixes, gaps } = ensureReasoningInConfig(cfg, {
    'openai/gpt-5.6-sol': { contextWindow: 400000, maxTokens: 128000 },
    'google/gemini-2.5-flash': { contextWindow: 1048576, maxTokens: 65536 },
  });
  const providers = providersOf(config);
  for (const [p, id] of [['openai', 'gpt-5.6-sol'], ['google', 'gemini-2.5-flash']] as const) {
    const m = providers[p].models.find((x: any) => x.id === id);
    assert.equal(m.reasoning, true, `${p}/${id} reasoning`);
    assert.deepEqual(m.compat.supportedReasoningEfforts, LEVELS);
    assert.equal(m.compat.supportsReasoningEffort, true);
  }
  assert.deepEqual(gaps.filter((g) => g.provider === 'openai' || g.provider === 'google'), []);
  // embedding entries untouched: no reasoning written, no fix, no gap
  assert.equal(providers.openai.models[1].reasoning, undefined);
  assert.equal(providers.google.models[1].reasoning, undefined);
  assert.equal(fixes.some((f) => f.modelId.includes('embedding')), false);
  // stripped openai chat WITHOUT metadata is reported, never silently green
  const bare = ensureReasoningInConfig({ models: { providers: { openai: { models: [{ id: 'gpt-5.6-sol' }] } } } });
  assert.ok(bare.gaps.some((g) => g.provider === 'openai' && g.missing.includes('contextWindow') && g.missing.includes('maxTokens')));
});

test('QC: gaps include maxTokens (order G1 names it)', () => {
  const cfg = fullConfig();
  delete (cfg.models as any).providers.deepseek.models[0].maxTokens;
  const { config, gaps } = ensureReasoningInConfig(cfg);
  assert.equal(providersOf(config).deepseek.models[0].maxTokens, undefined);
  assert.ok(gaps.some((g) => g.missing.includes('maxTokens')));
});

test('QC: checkReasoningGaps is PRE-MERGE — stripped stored config fails, full config passes', () => {
  const stripped = checkReasoningGaps(strippedConfig());
  const ds = stripped.find((g) => g.provider === 'deepseek');
  assert.ok(ds && ds.missing.includes('reasoning') && ds.missing.includes('supportedReasoningEfforts')
    && ds.missing.includes('contextWindow') && ds.missing.includes('maxTokens'), JSON.stringify(stripped));
  assert.deepEqual(checkReasoningGaps(fullConfig()), []);
  // same list the CLI --verify reports on the stored file
  assert.deepEqual(preMergeGaps(strippedConfig()).map((g) => `${g.provider}/${g.modelId}`).sort(),
    stripped.map((g) => `${g.provider}/${g.modelId}`).sort());
});

test('leaves a full fixture byte-identical in its fields (changed=false)', () => {
  const full = fullConfig();
  const before = JSON.stringify(full);
  const { config, changed, fixes, gaps } = ensureReasoningInConfig(full);
  assert.equal(changed, false);
  assert.deepEqual(fixes, []);
  assert.deepEqual(gaps, []);
  assert.equal(JSON.stringify(config), before);
});

test('never drops unknown fields and never overwrites existing contextWindow/maxTokens', () => {
  const { config } = ensureReasoningInConfig(strippedConfig(), {
    'ollama/glm-5.3-flash:cloud': { contextWindow: 128000, maxTokens: 1 },
  });
  const providers = providersOf(config);
  assert.equal(providers.ollama.models[0].customField, 'keep-me');
  assert.equal(providers.ollama.models[0].contextWindow, 1048576);
  assert.equal(providers.ollama.models[0].maxTokens, 65536);
  assert.deepEqual(config.unknownRootField, { nested: [1, 2, 3] });
  assert.equal(providers.deepseek.apiKey, 'REF');
});

test('never invents 128000: missing context without metadata is a reported gap', () => {
  const { config, gaps } = ensureReasoningInConfig(strippedConfig());
  const providers = providersOf(config);
  assert.equal(providers.deepseek.models[0].contextWindow, undefined);
  assert.ok(gaps.some((g) => g.provider === 'deepseek' && g.modelId === 'deepseek-flash' && g.missing.includes('contextWindow')));
  // google (embeddings) is skipped entirely — no fix, no gap.
  assert.equal(providers.google.models[0].reasoning, undefined);
  assert.equal(gaps.some((g) => g.provider === 'google'), false);
});

test('does not mutate its input and checkReasoningGaps matches', () => {
  const input = strippedConfig();
  const snapshot = JSON.stringify(input);
  assert.ok(checkReasoningGaps(input).length > 0);
  ensureReasoningInConfig(input, { 'deepseek/deepseek-flash': { contextWindow: 1048576 } });
  assert.equal(JSON.stringify(input), snapshot);
});

test('CLI: --from-registry without DATABASE_PATH never throws (perfect config exits 0)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g1cc-cli-'));
  const cfgPath = path.join(dir, 'openclaw.json');
  fs.writeFileSync(cfgPath, JSON.stringify(fullConfig()));
  const env = { ...process.env };
  delete env.DATABASE_PATH;
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ensure-reasoning.ts', '--from-registry', '--config', cfgPath],
    { cwd: path.resolve(__dirname, '../..'), env, encoding: 'utf8' });
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).models.providers.deepseek.models[0].reasoning, true);
});

test('CLI: --verify/--check exit 1 on a stripped fixture, 0 on a full one (file untouched)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g1cc-cli-'));
  const strippedPath = path.join(dir, 'stripped.json');
  const fullPath = path.join(dir, 'full.json');
  fs.writeFileSync(strippedPath, JSON.stringify(strippedConfig()));
  fs.writeFileSync(fullPath, JSON.stringify(fullConfig()));
  const cwd = path.resolve(__dirname, '../..');
  for (const flag of ['--verify', '--check']) {
    const bad = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ensure-reasoning.ts', flag, '--config', strippedPath],
      { cwd, encoding: 'utf8' });
    assert.equal(bad.status, 1, `${flag} stripped: stdout=${bad.stdout}\nstderr=${bad.stderr}`);
    assert.match(bad.stderr, /VERIFY GAP deepseek\/deepseek-flash/);
    const good = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ensure-reasoning.ts', flag, '--config', fullPath],
      { cwd, encoding: 'utf8' });
    assert.equal(good.status, 0, `${flag} full: stdout=${good.stdout}\nstderr=${good.stderr}`);
  }
  assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(strippedPath, 'utf8'))), JSON.stringify(strippedConfig()));
});

test('QC regression: --from-registry fills contextWindow from snake_case context_window row (temp DB)', () => {
  // The bug: ensure-reasoning.ts read r.contextWindow off a row that is
  // {model_id, context_window} — fill was silently undefined. Fixture mirrors
  // the QC repro: registry row deepseek-flash/200000, config entry missing
  // ONLY contextWindow (reasoning/levels/maxTokens present) → fill + rc 0.
  // ponytail: temp DB gets only the model_registry table the script reads;
  // getDb() runs the full schema+migrations on first open, then the script's
  // own SELECT runs against it. DATABASE_PATH is set only in the child env.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g1cc-registry-'));
  const dbPath = path.join(dir, 'cc.db');
  const seed = new Database(dbPath);
  seed.exec(`CREATE TABLE model_registry (
    id INTEGER PRIMARY KEY AUTOINCREMENT, model_id TEXT UNIQUE NOT NULL,
    label TEXT NOT NULL, provider TEXT NOT NULL, family TEXT,
    context_window INTEGER, input_cost_per_million REAL, output_cost_per_million REAL,
    pricing_model TEXT DEFAULT 'per_token', pricing_source TEXT DEFAULT 'auto',
    capabilities TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active',
    added_at TEXT DEFAULT (datetime('now')), last_seen_at TEXT DEFAULT (datetime('now')),
    raw_metadata TEXT DEFAULT '{}')`);
  seed.prepare("INSERT INTO model_registry (model_id, label, provider, context_window) VALUES ('deepseek-flash', 'DeepSeek Flash', 'deepseek', 200000)").run();
  seed.close();
  const cfgPath = path.join(dir, 'openclaw.json');
  const cfg = fullConfig();
  delete (cfg.models as any).providers.deepseek.models[0].contextWindow;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/ensure-reasoning.ts', '--from-registry', '--config', cfgPath],
    { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, DATABASE_PATH: dbPath }, encoding: 'utf8' });
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  const written = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(written.models.providers.deepseek.models[0].contextWindow, 200000);
});

test('QC regression: tsc on scripts/ensure-reasoning.ts is clean (repo tsconfig excludes scripts/**)', () => {
  // The snake_case bug was TS2551/TS2542-invisible: tsconfig.json includes
  // src/** only, so `npm run` typecheck never sees scripts/. Run tsc on the
  // file directly. moduleResolution bundler matches the repo; skipLibCheck.
  // The `@/*` alias lives only in tsconfig paths (TS6064 bans CLI --paths), so
  // a temp tsconfig extends the repo one and adds this file. The probe below
  // uses bare CLI flags (no imports — nothing to resolve).
  const cwd = path.resolve(__dirname, '../..');
  const tscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'g1cc-tsc-'));
  const tscPath = path.join(tscDir, 'tsconfig.json');
  fs.writeFileSync(tscPath, JSON.stringify({
    extends: path.join(cwd, 'tsconfig.json'),
    compilerOptions: { noEmit: true, skipLibCheck: true, strict: true },
    files: [path.join(cwd, 'scripts/ensure-reasoning.ts')],
  }));
  const r = spawnSync(path.join(cwd, 'node_modules/.bin/tsc'), ['-p', tscPath], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  // Prove the gate bites: a snake_case read (the original bug shape) must fail.
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'g1cc-tsc-probe-'));
  const probe = path.join(probeDir, 'probe.ts');
  fs.writeFileSync(probe, "declare const r: { model_id: string; context_window: number };\nexport const w = r.contextWindow;\n");
  const bad = spawnSync(path.join(cwd, 'node_modules/.bin/tsc'),
    [probe, '--noEmit', '--strict', '--module', 'esnext', '--moduleResolution', 'bundler', '--target', 'es2022'],
    { cwd, encoding: 'utf8' });
  assert.notEqual(bad.status, 0, 'probe: reading r.contextWindow off a snake_case row must error');
});

test('preserves extra levels while completing the five', () => {
  const cfg = fullConfig();
  ((cfg.models as any).providers.deepseek.models[0] as any).compat.supportedReasoningEfforts = ['low', 'ultra'];
  const { config } = ensureReasoningInConfig(cfg);
  const efforts = providersOf(config).deepseek.models[0].compat.supportedReasoningEfforts;
  assert.deepEqual(efforts, [...LEVELS, 'ultra']);
});
