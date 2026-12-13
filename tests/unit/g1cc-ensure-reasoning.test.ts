/**
 * G1/G2 (CC): ensure-reasoning merge guard.
 *  - stripped fixture (missing reasoning/levels/context) comes out restored
 *  - full fixture keeps byte-identical fields (no churn)
 *  - unknown fields survive; existing contextWindow/maxTokens never overwritten
 *  - no invented 128000: missing context with no metadata stays a reported gap
 *
 * Run: node --import tsx --test tests/unit/g1cc-ensure-reasoning.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureReasoningInConfig, checkReasoningGaps, REASONING_LEVELS } from '../../src/lib/openclaw/ensure-reasoning';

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

test('preserves extra levels while completing the five', () => {
  const cfg = fullConfig();
  ((cfg.models as any).providers.deepseek.models[0] as any).compat.supportedReasoningEfforts = ['low', 'ultra'];
  const { config } = ensureReasoningInConfig(cfg);
  const efforts = providersOf(config).deepseek.models[0].compat.supportedReasoningEfforts;
  assert.deepEqual(efforts, [...LEVELS, 'ultra']);
});
