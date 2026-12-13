/**
 * ensure-reasoning — reasoning-level guard for OpenClaw model config (G1/G2).
 *
 * Standing rule (Trevor, 2026-12-13): EVERY non-embedding model entry carries
 * reasoning ON, all five thinking levels (low, medium, high, xhigh, max) and
 * its REAL context window. Nothing may strip them again.
 *
 * This module is the CC-local half of the shared guard. It only MERGES:
 *   - existing reasoning / compat / contextWindow / maxTokens values win and
 *     are never overwritten with weaker values;
 *   - missing pieces are filled from the provider's own model metadata
 *     (the `providerModels` map the caller passes in — e.g. the model_registry
 *     rows refreshed from each provider's API) — never an invented default;
 *   - unknown fields on the root, provider, or model entry survive untouched;
 *   - a model with no metadata anywhere keeps its entry byte-identical in the
 *     fields it already has and is REPORTED as a gap, never silently fixed
 *     with 128000.
 *
 * Pure functions, no fs, no network: callers read/write the file. The CLI
 * wrapper is scripts/ensure-reasoning.ts.
 */

export const REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Providers whose models own a different profile (embeddings / Codex runtime). */
export const REASONING_SKIP_PROVIDERS = new Set(['google', 'openai']);

/** A model entry as stored under models.providers.<p>.models[]. */
export interface OpenClawModelEntry {
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  compat?: {
    supportsReasoningEffort?: boolean;
    supportedReasoningEfforts?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/** Provider-published metadata for one model (from the CC model registry). */
export interface ProviderModelMeta {
  /** Real context window from the provider API, when it publishes one. */
  contextWindow?: number | null;
  maxTokens?: number | null;
}

export type ProviderMetaMap = Readonly<Record<string, ProviderModelMeta>>;

export interface ReasoningFix {
  provider: string;
  modelId: string;
  /** Fields that were missing and are now restored. */
  restored: string[];
}

export interface ReasoningGap {
  provider: string;
  modelId: string;
  missing: string[];
}

export interface EnsureReasoningResult {
  /** New config root (deep-copied merge; input never mutated). */
  config: Record<string, unknown>;
  fixes: ReasoningFix[];
  /** Models still missing fields after the merge (no metadata to restore from). */
  gaps: ReasoningGap[];
  /** True when `config` differs from the input in any ensured field. */
  changed: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepClone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * Merge reasoning + five levels + real context window into every model entry
 * under models.providers.*.models[]. Existing values always win; metadata
 * only fills holes. Unknown fields survive. Input is never mutated.
 */
export function ensureReasoningInConfig(
  input: Record<string, unknown>,
  providerMeta: ProviderMetaMap = {},
): EnsureReasoningResult {
  const config = deepClone(input);
  const fixes: ReasoningFix[] = [];
  const gaps: ReasoningGap[] = [];

  const models = config.models;
  if (!isRecord(models) || !isRecord(models.providers)) {
    return { config, fixes, gaps, changed: false };
  }
  const providers = models.providers as Record<string, unknown>;

  for (const [providerName, rawProvider] of Object.entries(providers)) {
    if (REASONING_SKIP_PROVIDERS.has(providerName)) continue;
    if (!isRecord(rawProvider) || !Array.isArray(rawProvider.models)) continue;

    for (const rawModel of rawProvider.models as unknown[]) {
      if (!isRecord(rawModel) || typeof rawModel.id !== 'string') continue;
      const model = rawModel as OpenClawModelEntry;
      const restored: string[] = [];

      if (model.reasoning !== true) {
        model.reasoning = true;
        restored.push('reasoning');
      }

      const compat = isRecord(model.compat) ? model.compat : {};
      const levels = Array.isArray(compat.supportedReasoningEfforts)
        ? compat.supportedReasoningEfforts.filter((v): v is string => typeof v === 'string')
        : [];
      const missingLevels = REASONING_LEVELS.filter((l) => !levels.includes(l));
      if (missingLevels.length > 0) {
        // Keep any extra levels the entry already declares; order the five first.
        const extras = levels.filter((l) => !(REASONING_LEVELS as readonly string[]).includes(l));
        compat.supportedReasoningEfforts = [...REASONING_LEVELS, ...extras];
        restored.push('supportedReasoningEfforts');
      }
      if (compat.supportsReasoningEffort !== true) {
        compat.supportsReasoningEffort = true;
        restored.push('supportsReasoningEffort');
      }
      model.compat = compat as OpenClawModelEntry['compat'];

      const meta = providerMeta[`${providerName}/${model.id}`] ?? providerMeta[model.id];
      if (!model.contextWindow && meta?.contextWindow) {
        model.contextWindow = meta.contextWindow;
        restored.push('contextWindow');
      }
      if (!model.maxTokens && meta?.maxTokens) {
        model.maxTokens = meta.maxTokens;
        restored.push('maxTokens');
      }

      if (restored.length > 0) fixes.push({ provider: providerName, modelId: model.id, restored });

      const missing: string[] = [];
      if (model.reasoning !== true) missing.push('reasoning');
      const after = (model.compat?.supportedReasoningEfforts ?? []) as string[];
      if (!REASONING_LEVELS.every((l) => after.includes(l))) missing.push('supportedReasoningEfforts');
      if (!model.contextWindow) missing.push('contextWindow');
      if (missing.length > 0) gaps.push({ provider: providerName, modelId: model.id, missing });
    }
  }

  return { config, fixes, gaps, changed: fixes.length > 0 };
}

/**
 * Read-only check: list every model entry missing reasoning, any of the five
 * levels, or a context window. Mirrors the ensure pass without mutating.
 */
export function checkReasoningGaps(config: Record<string, unknown>): ReasoningGap[] {
  return ensureReasoningInConfig(config).gaps;
}

/** Stable one-line-per-fix log lines for provisioning/update output. */
export function formatReasoningFixes(result: EnsureReasoningResult): string[] {
  const lines = result.fixes.map(
    (f) => `[ensure-reasoning] ${f.provider}/${f.modelId}: restored ${f.restored.join(', ')}`,
  );
  for (const g of result.gaps) {
    lines.push(`[ensure-reasoning] GAP ${g.provider}/${g.modelId}: still missing ${g.missing.join(', ')} (no provider metadata)`);
  }
  return lines;
}
