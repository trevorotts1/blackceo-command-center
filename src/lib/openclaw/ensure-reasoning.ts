/**
 * ensure-reasoning — reasoning-level guard for OpenClaw model config (G1/G2).
 *
 * Standing rule (Trevor, 2026-12-13): EVERY model entry carries reasoning ON,
 * all five thinking levels (low, medium, high, xhigh, max), its REAL context
 * window and maxTokens. Nothing may strip them again. The only exemption is
 * per-model: known embedding models (id contains "embedding", or an
 * embeddings API endpoint) — chat models of ANY provider, openai/google
 * included, are never exempt (G1CC QC 2026-12-13: provider-level skip of
 * openai/google reported green over stripped gpt-5.6 chat entries).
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

/** Chat models of every provider must carry reasoning (QC fix: no provider skip). */
export const REASONING_SKIP_PROVIDERS = new Set<string>();

/**
 * Per-model exemption: ONLY known embedding entries skip the reasoning guard.
 * Cohort: id contains "embedding" (gemini-embedding-*, text-embedding-3-*,
 * embedding-001), a name containing "embedding", or an embeddings endpoint.
 */
export function isEmbeddingEntry(model: OpenClawModelEntry, provider?: unknown): boolean {
  const id = (model.id ?? '').toLowerCase();
  const name = typeof model.name === 'string' ? model.name.toLowerCase() : '';
  if (id.includes('embedding') || name.includes('embedding')) return true;
  const hinted = [model.api, model.endpoint, model.type,
    isRecord(provider) ? (provider as Record<string, unknown>).api : undefined];
  return hinted.some((v) => typeof v === 'string' && /embeddings?\b/i.test(v));
}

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
      if (isEmbeddingEntry(model, rawProvider)) continue;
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
      if (!model.compat?.supportsReasoningEffort) missing.push('supportsReasoningEffort');
      if (!model.contextWindow) missing.push('contextWindow');
      if (!model.maxTokens) missing.push('maxTokens');
      if (missing.length > 0) gaps.push({ provider: providerName, modelId: model.id, missing });
    }
  }

  return { config, fixes, gaps, changed: fixes.length > 0 };
}

/**
 * Pre-merge gaps of `config` AS STORED (never a post-merge re-read): every
 * field the ensure pass would have to restore or cannot fill. Identical to
 * checkReasoningGaps today because the ensure pass restores reasoning/levels
 * unconditionally — anything it cannot restore (contextWindow/maxTokens with
 * no metadata) or would change is what the stored file lacks. Verify mode
 * FAILS on this list: a stored entry missing any of it fails even though the
 * in-memory merge could paper over reasoning/levels (G1CC QC defect 3).
 */
export function preMergeGaps(
  config: Record<string, unknown>,
  merge?: EnsureReasoningResult,
): ReasoningGap[] {
  const probe = merge ?? ensureReasoningInConfig(config);
  const byKey = new Map(probe.fixes.map((f) => [`${f.provider}/${f.modelId}`, f.restored]));
  const gaps = probe.gaps.map((g) => ({
    ...g,
    missing: [...new Set([...(byKey.get(`${g.provider}/${g.modelId}`) ?? []), ...g.missing])],
  }));
  for (const f of probe.fixes) {
    const key = `${f.provider}/${f.modelId}`;
    if (!gaps.some((g) => `${g.provider}/${g.modelId}` === key)) {
      gaps.push({ provider: f.provider, modelId: f.modelId, missing: [...f.restored] });
    }
  }
  return gaps;
}

/**
 * Read-only check of the config AS STORED: entries missing reasoning, any of
 * the five levels, contextWindow or maxTokens (pre-merge view — see
 * preMergeGaps). A stripped stored config FAILS here even though the ensure
 * pass could restore reasoning/levels in memory.
 */
export function checkReasoningGaps(config: Record<string, unknown>): ReasoningGap[] {
  return preMergeGaps(config);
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
