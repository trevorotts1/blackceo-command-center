/**
 * SOP / Task Embedding Utilities — Provider-Flexible Module
 *
 * This module serves TWO consumers:
 *
 * 1. department-router.ts (intelligent routing):
 *    - getEmbeddingApiKey()     — key or null (first available across providers)
 *    - fetchEmbeddings(texts[]) — batch embed up to 100 texts → EmbeddingResult[]
 *    - cosineSimilarity(a, b)   — pure math util (accepts any ArrayLike<number>)
 *    - EmbeddingVector          — type alias for number[]
 *
 * 2. sops.ts / SOP routes / backfill script (semantic SOP search + storage):
 *    - isEmbeddingAvailable()   — boolean, true when any embedding provider key present
 *    - resolveEmbeddingProvider() — picks provider (openai | google | none)
 *    - buildSOPEmbedText(sop)   — build canonical embed text for a SOP
 *    - fetchEmbedding(text)     — single text → Float32Array (1536 or 3072 dims)
 *    - float32ToBuffer(arr)     — serialize for SQLite BLOB storage
 *    - bufferToFloat32(buf)     — deserialize from SQLite BLOB
 *    - storeEmbeddingForSOP(sop) — compute + persist embedding (fire-and-forget)
 *    - rankSOPsBySemantic(query) — bulk cosine ranking over sop_embeddings table
 *    - getStoredEmbedding(id)   — retrieve stored embedding for a SOP
 *    - countStaleGoogleEmbeddings() — count rows computed with a retired Google model
 *    - EMBEDDING_MODEL          — active model name (reflects resolved provider)
 *    - EMBEDDING_DIMS           — active dimension count (reflects resolved provider)
 *    - PINNED_GOOGLE_MODEL      — the ONE canonical Google embedding model (gemini-embedding-2)
 *    - PINNED_GOOGLE_DIMS       — the canonical output dim (3072)
 *
 * PROVIDER CONTRACT — SOP_EMBEDDING_PROVIDER=google is the SINGLE CONTRACT.
 *   It must be set in .env.local. OpenAI is an EXPLICIT OPTIONAL FALLBACK only —
 *   it must never be auto-selected when a Google key is present. The QC cross-store
 *   validate gate (qc-cc.sh section 12) enforces this at every deploy.
 *
 * PROVIDER RESOLUTION ORDER (configurable via SOP_EMBEDDING_PROVIDER env):
 *   1. SOP_EMBEDDING_PROVIDER=google  → force Google (gemini-embedding-2 @3072-dim) [CONTRACT]
 *   2. SOP_EMBEDDING_PROVIDER=openai  → force OpenAI (text-embedding-3-small, 1536-dim) [EXPLICIT OPTIONAL FALLBACK]
 *   2b. SOP_EMBEDDING_PROVIDER=ollama → local Ollama (embeddinggemma-2:740m @768 by default) [EXPLICIT OPT-IN,
 *       free, no key]. Never auto-detected. SOP_EMBEDDING_OLLAMA_URL (default http://127.0.0.1:11434),
 *       SOP_EMBEDDING_MODEL, SOP_EMBEDDING_DIMS override. department-router and the context-pack
 *       skill match rank semantically in this mode too (isEmbeddingAvailable + fetchEmbeddings,
 *       with localEmbedText's embeddinggemma prefixes); Ollama down → their keyword path.
 *   3. SOP_EMBEDDING_PROVIDER absent → auto-detect:
 *        Google key present       → google (gemini-embedding-2) [PRIMARY]
 *        ELSE OPENAI_API_KEY present → openai [OPTIONAL FALLBACK]
 *        ELSE                     → none (keyword fallback)
 *
 * PINNED GOOGLE MODEL — gemini-embedding-2 (GA as of 2025; output_dimensionality=3072):
 *   POST https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent?key=<KEY>
 *   Body: { "content": { "parts": [{ "text": "<text>" }] },
 *           "output_dimensionality": 3072 }
 *   Response: { "embedding": { "values": [...3072 floats...] } }
 *   ⚠️  HARD SHUTDOWN: gemini-embedding-001 retires 2026-07-14. Any stored vectors
 *   computed with that model are STALE and must be re-embedded with gemini-embedding-2
 *   before the shutdown. Use countStaleGoogleEmbeddings() to detect them; run the
 *   backfill script with a Google key to recompute. The PRD 1.8c migration guard in
 *   rankSOPsBySemantic() refuses to cross-compare retired-model vectors against
 *   gemini-embedding-2 query vectors (different model → different vector space, even
 *   at the same dimensionality; silent corrupt similarity must not happen).
 *
 * DIMENSION CONSISTENCY GUARD:
 *   Each row in sop_embeddings stores embedding_model + embedding_dims.
 *   rankSOPsBySemantic() reads the active model (both name AND dims) and skips rows
 *   whose model != active provider model (prevents cross-model cosine comparisons).
 *   When no rows match the active model, falls back to keyword mode with a LOUD
 *   warning — never silently returns garbage cosine scores.
 *
 * ENV REQUIREMENTS:
 *   OPENAI_API_KEY            — enables OpenAI embeddings (text-embedding-3-small, 1536-dim)
 *   GOOGLE_API_KEY            — enables Google embeddings (gemini-embedding-2, 3072-dim)
 *   GOOGLE_AI_STUDIO_API_KEY  — alternate Google key name
 *   GEMINI_API_KEY            — alternate Google key name
 *   SOP_EMBEDDING_PROVIDER    — PINNED to "google" (single contract); "openai" is explicit optional fallback only
 *   When absent: auto-detect selects Google first, OpenAI as optional fallback, then keyword-only.
 */

import { createHash } from 'node:crypto';
import { queryAll, queryOne, run, getDb } from '@/lib/db';
import type { SOP } from '@/lib/sops';
import { departmentGroupOf } from '@/lib/routing/departments.config';
import { envReferenceName, hydrateEnvVarsFromOpenClaw } from '@/lib/studio/provider-discovery';

// ---------------------------------------------------------------------------
// Provider types + constants
// ---------------------------------------------------------------------------

export type EmbeddingProviderName = 'openai' | 'google' | 'ollama' | 'none';

export interface EmbeddingProvider {
  name: EmbeddingProviderName;
  apiKey: string | null;
  model: string;
  dims: number;
  /** ollama only — the local Ollama server. */
  baseUrl?: string;
}

/** OpenAI provider constants */
const OPENAI_MODEL = 'text-embedding-3-small';
const OPENAI_DIMS = 1536;

/**
 * Google Gemini — PINNED to GA model gemini-embedding-2 (PRD 1.8c).
 *
 * Rationale: gemini-embedding-001 HARD SHUTDOWN 2026-07-14. This is the ONE
 * canonical constant for Google embeddings in this codebase. Any stored row
 * with embedding_model != GOOGLE_MODEL is stale and must be re-embedded.
 *
 * output_dimensionality=3072 is passed explicitly on every API call so the
 * dimension is deterministic regardless of model defaults.
 */
export const PINNED_GOOGLE_MODEL = 'gemini-embedding-2';
export const PINNED_GOOGLE_DIMS = 3072;

/** @internal — use PINNED_GOOGLE_MODEL / PINNED_GOOGLE_DIMS externally */
const GOOGLE_MODEL = PINNED_GOOGLE_MODEL;
const GOOGLE_DIMS = PINNED_GOOGLE_DIMS;
const GOOGLE_OUTPUT_DIMENSIONALITY = 3072; // passed to API explicitly

/** The retired model slug — used ONLY to detect stale rows in the DB. */
const GOOGLE_RETIRED_MODEL = 'gemini-embedding-001';

const GOOGLE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Local Ollama defaults (SOP_EMBEDDING_PROVIDER=ollama opt-in). */
export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';
export const OLLAMA_DEFAULT_MODEL = 'embeddinggemma-2:740m';
export const OLLAMA_DEFAULT_DIMS = 768;

/** Maximum batch size for OpenAI /v1/embeddings. */
const BATCH_LIMIT = 100;

/**
 * Google free-tier quota pacing:
 *   - GOOGLE_EMBED_DELAY_MS  between sequential calls (default 250ms)
 *   - GOOGLE_EMBED_MAX_RETRIES  on 429 before giving up on a call
 *   - GOOGLE_EMBED_BACKOFF_MS  initial backoff on 429 (doubles each retry)
 */
const GOOGLE_EMBED_DELAY_MS = 250;
const GOOGLE_EMBED_MAX_RETRIES = 3;
const GOOGLE_EMBED_BACKOFF_MS = 1000;

// ---------------------------------------------------------------------------
// Types (used by department-router.ts)
// ---------------------------------------------------------------------------

export type EmbeddingVector = number[];

export interface EmbeddingResult {
  index: number;
  embedding: EmbeddingVector;
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

/**
 * Resolve which embedding provider to use.
 *
 * Priority:
 *   1. SOP_EMBEDDING_PROVIDER env override (forces openai or google)
 *   2. Auto-detect: OPENAI_API_KEY → openai
 *   3. Auto-detect: Google key (any of GOOGLE_API_KEY / GOOGLE_AI_STUDIO_API_KEY
 *      / GEMINI_API_KEY) → google
 *   4. No key → none (keyword fallback, no error)
 *
 * This function is cheap (env reads only, no I/O). Safe to call per-request.
 */
export function resolveEmbeddingProvider(): EmbeddingProvider {
  const override = process.env.SOP_EMBEDDING_PROVIDER?.toLowerCase().trim();

  // ── Forced override ────────────────────────────────────────────────────────
  // CONTRACT: SOP_EMBEDDING_PROVIDER=google is the pinned single contract.
  // google is checked first so the contract path is unambiguous.
  if (override === 'google') {
    const key = resolveGoogleKey();
    return { name: 'google', apiKey: key, model: GOOGLE_MODEL, dims: GOOGLE_DIMS };
  }
  // EXPLICIT OPTIONAL FALLBACK: openai is only reached when operator explicitly
  // sets SOP_EMBEDDING_PROVIDER=openai. Never auto-selected when Google key present.
  if (override === 'openai') {
    const key = process.env.OPENAI_API_KEY?.trim() || null;
    return { name: 'openai', apiKey: key, model: OPENAI_MODEL, dims: OPENAI_DIMS };
  }
  // EXPLICIT OPT-IN: local Ollama. No key; never auto-selected.
  if (override === 'ollama') {
    return {
      name: 'ollama',
      apiKey: null,
      model: process.env.SOP_EMBEDDING_MODEL?.trim() || OLLAMA_DEFAULT_MODEL,
      dims: Number(process.env.SOP_EMBEDDING_DIMS) || OLLAMA_DEFAULT_DIMS,
      baseUrl: (process.env.SOP_EMBEDDING_OLLAMA_URL?.trim() || OLLAMA_DEFAULT_URL).replace(/\/+$/, ''),
    };
  }

  // ── Auto-detect (no SOP_EMBEDDING_PROVIDER set) ────────────────────────────
  // PRIMARY: Google (gemini-embedding-2 @3072-dim) — the pinned single contract.
  // In production SOP_EMBEDDING_PROVIDER=google is always set; this path is a
  // safety net only.
  const googleKey = resolveGoogleKey();
  if (googleKey) {
    return { name: 'google', apiKey: googleKey, model: GOOGLE_MODEL, dims: GOOGLE_DIMS };
  }

  // OPTIONAL FALLBACK: OpenAI — only reached when no Google key is present.
  // This is an explicit optional fallback, not the default path.
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (openaiKey && openaiKey.length > 10 && !envReferenceName(openaiKey)) {
    return { name: 'openai', apiKey: openaiKey, model: OPENAI_MODEL, dims: OPENAI_DIMS };
  }

  // 3. No key → keyword-only fallback
  return { name: 'none', apiKey: null, model: '', dims: 0 };
}

/**
 * Pure decision: which provider built the rows already stored? Returns that
 * provider only when its key is present, so a box whose rows are on one provider
 * does not flip to another just because a second key also exists. null = no
 * opinion (no rows, unknown model, or that provider's key is missing).
 */
export function providerForExistingRows(
  rows: Array<{ embedding_model: string; cnt: number }>,
  hasGoogleKey: boolean,
  hasOpenaiKey: boolean,
): 'google' | 'openai' | null {
  const sum = (pred: (m: string) => boolean) =>
    rows.filter((r) => pred(r.embedding_model ?? '')).reduce((n, r) => n + r.cnt, 0);
  const google = hasGoogleKey ? sum((m) => m.startsWith('gemini-')) : 0;
  const openai = hasOpenaiKey ? sum((m) => m.startsWith('text-embedding-3')) : 0;
  if (google === 0 && openai === 0) return null;
  return google >= openai ? 'google' : 'openai';
}

/**
 * Backfill key resolution: process env first, then the OpenClaw stores the
 * onboarding updater reads (~/.openclaw/secrets/.env, .env, openclaw.json
 * env.vars). Never overwrites, never prints a value; returns hydrated names.
 */
export function hydrateEmbeddingKeys(): string[] {
  try {
    return hydrateEnvVarsFromOpenClaw([
      'GOOGLE_API_KEY', 'GOOGLE_AI_STUDIO_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY',
    ]);
  } catch { return []; }
}

/**
 * Delete vectors of a non-active model ONLY for SOPs that no longer exist
 * (orphans). Every live SOP's vector is replaced in place by the backfill's
 * upsert, so a live SOP is never left without a vector. Call only after a
 * run that embedded everything it set out to.
 */
export function purgeOrphanedStaleModelRows(activeModel: string, liveKeys: string[]): number {
  const live = new Set(liveKeys);
  const stale = queryAll<{ sop_id: string }>(
    'SELECT sop_id FROM sop_embeddings WHERE embedding_model != ?', [activeModel]);
  const orphans = stale.filter((r) => !live.has(r.sop_id));
  for (const r of orphans) run('DELETE FROM sop_embeddings WHERE sop_id = ? AND embedding_model != ?', [r.sop_id, activeModel]);
  return orphans.length;
}

/**
 * Return the first present Google API key, or null.
 * Checks GOOGLE_API_KEY, GOOGLE_AI_STUDIO_API_KEY, GEMINI_API_KEY in that order.
 * Each key must be non-trivially long (> 10 chars) to count as set.
 */
export function resolveGoogleKey(): string | null {
  const candidates = [
    process.env.GOOGLE_API_KEY,
    process.env.GOOGLE_AI_STUDIO_API_KEY,
    process.env.GEMINI_API_KEY,
  ];
  for (const k of candidates) {
    if (k && k.trim().length > 10 && !envReferenceName(k)) return k.trim();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Legacy key / availability helpers (preserved for department-router.ts + sops.ts)
// ---------------------------------------------------------------------------

/**
 * Return the first available embedding API key or null.
 * Used by department-router.ts to decide whether to run semantic routing.
 *
 * Returns the OpenAI key if present, otherwise the first Google key.
 * The check is cheap — no I/O, env-var reads only.
 */
export function getEmbeddingApiKey(): string | null {
  const provider = resolveEmbeddingProvider();
  return provider.name !== 'none' ? provider.apiKey : null;
}

/** A provider can embed: a keyed provider with its key, or local Ollama (no key). */
function providerReady(p: EmbeddingProvider): boolean {
  return p.name === 'ollama' || (p.name !== 'none' && Boolean(p.apiKey));
}

/**
 * True when an embedding provider is usable (a key is set, or local Ollama is opted in).
 * Used by sops.ts / SOP routes to decide whether semantic search is active.
 */
export function isEmbeddingAvailable(): boolean {
  return providerReady(resolveEmbeddingProvider());
}

// ---------------------------------------------------------------------------
// Convenience constants (reflect resolved provider — for callers that need a
// single value, e.g. the backfill script's display output).
// These are DYNAMIC properties of the resolved provider, not hardcoded.
// ---------------------------------------------------------------------------

/**
 * The active embedding model name. Reflects resolveEmbeddingProvider().
 * Exported as a runtime value (not a const) because it depends on env.
 *
 * NOTE: Callers that store per-row model info should use
 * resolveEmbeddingProvider().model directly rather than this export.
 * This is kept for backfill script compatibility.
 */
export const EMBEDDING_MODEL: string = (() => {
  try {
    return resolveEmbeddingProvider().model || OPENAI_MODEL;
  } catch {
    return OPENAI_MODEL;
  }
})();

/**
 * The active embedding dimension count. Reflects resolveEmbeddingProvider().
 * See note on EMBEDDING_MODEL above.
 */
export const EMBEDDING_DIMS: number = (() => {
  try {
    const p = resolveEmbeddingProvider();
    return p.dims > 0 ? p.dims : OPENAI_DIMS;
  } catch {
    return OPENAI_DIMS;
  }
})();

// ---------------------------------------------------------------------------
// R8-SYNC (WF-08) — ten-department grouping + layout-free row identity
// ---------------------------------------------------------------------------

/**
 * The ten-department group for a stored `sops.department` identity.
 *
 * The consolidation moves a role from `departments/<specialty>/…` to
 * `departments/<department>/<specialty>/…`, so the stored value may be either
 * a specialty (`presentations`) or a department id (`creative-media`); both
 * resolve to the same group. `null` means a client-created identity whose home
 * department is not one of the ten — never guessed into a group (the same
 * "custom is never force-filed" rule the workspace sync follows).
 */
export function sopDepartmentGroup(department: string | null | undefined): string | null {
  const value = typeof department === 'string' ? department.trim() : '';
  return value ? departmentGroupOf(value) : null;
}

/**
 * The stable `sop_embeddings` row identifier: always the `sops.id`, verbatim —
 * never a disk path, department, slug or group. The same SOP therefore keeps
 * the same vector row across the old and migrated layouts, and the backfill
 * can only ever update the row it already owns.
 */
export function sopEmbeddingRowKey(sop: { id: string }): string {
  const id = typeof sop?.id === 'string' ? sop.id : '';
  if (!id.trim()) throw new Error('sopEmbeddingRowKey: a non-empty sop id is required');
  return id;
}

// ---------------------------------------------------------------------------
// SOP embed-text construction
// ---------------------------------------------------------------------------

/**
 * Build the canonical text to embed for a SOP — title + description + keywords
 * + first 8 step names. Deliberately short to stay within one token budget.
 */
export function buildSOPEmbedText(sop: Pick<SOP, 'name' | 'task_keywords' | 'steps' | 'description'>): string {
  const parts: string[] = [sop.name];

  if (sop.description) {
    parts.push(sop.description);
  }

  if (sop.task_keywords) {
    parts.push(sop.task_keywords);
  }

  try {
    const steps = typeof sop.steps === 'string' ? JSON.parse(sop.steps) : sop.steps;
    if (Array.isArray(steps)) {
      const stepNames = steps
        .slice(0, 8)
        .map((s: { name?: string }) => s?.name)
        .filter(Boolean);
      if (stepNames.length > 0) {
        parts.push(stepNames.join('; '));
      }
    }
  } catch {
    // ignore malformed steps
  }

  return parts.join(' | ');
}

// SQLite datetime('now') writes space-separated UTC; app writers use ISO-8601
// with Z. Date.parse treats the space form as LOCAL time, which shifted the
// unstamped-row verdict by the box timezone offset. Parse space form as UTC
// (ROW E5 / PR #994; main's checkSOPEmbeddingStaleness uses this too).
function parseUtcMs(value: string | null | undefined): number {
  const s = (value ?? '').trim();
  if (!s) return Number.NaN;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(s);
  return Date.parse(m ? `${m[1]}T${m[2]}Z` : s);
}

/**
 * DEC8 WS14-b (order row E5): the sha256 of the exact text a vector was made
 * from. Stored on the sop_embeddings row (migration 191) so a later run can
 * tell "this vector still matches its procedure" from "the procedure was
 * edited after the vector was made" WITHOUT trusting timestamps alone (a
 * department move, WS6/migration 188, changes `department` and must NOT count
 * as a content change — the embedded text never contains it).
 */
export function sopEmbedTextSha(sop: Pick<SOP, 'name' | 'task_keywords' | 'steps' | 'description'>): string {
  return createHash('sha256').update(buildSOPEmbedText(sop), 'utf8').digest('hex');
}

// ROW E5 (PR #994) name for the same hash — kept as an alias so both
// call-site spellings resolve to one implementation.
export const computeSOPContentSha = sopEmbedTextSha;

export interface SOPStaleReport {
  /** Live procedures with no vector at all. */
  missing: number;
  /** Vectors on a model other than the active one. */
  wrongModel: number;
  /**
   * Vectors on the active MODEL but a different WIDTH (Z28 B2). Garbage or
   * truncated rows, `SOP_EMBEDDING_DIMS` changes, or a model that was re-pinned
   * to a different output_dimensionality. rankSOPsBySemantic matches model AND
   * dims, so these rows are otherwise invisible to search forever.
   */
  wrongDims: number;
  /** Vectors whose stored content_sha differs from today's embed text. */
  contentChanged: number;
  /** Vectors with no content_sha, on a procedure NOT edited after the vector was made (safe to stamp). */
  unverifiedSafe: number;
  /** Vectors with no content_sha, on a procedure edited after the vector was made (cannot be proven). */
  unverifiedDirty: number;
  /** missing + wrongModel + wrongDims + contentChanged + unverifiedDirty — the rows a run must re-embed. */
  needsEmbed: number;
  /** Ids of the rows that need an embed, so a run touches exactly those. */
  needsEmbedIds: string[];
  /** Ids whose empty content_sha can be stamped without re-embedding. */
  stampIds: string[];
  activeModel: string;
  tablePresent: boolean;
}

/**
 * Every live procedure's vector, checked against the active provider model and
 * dimensions and against today's embed text. Read-only; never embeds and never
 * writes.
 *
 * A procedure edited on Dec 7-8 after a Nov-13 vector is found by `content_sha`
 * (exact), not by comparing `updated_at` > `embedded_at` — that comparison is
 * the fallback ONLY for rows this migration has not stamped yet, and it is
 * deliberately conservative: such a row is reported `unverifiedDirty` (needs a
 * re-embed) rather than assumed clean.
 */
export function checkSOPEmbeddingStaleness(): SOPStaleReport {
  const provider = resolveEmbeddingProvider();
  const empty: SOPStaleReport = {
    missing: 0, wrongModel: 0, wrongDims: 0, contentChanged: 0, unverifiedSafe: 0, unverifiedDirty: 0,
    needsEmbed: 0, needsEmbedIds: [], stampIds: [], activeModel: provider.model, tablePresent: false,
  };
  const db = getDb();
  const hasTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sop_embeddings'")
    .get();
  if (!hasTable) return empty;
  empty.tablePresent = true;

  const hasSha = (db.prepare('PRAGMA table_info(sop_embeddings)').all() as { name: string }[])
    .some((c) => c.name === 'content_sha');

  const live = queryAll<SOP>(
    `SELECT id, name, description, task_keywords, steps, created_at, updated_at
       FROM sops WHERE deleted_at IS NULL`,
    []
  );
  const byId = new Map<string, { embedding_model: string; embedding_dims: number | null; content_sha: string | null; embedded_at: string }>();
  for (const r of queryAll<{ sop_id: string; embedding_model: string; embedding_dims: number | null; content_sha: string | null; embedded_at: string }>(
    `SELECT sop_id, embedding_model, embedding_dims, ${hasSha ? 'content_sha' : 'NULL AS content_sha'}, embedded_at FROM sop_embeddings`,
    []
  )) {
    byId.set(r.sop_id, r);
  }

  const report = empty;
  for (const sop of live) {
    const id = sopEmbeddingRowKey(sop);
    const row = byId.get(id);
    if (!row) {
      report.missing++;
      report.needsEmbedIds.push(id);
      continue;
    }
    if (provider.name !== 'none' && row.embedding_model !== provider.model) {
      report.wrongModel++;
      report.needsEmbedIds.push(id);
      continue;
    }
    if (provider.name !== 'none' && provider.dims > 0
        && row.embedding_dims != null && row.embedding_dims !== provider.dims) {
      // Z28 B2: right model name, wrong width. rankSOPsBySemantic requires
      // model AND dims to match, so this row is dead weight to semantic search
      // while every model-only count says the procedure is covered.
      report.wrongDims++;
      report.needsEmbedIds.push(id);
      continue;
    }
    if (!hasSha || !row.content_sha) {
      // No recorded hash: prove it by timestamp. `updated_at` is maintained by
      // every real edit path (PATCH /api/sops/[id] sets it); a procedure not
      // edited since the vector was made still has today's text.
      const updated = parseUtcMs(sop.updated_at ?? sop.created_at);
      const embedded = parseUtcMs(row.embedded_at);
      if (Number.isFinite(updated) && Number.isFinite(embedded) && updated <= embedded) {
        report.unverifiedSafe++;
        report.stampIds.push(id);
      } else {
        report.unverifiedDirty++;
        report.needsEmbedIds.push(id);
      }
      continue;
    }
    if (row.content_sha !== sopEmbedTextSha(sop)) {
      report.contentChanged++;
      report.needsEmbedIds.push(id);
    }
  }
  report.needsEmbed = report.needsEmbedIds.length;
  return report;
}
// ---------------------------------------------------------------------------
// OpenAI API calls
// ---------------------------------------------------------------------------

/**
 * Fetch a SINGLE text embedding from OpenAI.
 * Returns Float32Array (1536 dims). Throws on error.
 */
async function fetchEmbeddingOpenAI(text: string, apiKey: string): Promise<Float32Array> {
  // TICKET 4a: this single-text call is the one on the hot dispatch path
  // (rankSOPsBySemantic → resolveSopForTask → autoDispatchTask) and previously
  // had no bound at all — unlike its own batched sibling (fetchEmbeddingsOpenAI,
  // below) and the Google single-text equivalent (fetchEmbeddingGoogle), both of
  // which already pass an AbortSignal.timeout. A stalled OpenAI response here
  // hung forever: the caller's try/catch (rankSOPsBySemantic) only catches a
  // throw, never an unsettled promise, so nothing downstream (including the
  // outer catch in autoDispatchTask) ever saw it. Matches the confirmed
  // "resolution log line, then nothing" dispatch-silent-stall symptom.
  const resp = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      input: text,
      encoding_format: 'float',
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`OpenAI embeddings API error ${resp.status}: ${body}`);
  }

  const json = (await resp.json()) as { data: [{ embedding: number[] }] };
  const floats = json.data[0].embedding;
  return new Float32Array(floats);
}

/**
 * Fetch embeddings for an ARRAY of texts in one batched OpenAI API call.
 * Returns EmbeddingResult[] in the SAME ORDER as `texts`.
 * Throws on error so callers can fall back to keyword scoring.
 */
async function fetchEmbeddingsOpenAI(texts: string[], apiKey: string): Promise<EmbeddingResult[]> {
  if (texts.length === 0) return [];
  if (texts.length > BATCH_LIMIT) {
    throw new Error(`fetchEmbeddings: batch limit is ${BATCH_LIMIT}, got ${texts.length}`);
  }

  const truncated = texts.map((t) => (t.length > 8_000 ? t.slice(0, 8_000) : t));

  const response = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      input: truncated,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`OpenAI embeddings API error ${response.status}: ${body.slice(0, 200)}`);
  }

  const json = (await response.json()) as {
    data: Array<{ index: number; embedding: EmbeddingVector }>;
  };

  if (!Array.isArray(json.data)) {
    throw new Error('Unexpected OpenAI embeddings response shape');
  }

  return json.data
    .map((d) => ({ index: d.index, embedding: d.embedding }))
    .sort((a, b) => a.index - b.index);
}

// ---------------------------------------------------------------------------
// Google Gemini embedContent API calls
// ---------------------------------------------------------------------------

/**
 * Sleep for ms milliseconds. Used for quota pacing.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch a SINGLE text embedding from Google Gemini (gemini-embedding-2).
 *
 * API shape (PRD 1.8c — GA model, output_dimensionality explicit):
 *   POST https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent?key=<KEY>
 *   Body: { "content": { "parts": [{ "text": "<text>" }] },
 *           "output_dimensionality": 3072 }
 *   Response: { "embedding": { "values": [...3072 floats...] } }
 *
 * output_dimensionality is always passed explicitly so the dimension is
 * deterministic and does not depend on model-version defaults.
 *
 * Retries on 429 (quota) with exponential backoff. After max retries, throws
 * with a "quota exceeded" message so the caller can fall back to keyword search.
 */
async function fetchEmbeddingGoogle(text: string, apiKey: string): Promise<Float32Array> {
  const url = `${GOOGLE_API_BASE}/${GOOGLE_MODEL}:embedContent?key=${encodeURIComponent(apiKey)}`;
  const body = JSON.stringify({
    content: { parts: [{ text: text }] },
    output_dimensionality: GOOGLE_OUTPUT_DIMENSIONALITY,
  });

  let backoffMs = GOOGLE_EMBED_BACKOFF_MS;
  for (let attempt = 0; attempt <= GOOGLE_EMBED_MAX_RETRIES; attempt++) {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(15_000),
    });

    if (resp.status === 429) {
      if (attempt >= GOOGLE_EMBED_MAX_RETRIES) {
        throw new Error(
          `Google embeddings quota exceeded (429) after ${GOOGLE_EMBED_MAX_RETRIES} retries — ` +
          `falling back to keyword search. Re-run the backfill later.`
        );
      }
      console.warn(
        `[sop-embeddings] Google 429 on attempt ${attempt + 1}/${GOOGLE_EMBED_MAX_RETRIES + 1} — ` +
        `backing off ${backoffMs}ms`
      );
      await sleep(backoffMs);
      backoffMs *= 2;
      continue;
    }

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`Google embeddings API error ${resp.status}: ${errBody.slice(0, 200)}`);
    }

    const json = (await resp.json()) as { embedding?: { values?: number[] } };
    const values = json?.embedding?.values;
    if (!Array.isArray(values) || values.length === 0) {
      throw new Error('Unexpected Google embedContent response shape');
    }
    return new Float32Array(values);
  }

  // Should not reach here, but TypeScript requires it.
  throw new Error('Google embedding: unexpected loop exit');
}

/**
 * Fetch embeddings for an ARRAY of texts using Google Gemini (gemini-embedding-2).
 *
 * Google's embedContent API is ONE-TEXT-PER-CALL (no batch endpoint).
 * We process sequentially with pacing (GOOGLE_EMBED_DELAY_MS between calls)
 * to respect the free-tier quota. On sustained 429, we stop and return partial
 * results so the caller can fall back to keyword scoring for remaining items.
 *
 * Returns EmbeddingResult[] in the SAME ORDER as `texts`.
 * If a 429 quota error is hit, throws after the first occurrence so the batch
 * caller (fetchEmbeddings) can fall back cleanly.
 */
async function fetchEmbeddingsGoogle(texts: string[], apiKey: string): Promise<EmbeddingResult[]> {
  if (texts.length === 0) return [];

  const results: EmbeddingResult[] = [];

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i].length > 8_000 ? texts[i].slice(0, 8_000) : texts[i];
    const vec = await fetchEmbeddingGoogle(text, apiKey);
    results.push({ index: i, embedding: Array.from(vec) });

    // Pace sequential calls to stay within free-tier quota limits.
    // Skip delay after the last item.
    if (i < texts.length - 1) {
      await sleep(GOOGLE_EMBED_DELAY_MS);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Local Ollama /api/embed
// ---------------------------------------------------------------------------

/**
 * Fetch a SINGLE text embedding from a local Ollama server.
 * POST {baseUrl}/api/embed { model, input } → { embeddings: [[...]] }.
 * Refuses a vector whose length is not provider.dims (never store a wrong-dim row).
 */
async function fetchEmbeddingOllama(text: string, provider: EmbeddingProvider): Promise<Float32Array> {
  const resp = await fetch(`${provider.baseUrl}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: provider.model, input: text.length > 8_000 ? text.slice(0, 8_000) : text }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(`Ollama embeddings API error ${resp.status}: ${errBody.slice(0, 200)}`);
  }
  const json = (await resp.json()) as { embeddings?: number[][] };
  const values = json?.embeddings?.[0];
  if (!Array.isArray(values) || values.length !== provider.dims) {
    throw new Error(
      `Ollama ${provider.model} returned a ${Array.isArray(values) ? values.length : 0}-dim vector, ` +
      `expected ${provider.dims} — refusing it`
    );
  }
  return new Float32Array(values);
}

/**
 * Model-card task prefix for the IN-MEMORY matchers (department router, skill
 * matcher) on a local-mode box: SOP_EMBEDDING_PROVIDER=ollama with an
 * embeddinggemma model (e.g. embeddinggemma-2:740m) gets
 * "task: search result | query: " for the task text and "title: none | text: "
 * for the corpus text — the same prefixes onboarding's
 * shared-utils/embedding_engine._ollama_embed applies. Every other provider or
 * model gets `text` back unchanged, so Gemini/OpenAI boxes send identical bytes.
 * Not used for the stored SOP index (its rows were embedded raw).
 */
export function localEmbedText(text: string, kind: 'query' | 'document', provider?: EmbeddingProvider): string {
  const p = provider ?? resolveEmbeddingProvider();
  if (p.name !== 'ollama' || !p.model.toLowerCase().includes('embeddinggemma')) return text;
  return kind === 'query' ? `task: search result | query: ${text}` : `title: none | text: ${text}`;
}

// ---------------------------------------------------------------------------
// Public API: fetchEmbedding / fetchEmbeddings (provider-agnostic)
// ---------------------------------------------------------------------------

/**
 * Fetch a SINGLE text embedding using the resolved provider.
 * Returns Float32Array (1536 dims for OpenAI, 3072 dims for Google).
 * Throws on error or when no provider is configured.
 *
 * Used by: storeEmbeddingForSOP, rankSOPsBySemantic, backfill script.
 */
export async function fetchEmbedding(text: string): Promise<Float32Array> {
  const provider = resolveEmbeddingProvider();
  if (provider.name === 'ollama') {
    return fetchEmbeddingOllama(text, provider);
  }
  if (provider.name === 'none' || !provider.apiKey) {
    throw new Error('No embedding provider configured (no OPENAI_API_KEY or Google key found)');
  }
  if (provider.name === 'google') {
    return fetchEmbeddingGoogle(text, provider.apiKey);
  }
  // Default: openai
  return fetchEmbeddingOpenAI(text, provider.apiKey);
}

/**
 * Fetch embeddings for an ARRAY of texts.
 * Returns EmbeddingResult[] in the SAME ORDER as `texts`.
 * Throws on error so callers can fall back to keyword scoring.
 *
 * OpenAI: one batched API call (up to BATCH_LIMIT texts).
 * Google: sequential calls with pacing (free-tier quota compliance).
 *
 * Used by: department-router.ts (semantic routing).
 */
export async function fetchEmbeddings(texts: string[]): Promise<EmbeddingResult[]> {
  return fetchEmbeddingsFor(resolveEmbeddingProvider(), texts);
}

// ---------------------------------------------------------------------------
// D-04 — remember an embedding by provider + model + exact text (short-lived)
// ---------------------------------------------------------------------------
/**
 * The procedure vote and the model pick's shortlist embed the SAME task text in
 * one request today; remembering the first result avoids the second paid call.
 * Keyed by provider + model + the exact text sent on the wire, so a vector from
 * one embedding space (or prefix scheme) is never reused under another, and no
 * embedded text changes — tuned thresholds do not move.
 */
const EMBED_MEMO_TTL_MS = 10 * 60_000;
const EMBED_MEMO_MAX = 200;
const _embedMemo = new Map<string, { at: number; embedding: EmbeddingVector }>();

function embedMemoKey(provider: EmbeddingProvider, text: string): string {
  return `${provider.name}\u0000${provider.model}\u0000${text}`;
}

/** Test seams: forget every remembered embedding / count them. */
export function __resetEmbeddingMemo(): void { _embedMemo.clear(); }
export function __embeddingMemoSize(): number { return _embedMemo.size; }

/** fetchEmbeddings against an explicit provider (the Gemini fallback needs one that is not the box's primary). */
export async function fetchEmbeddingsFor(provider: EmbeddingProvider, texts: string[]): Promise<EmbeddingResult[]> {
  if (provider.name !== 'ollama' && (provider.name === 'none' || !provider.apiKey)) {
    throw new Error('No embedding API key configured');
  }
  if (texts.length === 0) return [];

  const now = Date.now();
  const keys = texts.map((t) => embedMemoKey(provider, t));
  const hit: (EmbeddingVector | null)[] = keys.map((k) => {
    const e = _embedMemo.get(k);
    if (!e) return null;
    if (now - e.at > EMBED_MEMO_TTL_MS) { _embedMemo.delete(k); return null; }
    return e.embedding;
  });

  const missIdx: number[] = [];
  for (let i = 0; i < hit.length; i++) if (hit[i] === null) missIdx.push(i);
  if (missIdx.length > 0) {
    const fresh = await fetchEmbeddingsUncached(provider, missIdx.map((i) => texts[i]));
    if (fresh.length !== missIdx.length) throw new Error('embedding provider returned the wrong number of vectors');
    missIdx.forEach((i, j) => {
      const embedding = Array.from(fresh[j].embedding);
      _embedMemo.set(keys[i], { at: now, embedding });
      while (_embedMemo.size > EMBED_MEMO_MAX) {
        const oldest = _embedMemo.keys().next().value;
        if (oldest === undefined) break;
        _embedMemo.delete(oldest);
      }
      hit[i] = embedding;
    });
  }

  return texts.map((_, i) => ({ index: i, embedding: hit[i]! }));
}

/** The provider call itself (no memo) — see fetchEmbeddingsFor for the cached entry point. */
async function fetchEmbeddingsUncached(provider: EmbeddingProvider, texts: string[]): Promise<EmbeddingResult[]> {
  if (provider.name === 'ollama') {
    // JEV-502: keyless local Ollama — sequential, one text per call (same
    // wire + dim guard as fetchEmbedding), so department routing works too.
    const results: EmbeddingResult[] = [];
    for (let i = 0; i < texts.length; i++) {
      results.push({ index: i, embedding: Array.from(await fetchEmbeddingOllama(texts[i], provider)) });
    }
    return results;
  }
  if (provider.name === 'none' || !provider.apiKey) {
    throw new Error('No embedding API key configured');
  }
  if (texts.length === 0) return [];

  if (provider.name === 'google') {
    return fetchEmbeddingsGoogle(texts, provider.apiKey);
  }
  // Default: openai
  return fetchEmbeddingsOpenAI(texts, provider.apiKey);
}

// ---------------------------------------------------------------------------
// Local Ollama down -> the box's OWN Gemini key (Trevor 2026-10-07)
// ---------------------------------------------------------------------------

/** After a local-Ollama failure, go straight to Gemini for this long instead of waiting on a dead server per task. */
const OLLAMA_RETRY_AFTER_MS = 60_000;
let _ollamaDownUntil = 0;
/** The secret stores are re-read at most this often while no Google key is found. */
const SECRETS_LOOKUP_EVERY_MS = 60_000;
let _secretsLookupAt = 0;

/** Test seam: forget that Ollama was down (D-04: and every remembered vector, so wire-call counts start cold). */
export function __resetEmbedFallback(): void { _ollamaDownUntil = 0; _secretsLookupAt = 0; _embedMemo.clear(); }

/**
 * The paid-Gemini fallback provider: the box's own Google key (GOOGLE_API_KEY /
 * GOOGLE_AI_STUDIO_API_KEY / GEMINI_API_KEY) with the pinned gemini-embedding-2
 * model. null when there is no key or SOP_EMBEDDING_GEMINI_FALLBACK=0.
 */
export function resolveGeminiFallbackProvider(): EmbeddingProvider | null {
  if (process.env.SOP_EMBEDDING_GEMINI_FALLBACK === '0') return null;
  let key = resolveGoogleKey();
  if (!key && Date.now() - _secretsLookupAt > SECRETS_LOOKUP_EVERY_MS) {
    // A client box keeps its Google key in ~/.openclaw/secrets/.env (and the other OpenClaw stores), not in the
    // CC's own env: same store precedence as every other key reader (process.env still wins, never overwritten).
    _secretsLookupAt = Date.now();
    try { hydrateEnvVarsFromOpenClaw(['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_AI_STUDIO_API_KEY']); } catch { /* best effort */ }
    key = resolveGoogleKey();
  }
  return key ? { name: 'google', apiKey: key, model: GOOGLE_MODEL, dims: GOOGLE_DIMS } : null;
}

/**
 * Run an embedding job with the box's provider; when that provider is LOCAL
 * Ollama and the job fails, run it again with Gemini (the box's own key).
 * Gemini and keyed boxes never fall back to Ollama (a non-local box never
 * calls it). The job receives the provider it must embed BOTH sides with, so
 * vectors from the two providers are never compared. Returns null when no
 * provider could complete the job (the caller's next picker takes over).
 */
export async function withEmbeddingFallback<T>(
  job: (provider: EmbeddingProvider) => Promise<T>,
): Promise<{ value: T; provider: EmbeddingProvider } | null> {
  const primary = resolveEmbeddingProvider();
  if (!providerReady(primary)) return null;
  const gemini = primary.name === 'ollama' ? resolveGeminiFallbackProvider() : null;
  if (!(primary.name === 'ollama' && gemini && Date.now() < _ollamaDownUntil)) {
    try {
      return { value: await job(primary), provider: primary };
    } catch (err) {
      if (!gemini) throw err;
      _ollamaDownUntil = Date.now() + OLLAMA_RETRY_AFTER_MS;
      console.warn(`[sop-embeddings] local Ollama failed (${(err as Error).message}) — using Gemini on the box's own key`);
    }
  }
  try {
    return { value: await job(gemini!), provider: gemini! };
  } catch (err) {
    console.warn(`[sop-embeddings] Gemini fallback failed: ${(err as Error).message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// BLOB serialization (for SQLite sop_embeddings table)
// ---------------------------------------------------------------------------

/** Serialize Float32Array → Buffer (stored as BLOB in SQLite). */
export function float32ToBuffer(arr: Float32Array): Buffer {
  return Buffer.from(arr.buffer);
}

/** Deserialize SQLite BLOB → Float32Array. */
export function bufferToFloat32(buf: Buffer | null | undefined): Float32Array | null {
  if (!buf || buf.length < 4) return null;
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

// ---------------------------------------------------------------------------
// Cosine similarity — accepts any ArrayLike<number> (Float32Array OR number[])
// ---------------------------------------------------------------------------

/**
 * Cosine similarity between two vectors of equal length.
 * Returns [-1, 1]; higher = more similar.
 * Returns 0 for zero-length, mismatched-length, or zero-magnitude vectors.
 *
 * Accepts both Float32Array (semantic SOP search) and number[] (routing).
 * Dimension-agnostic: works for both 1536-dim (OpenAI) and 3072-dim (Google).
 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

// ---------------------------------------------------------------------------
// DB helpers (sop_embeddings table — migration 057)
// ---------------------------------------------------------------------------

export interface SOPEmbeddingRow {
  sop_id: string;
  embedding: Buffer | null;
  embedding_model: string;
  embedding_dims: number;
  embedded_at: string;
  /** sha256 of the embed text this vector was made from (migration 191). NULL on pre-191 rows. */
  content_sha?: string | null;
}

/**
 * Count SOP embeddings stored with a model other than the currently pinned
 * Google model (gemini-embedding-2). Used by the backfill script and health checks
 * to detect rows that need re-embedding before the 2026-07-14 shutdown.
 *
 * Returns an object with:
 *   stale: number of rows with embedding_model == GOOGLE_RETIRED_MODEL
 *   total: total rows in sop_embeddings
 *   pinnedModel: the currently pinned Google model name
 *   retiredModel: the retired model name (gemini-embedding-001)
 */
export function countStaleGoogleEmbeddings(): {
  stale: number;
  total: number;
  pinnedModel: string;
  retiredModel: string;
} {
  const db = getDb();
  const tableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sop_embeddings'")
    .get();
  if (!tableExists) {
    return { stale: 0, total: 0, pinnedModel: GOOGLE_MODEL, retiredModel: GOOGLE_RETIRED_MODEL };
  }

  const totalRow = queryOne<{ cnt: number }>(
    'SELECT COUNT(*) as cnt FROM sop_embeddings',
    []
  );
  const staleRow = queryOne<{ cnt: number }>(
    'SELECT COUNT(*) as cnt FROM sop_embeddings WHERE embedding_model = ?',
    [GOOGLE_RETIRED_MODEL]
  );

  return {
    stale: staleRow?.cnt ?? 0,
    total: totalRow?.cnt ?? 0,
    pinnedModel: GOOGLE_MODEL,
    retiredModel: GOOGLE_RETIRED_MODEL,
  };
}

/**
 * E4 (DEC8 order 6) — every live procedure carries search data.
 *
 * `countStaleGoogleEmbeddings` answers only "is any vector on the retired
 * model?" and is blind to a LIVE procedure with no vector at all: the operator
 * Mac carried exactly one ("Engineering Service Change") and `--check-stale`
 * still exited 0 — a false green. This is the coverage question: of the
 * non-deleted sops, how many have no row in sop_embeddings, and how many carry
 * a vector on a model other than the active one.
 */
export function countLiveSopVectorCoverage(activeModel: string): {
  liveProcedures: number;
  missingVector: number;
  offActiveModel: number;
} {
  const db = getDb();
  const hasSops = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sops'")
    .get();
  if (!hasSops) return { liveProcedures: 0, missingVector: 0, offActiveModel: 0 };
  const live = queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM sops WHERE deleted_at IS NULL', []);
  const hasEmbeddings = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sop_embeddings'")
    .get();
  if (!hasEmbeddings) {
    const n = live?.cnt ?? 0;
    return { liveProcedures: n, missingVector: n, offActiveModel: 0 };
  }
  const missing = queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM sops s WHERE s.deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM sop_embeddings e WHERE e.sop_id = s.id)`,
    []
  );
  const off = activeModel
    ? queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM sops s JOIN sop_embeddings e ON e.sop_id = s.id
          WHERE s.deleted_at IS NULL AND COALESCE(e.embedding_model, '') != ?`,
        [activeModel]
      )
    : null;
  return {
    liveProcedures: live?.cnt ?? 0,
    missingVector: missing?.cnt ?? 0,
    offActiveModel: off?.cnt ?? 0,
  };
}

/**
 * Health snapshot of the SOP / routing embedding store (F2.3 / DEP-11).
 *
 * This is the TypeScript-side half of the dual-store embedding health surface.
 * It reports the SOP store's active provider, per-row model histogram, stale
 * count and semantic-readiness so the CC `/api/health` endpoint can present it
 * side-by-side with the persona index (reported by shared-utils/embedding_health.py).
 *
 * FAIL-CLOSED / DEGRADE-LOUDLY: this function NEVER throws. A missing table,
 * empty store, or DB error is reported as `available:false` + `degraded:true`
 * with a human note — never an exception that would 500 the health route. It is
 * also the last-resort fallback the health route uses when the Python probe is
 * unavailable (no python3, timeout), so it must stand on its own.
 */
export interface SOPEmbeddingHealth {
  store: 'sop_index';
  available: boolean;
  provider: EmbeddingProviderName;
  activeModel: string;
  activeDims: number;
  totalRows: number;
  modelHistogram: Record<string, number>;
  staleRows: number;
  semanticReady: boolean;
  degraded: boolean;
  notes: string[];
}

export function getSOPEmbeddingHealth(): SOPEmbeddingHealth {
  const notes: string[] = [];
  let provider: EmbeddingProvider;
  try {
    provider = resolveEmbeddingProvider();
  } catch {
    provider = { name: 'none', apiKey: null, model: '', dims: 0 };
  }

  const health: SOPEmbeddingHealth = {
    store: 'sop_index',
    available: false,
    provider: provider.name,
    activeModel: provider.model,
    activeDims: provider.dims,
    totalRows: 0,
    modelHistogram: {},
    staleRows: 0,
    semanticReady: false,
    degraded: true,
    notes,
  };

  try {
    const db = getDb();
    const tableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sop_embeddings'")
      .get();
    if (!tableExists) {
      notes.push('sop_index: table sop_embeddings missing (migration 057 not run) — keyword-only fallback.');
      return health;
    }

    health.available = true;

    const hist: Record<string, number> = {};
    const rows = queryAll<{ model: string | null; cnt: number }>(
      `SELECT COALESCE(NULLIF(embedding_model, ''), '(unknown)') AS model, COUNT(*) AS cnt
         FROM sop_embeddings GROUP BY model`,
      []
    );
    for (const r of rows) hist[r.model ?? '(unknown)'] = r.cnt;
    health.modelHistogram = hist;
    health.totalRows = Object.values(hist).reduce((a, b) => a + b, 0);

    // Stale rows = the retired Google model (gemini-embedding-001), reused from
    // the single source of truth so the two paths never drift.
    health.staleRows = countStaleGoogleEmbeddings().stale;

    if (provider.name === 'none') {
      health.semanticReady = false;
      notes.push('sop_index: no embedding provider key configured — SOP routing is keyword-only.');
    } else {
      const canonicalRows = hist[provider.model] ?? 0;
      health.semanticReady = canonicalRows > 0;
      if (canonicalRows === 0 && health.totalRows > 0) {
        notes.push(
          `sop_index: ZERO rows match the active model ${provider.model} ` +
          `(stored: [${Object.keys(hist).join(', ')}]) — semantic routing DISABLED (keyword-only).`
        );
      }
    }

    if (health.totalRows === 0) {
      notes.push('sop_index: table present but EMPTY — run the backfill to build the SOP index.');
    }
    if (health.staleRows > 0) {
      notes.push(
        `sop_index: ${health.staleRows} row(s) on retired gemini-embedding-001 — ` +
        `re-embed with ${PINNED_GOOGLE_MODEL} before the 2026-07-14 shutdown.`
      );
    }

    // degraded when no usable semantic rows OR any stale rows poison the space.
    health.degraded = !health.semanticReady || health.staleRows > 0;
    return health;
  } catch (err) {
    health.available = false;
    health.degraded = true;
    notes.push(
      `sop_index: could not read store (${(err as Error).message}) — treating as degraded/keyword-only.`
    );
    return health;
  }
}

/** Fetch the stored embedding for a SOP, or null if not embedded yet. */
export function getStoredEmbedding(sopId: string): Float32Array | null {
  const row = queryOne<SOPEmbeddingRow>(
    'SELECT embedding FROM sop_embeddings WHERE sop_id = ?',
    [sopId]
  );
  if (!row?.embedding) return null;
  return bufferToFloat32(row.embedding);
}

/**
 * Compute + persist the embedding for one SOP.
 * Safe to call fire-and-forget — errors are logged but never re-thrown so the
 * caller's write path (SOP create / update / import) never fails.
 *
 * Stores the model name + dims used so the query path can detect provider
 * mismatches (prevents comparing 1536-dim vs 3072-dim vectors).
 */
export async function storeEmbeddingForSOP(sop: SOP): Promise<void> {
  if (!isEmbeddingAvailable()) return;
  try {
    const provider = resolveEmbeddingProvider();
    if (!providerReady(provider)) return;

    const text = buildSOPEmbedText(sop);
    const embedding = await fetchEmbedding(text);
    const blob = float32ToBuffer(embedding);
    const now = new Date().toISOString();
    run(
      `INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at, content_sha)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(sop_id) DO UPDATE SET
         embedding = excluded.embedding,
         embedding_model = excluded.embedding_model,
         embedding_dims = excluded.embedding_dims,
         embedded_at = excluded.embedded_at,
         content_sha = excluded.content_sha`,
      [sop.id, blob, provider.model, provider.dims, now, computeSOPContentSha(sop)]
    );
  } catch (err) {
    console.warn('[sop-embeddings] storeEmbeddingForSOP failed (non-fatal):', (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Bulk semantic ranking (used by sops.ts → suggestSOPsForTask)
// ---------------------------------------------------------------------------

export interface SemanticHit {
  sopId: string;
  similarity: number;
}

/**
 * Rank all embedded SOPs by cosine similarity to a query text.
 * Fetches all embeddings from DB in one shot (~15MB RAM for 2,578 rows).
 * Returns sorted descending by similarity.
 *
 * DIMENSION CONSISTENCY GUARD:
 *   The active provider's model + dims are determined first. Rows stored with
 *   a DIFFERENT model (i.e. different dims) are SKIPPED — we never compare
 *   a 1536-dim OpenAI vector against a 3072-dim Google vector. This prevents
 *   nonsensical cosine comparisons when a client switches providers.
 *
 *   If no rows match the active provider's model, returns an empty array so
 *   the caller falls back to keyword search. The operator must re-run the
 *   backfill with the new provider key to rebuild embeddings in the new space.
 *
 * Returns an empty array if:
 *   - sop_embeddings table is missing (migration 057 not yet run)
 *   - No embedding provider is configured
 *   - No rows match the active provider's model
 *   - API error during query embedding
 */
export async function rankSOPsBySemantic(queryText: string): Promise<SemanticHit[]> {
  if (!isEmbeddingAvailable()) return [];

  // Check that the table exists (migration 057 may not have run yet on this DB)
  const db = getDb();
  const tableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sop_embeddings'")
    .get();
  if (!tableExists) return [];

  // Determine active provider model for the dimension consistency guard.
  const activeProvider = resolveEmbeddingProvider();
  if (activeProvider.name === 'none') return [];

  const rows = queryAll<{ sop_id: string; embedding: Buffer | null; embedding_dims: number; embedding_model: string }>(
    'SELECT sop_id, embedding, embedding_dims, embedding_model FROM sop_embeddings WHERE embedding IS NOT NULL',
    []
  );
  if (rows.length === 0) return [];

  // ── Model-drift guard (PRD 1.8c) ───────────────────────────────────────────
  // Match on BOTH model name AND dims. gemini-embedding-001 and gemini-embedding-2
  // produce vectors in DIFFERENT spaces even at the same 3072-dim — a pure slug
  // change without re-embedding silently corrupts similarity scores. We refuse to
  // cross-compare them. Only rows stored with the EXACT active model are used.
  const matchingRows = rows.filter(
    (r) => r.embedding_model === activeProvider.model && r.embedding_dims === activeProvider.dims
  );

  if (matchingRows.length === 0) {
    // Check how many rows exist for the retired Google model specifically.
    const retiredRows = rows.filter((r) => r.embedding_model === GOOGLE_RETIRED_MODEL);

    if (retiredRows.length > 0) {
      // Stale rows from the retired gemini-embedding-001 model detected.
      // LOUD warning — operator must re-run the backfill with a Google key.
      console.warn(
        `[sop-embeddings] ⚠️  MODEL-DRIFT DETECTED: ${retiredRows.length} SOP embedding(s) were computed ` +
        `with retired model "${GOOGLE_RETIRED_MODEL}" (hard shutdown 2026-07-14). ` +
        `Active model is "${activeProvider.model}". These vectors are in a DIFFERENT space — ` +
        `cross-model cosine comparison is DISABLED. Falling back to keyword search. ` +
        `ACTION REQUIRED: re-run the backfill script with a Google key (GOOGLE_API_KEY / ` +
        `GEMINI_API_KEY) to re-embed all ${retiredRows.length} stale rows with ${activeProvider.model}.`
      );
    } else {
      const distinctModels = Array.from(new Set(rows.map((r) => r.embedding_model))).join(', ');
      console.warn(
        `[sop-embeddings] rankSOPsBySemantic: no stored embeddings match active model "${activeProvider.model}" ` +
        `(dims=${activeProvider.dims}). Stored models: [${distinctModels || 'none'}]. ` +
        `Falling back to keyword search. Run the backfill script with the current provider key ` +
        `to build embeddings for model ${activeProvider.model}.`
      );
    }
    return [];
  }

  let queryVec: Float32Array;
  try {
    queryVec = await fetchEmbedding(queryText);
  } catch (err) {
    console.warn('[sop-embeddings] rankSOPsBySemantic: embed query failed:', (err as Error).message);
    return [];
  }

  const hits: SemanticHit[] = [];
  for (const row of matchingRows) {
    const vec = bufferToFloat32(row.embedding);
    if (!vec) continue;
    hits.push({ sopId: row.sop_id, similarity: cosineSimilarity(queryVec, vec) });
  }

  hits.sort((a, b) => b.similarity - a.similarity);
  return hits;
}
