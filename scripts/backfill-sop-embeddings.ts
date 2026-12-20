#!/usr/bin/env tsx
/**
 * scripts/backfill-sop-embeddings.ts
 *
 * One-time (resumable) backfill: embed every SOP in the DB that does not yet
 * have an embedding in the sop_embeddings table, OR that was embedded with a
 * stale / retired model.
 *
 * PRD 1.8c — Google model migration: gemini-embedding-001 HARD SHUTDOWN 2026-07-14.
 * This script migrates all stored SOP vectors to gemini-embedding-2 @3072-dim.
 * Running with a Google key automatically detects stale gemini-embedding-001 rows
 * and re-embeds them with gemini-embedding-2. The --check-stale flag prints a
 * count of stale rows without running the embed.
 *
 * PROVIDER SELECTION (auto-detected, same logic as sop-embeddings.ts):
 *   OpenAI (text-embedding-3-small, 1536-dim)  — requires OPENAI_API_KEY
 *   Google (gemini-embedding-2, 3072-dim)       — requires GOOGLE_API_KEY /
 *                                                  GOOGLE_AI_STUDIO_API_KEY /
 *                                                  GEMINI_API_KEY
 *   SOP_EMBEDDING_PROVIDER=openai|google        — force a specific provider
 *   SOP_EMBEDDING_PROVIDER=ollama               — local Ollama (embeddinggemma-2:740m @768), free,
 *                                                  no key; explicit per-box opt-in only
 *
 * Google-only clients need NO OPENAI_API_KEY.
 * Set any Google key and the script uses gemini-embedding-2 automatically.
 *
 * QUOTA / PACING (Google free tier):
 *   Google embedContent is one-call-per-text. The script defaults to batch-size=5
 *   (instead of 10 for OpenAI) with a 1s inter-batch delay AND an inter-call delay
 *   inside each batch (250ms, configurable via GOOGLE_EMBED_DELAY_MS env override).
 *   On a sustained 429, the script stops gracefully, reports how many were embedded,
 *   and tells the operator to re-run later — resumable because already-embedded
 *   rows are skipped.
 *
 * USAGE
 *   chmod +x scripts/backfill-sop-embeddings.ts
 *   tsx scripts/backfill-sop-embeddings.ts [--dry-run] [--batch-size=N] [--force]
 *   tsx scripts/backfill-sop-embeddings.ts --check-stale   # live-procedure coverage + stale rows, exit 1 if any gap
 *
 *   Or via env override:
 *   DATABASE_PATH=/abs/path/to/db tsx scripts/backfill-sop-embeddings.ts
 *   SOP_EMBEDDING_PROVIDER=google GOOGLE_API_KEY=AIza... tsx scripts/backfill-sop-embeddings.ts
 *
 * ENV REQUIREMENTS
 *   OPENAI_API_KEY  OR  GOOGLE_API_KEY / GOOGLE_AI_STUDIO_API_KEY / GEMINI_API_KEY
 *   At least one must be set; script exits early with a clear message if both absent.
 *   DATABASE_PATH    — optional; defaults to ./mission-control.db (same as the app).
 *
 * OPTIONS
 *   --dry-run          Print which SOPs would be embedded without calling the API.
 *   --batch-size=N     SOPs per API-call batch (default: 10 for OpenAI, 5 for Google).
 *                      For Google, this controls how many per outer loop iteration;
 *                      the actual API is still 1 call per text.
 *   --force            Re-embed SOPs that already have an embedding (full refresh).
 *   --check-stale      Report live procedures with no vector, live vectors off the
 *                      active model, and stale retired-model rows; exit 1 if any. Embeds nothing.
 *   --batch-delay-ms=N Pause between batches (default: 2000 Google, 1000 otherwise).
 *   --timeout-ms=N     Per-request ceiling for one embed call (default env SOP_EMBEDDING_TIMEOUT_MS or 30000).
 *   --retries=N        Retries per SOP after a timeout/transient failure (default env SOP_EMBEDDING_MAX_RETRIES or 2).
 *   --deadline-ms=N    Overall step budget; remaining SOPs are named/skipped past it (default env SOP_EMBEDDING_DEADLINE_MS or 0=unbounded here; onboarding H7 owns its outer 1800s bound).
 *
 * LOCAL OLLAMA MODE (SOP_EMBEDDING_PROVIDER=ollama)
 *   A normal run re-embeds every SOP not already on the local model (the shipped
 *   Gemini rows included — they are a different vector space), at zero key cost,
 *   so the shipped-asset --force refusal does not apply. Before any row is written
 *   the run stamps the `sop_embeddings_local_provider` marker table; the onboarding
 *   repo's provision_sop_embeddings.py reads it and never re-imports the Gemini
 *   asset over a box in local mode. To leave local mode: drop that table, set
 *   SOP_EMBEDDING_PROVIDER=google, and re-run provisioning.
 *
 * RESUMABILITY
 *   The script skips SOPs that already have a row in sop_embeddings with the SAME
 *   provider model (unless --force). Rows from a different or retired model are
 *   treated as unembedded for the active provider. Re-running after a partial failure
 *   or interruption will only embed the remaining rows.
 *
 * DEPLOY NOTE (P4-03 — DELTA-ONLY, not a per-client full re-embed)
 *   The shared SOP library (~2,578 rows, identical content across clients) is
 *   now embedded ONCE by the operator and shipped to every client box via
 *   shared-utils/sop-embed-once/ (onboarding repo) +
 *   32-command-center-setup/scripts/ingest-sop-library.sh, which calls
 *   provision_sop_embeddings.py automatically at install AND every Sunday
 *   update — ZERO client-key embed calls for that content. This script's job
 *   is now GENUINELY DELTA-ONLY: it only ever touches rows NOT already
 *   covered by the shipped asset (client-specific SOPs from `sop_proposals`,
 *   or a genuine model migration). It already skips any sop_id with an
 *   up-to-date row for the active model (see "discover work" below), so a
 *   normal (non---force) run against a box that already has the shipped
 *   asset imported does ZERO API calls for the shared library by construction.
 *   `--force` (full re-embed of EVERY sop, including shipped-covered rows) is
 *   REFUSED when the `sop_embeddings_shipped_asset` marker table is present
 *   (written by provision_sop_embeddings.py) — mirrors
 *   embedding_engine.py::_refuse_full_rebuild_if_prebuilt in the onboarding
 *   repo. Use --force-full-rebuild-shipped (operator-only; never surface to a
 *   client) for a genuine embedding-model migration that must re-embed
 *   shipped rows too — that is an operator decision, not a per-client default.
 *
 *   For gemini-embedding-001 → gemini-embedding-2 migration on CLIENT-DELTA
 *   rows only:
 *     SOP_EMBEDDING_PROVIDER=google GOOGLE_API_KEY=<client-key> tsx scripts/backfill-sop-embeddings.ts
 *   Typical Google run (delta only, N rows): sequential + quota pacing, ~N/2
 *   seconds. Google free-tier limit: ~1,500 embeds/min in normal conditions.
 *   Typical OpenAI run: batch 10, 1s pause, ~$0.003 total for a small delta.
 */

import process from 'node:process';
import type { SOP } from '../src/lib/sops';

// ----- arg parsing -----
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const forceReEmbed = args.includes('--force');
const forceFullRebuildShipped = args.includes('--force-full-rebuild-shipped');
const checkStale = args.includes('--check-stale');
const batchSizeArg = args.find((a) => a.startsWith('--batch-size='));
const batchDelayArg = args.find((a) => a.startsWith('--batch-delay-ms='));
const timeoutMsArg = args.find((a) => a.startsWith('--timeout-ms='));
const retriesArg = args.find((a) => a.startsWith('--retries='));
const deadlineMsArg = args.find((a) => a.startsWith('--deadline-ms='));
const numFlag = (arg: string | undefined, env: string | undefined, dflt: number): number => {
  const raw = arg ? arg.split('=')[1] : env;
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};
export const EMBED_TIMEOUT_MS = numFlag(timeoutMsArg, process.env.SOP_EMBEDDING_TIMEOUT_MS, 30_000);
export const EMBED_MAX_RETRIES = numFlag(retriesArg, process.env.SOP_EMBEDDING_MAX_RETRIES, 2);
export const EMBED_DEADLINE_MS = numFlag(deadlineMsArg, process.env.SOP_EMBEDDING_DEADLINE_MS, 0);

/**
 * P4-03 step 3 — mirrors embedding_engine.py::_refuse_full_rebuild_if_prebuilt
 * in the onboarding repo. Refuses a `--force` full re-embed (which would
 * re-embed EVERY sop, including the shared-library rows the operator already
 * shipped with zero client-key spend) when the `sop_embeddings_shipped_asset`
 * marker table is present — written by
 * shared-utils/sop-embed-once/provision_sop_embeddings.py on import.
 * `--force-full-rebuild-shipped` is the operator-only override for a genuine
 * embedding-model migration; never surface it in any client-facing doc/reflex.
 */
function refuseFullRebuildIfShipped(
  queryOne: (sql: string, params: unknown[]) => unknown,
): void {
  if (forceFullRebuildShipped) return;
  let marker: { release_tag: string; sop_count: number } | undefined;
  try {
    marker = queryOne(
      'SELECT release_tag, sop_count FROM sop_embeddings_shipped_asset WHERE id = 1',
      []
    ) as { release_tag: string; sop_count: number } | undefined;
  } catch {
    // Table absent (no shipped asset ever imported on this box) — nothing to refuse.
    return;
  }
  if (!marker) return;
  console.error(
    '[backfill-sop-embeddings] REFUSED: --force requested but this box carries the ' +
      `operator-shipped SOP-embeddings asset (release=${marker.release_tag}, ` +
      `${marker.sop_count} rows, zero client-key embed calls). A full re-embed would ` +
      'discard it and re-pay the full per-client embed cost this pipeline exists to avoid. ' +
      'A normal (non---force) run already embeds ONLY genuinely uncovered rows. If you are ' +
      'an OPERATOR performing a real embedding-model migration, pass ' +
      '--force-full-rebuild-shipped alongside --force to override (operator-only — never ' +
      'surface this to a client).'
  );
  process.exit(3);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const isQuota = (m: string): boolean => m.toLowerCase().includes('quota exceeded') || m.includes('429');
const isTransient = (m: string): boolean =>
  isQuota(m) || /timeout|timed out|abort|ECONNRESET|ETIMEDOUT|fetch failed|socket|network/i.test(m);

/** ponytail: Promise.race timeout (provider already has AbortSignal timeouts; race also bounds a never-settling stub/provider). Ceiling: race cannot cancel underlying fetch—AbortSignal in sop-embeddings.ts does. Upgrade: thread AbortSignal into fetchEmbedding if a provider proves to ignore its own timeout. */
export async function embedWithTimeoutRetry<T>(
  fn: () => Promise<T>,
  opts: { timeoutMs?: number; retries?: number; deadlineAt?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? EMBED_TIMEOUT_MS;
  const retries = opts.retries ?? EMBED_MAX_RETRIES;
  let last: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) throw new Error('deadline-exceeded');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs); }),
      ]);
    } catch (err) {
      last = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (isQuota(msg) || attempt >= retries || !isTransient(msg)) throw err;
      await sleep(Math.min(1000 * 2 ** attempt, 8000));
    } finally { if (timer) clearTimeout(timer); }
  }
  throw last;
}

async function main(): Promise<void> {
  // ----- db + embedding imports (dynamic so DATABASE_PATH is set first) -----
  const db = await import('../src/lib/db');
  const { queryAll, queryOne, run } = db;

  const emb = await import('../src/lib/sop-embeddings');

  // Local Ollama re-embeds cost nothing, so the shipped-asset refusal (which
  // protects the client's key spend) does not apply to it.
  if (forceReEmbed && emb.resolveEmbeddingProvider().name !== 'ollama') {
    refuseFullRebuildIfShipped(queryOne as (sql: string, params: unknown[]) => unknown);
  }

  const {
    resolveEmbeddingProvider,
    buildSOPEmbedText,
    computeSOPContentSha,
    fetchEmbedding,
    float32ToBuffer,
    countStaleGoogleEmbeddings,
    checkSOPEmbeddingStaleness,
    sopEmbedTextSha,
    countLiveSopVectorCoverage,
    PINNED_GOOGLE_MODEL,
    sopEmbeddingRowKey,
    sopDepartmentGroup,
  } = emb;

  /**
   * ROW E5 — a stored vector is stale when the procedure's CURRENT embed text
   * differs from the text the vector was made from. Two ways that shows up:
   *   'changed'    — content_sha is recorded and differs from today's sha.
   *   'unrecorded' — no content_sha (row predates migration 191) AND the
   *                  procedure was updated AFTER the vector was made, so the
   *                  vector may be behind its text. Treated as stale, never
   *                  guessed fresh.
   * A row with no content_sha whose procedure was NOT updated after
   * `embedded_at` is provably fresh: its vector was made from the current text,
   * so a run records the sha without re-embedding it.
   * Only embed-text inputs are hashed (name, description, keywords, first 8 step
   * names), so a pure department move (migration 188) is never stale.
   */
  type StoredRow = {
    sop_id: string; embedded_at: string; content_sha: string | null;
    embedding_model: string; embedding_dims: number | null;
  };

  const asUtcMs = (value: string | null | undefined): number => {
    const s = (value ?? '').trim();
    if (!s) return Number.NaN;
    const spaceForm = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(s);
    // SQLite datetime('now') is UTC; app writers use ISO-8601.
    return Date.parse(spaceForm ? `${spaceForm[1]}T${spaceForm[2]}Z` : s);
  };

  const contentStaleReason = (sop: SOP, row: StoredRow | undefined): 'changed' | 'unrecorded' | null => {
    if (!row) return null; // no vector at all — that is the unembedded path, not a content mismatch
    const stored = (row.content_sha ?? '').trim();
    if (stored) return stored === computeSOPContentSha(sop) ? null : 'changed';
    const embeddedAt = asUtcMs(row.embedded_at);
    const updatedAt = asUtcMs(sop.updated_at);
    if (Number.isNaN(embeddedAt) || Number.isNaN(updatedAt)) return 'unrecorded';
    return updatedAt > embeddedAt ? 'unrecorded' : null;
  };

  // ----- --check-stale: every live procedure with no true vector, then exit -----
  // DEC8 WS14-b (order row E5): a retired model was the ONLY thing this counted,
  // so a live procedure with no vector at all still exited 0. It now counts all
  // four ways a vector can be wrong (missing / wrong model / content changed /
  // unstamped and unprovable) and exits 1 when any is non-zero.
  if (checkStale) {
    const staleGoogle = countStaleGoogleEmbeddings();
    const s = checkSOPEmbeddingStaleness();
    // ROW E5 (PR #994): procedure-text change counts on the active model,
    // printed alongside the WS14-b report so both formats stay true.
    // Helpers above (contentStaleReason/asUtcMs) mirror checkSOPEmbeddingStaleness.
    let contentChanged = 0;
    let contentUnrecorded = 0;
    try {
      const liveSOPsForText = queryAll<SOP>('SELECT * FROM sops WHERE deleted_at IS NULL', []);
      const storedRowsForText = queryAll<StoredRow>(
        'SELECT sop_id, embedded_at, content_sha, embedding_model, embedding_dims FROM sop_embeddings',
        []
      );
      const storedByIdForText = new Map(storedRowsForText.map((r) => [r.sop_id, r]));
      const activeProviderForText = resolveEmbeddingProvider();
      const activeModelForText = activeProviderForText.model || null;
      const activeDimsForText = activeProviderForText.dims || 0;
      for (const sop of liveSOPsForText) {
        const row = storedByIdForText.get(sopEmbeddingRowKey(sop));
        if (!row) continue;
        if (activeModelForText && row.embedding_model !== activeModelForText) continue;
        // Z28 B1: a wrong-width row is already reported in its own bucket by
        // checkSOPEmbeddingStaleness — counting it here too would double-report
        // one row as both a width and a text problem.
        if (activeDimsForText > 0 && row.embedding_dims != null && row.embedding_dims !== activeDimsForText) continue;
        const reason = contentStaleReason(sop, row);
        if (reason === 'changed') contentChanged++;
        else if (reason === 'unrecorded') contentUnrecorded++;
      }
    } catch {
      // sop_embeddings absent: the tablePresent line already reports it.
    }
    console.log('[backfill-sop-embeddings] --check-stale report:');
    if (!s.tablePresent) {
      console.log('  sop_embeddings table absent (migration 057 not run) — every procedure needs a vector.');
    }
    console.log(`  Active model                        : ${s.activeModel || '(none configured)'}`);
    console.log(`  Live procedures with NO vector      : ${s.missing}`);
    console.log(`  Vectors on a different model        : ${s.wrongModel}`);
    // Z28 B1: incompatible WIDTH is its own bucket, never folded into absent/stale.
    console.log(`  Vectors on the active model, wrong width: ${s.wrongDims}`);
    console.log(`  Vectors older than the SOP text     : ${s.contentChanged}`);
    console.log(`  Unstamped, SOP edited since vector  : ${s.unverifiedDirty}`);
    console.log(`  Unstamped, provably unchanged       : ${s.unverifiedSafe} (stampable, no re-embed)`);
    console.log(`  Rows that need an embed             : ${s.needsEmbed}`);
    console.log(`  Retired-model rows (${staleGoogle.retiredModel}): ${staleGoogle.stale} of ${staleGoogle.total}`);
    console.log(`  Stale rows (procedure text changed after its vector): ${contentChanged}`);
    console.log(`  Stale rows (no recorded text hash, procedure edited after its vector): ${contentUnrecorded}`);
    // E4 (DEC8 order 6) coverage view from main: live procedures vs vectors on the active model.
    const cov = countLiveSopVectorCoverage(s.activeModel || '');
    console.log(`  Live procedures (non-deleted)       : ${cov.liveProcedures}`);
    console.log(`  Live procedures with no vector: ${cov.missingVector}`);
    console.log(`  Live vectors off active model: ${cov.offActiveModel}`);
    if (s.needsEmbed > 0 || staleGoogle.stale > 0 || cov.missingVector > 0 || cov.offActiveModel > 0) {
      console.log('');
      if (cov.missingVector > 0) {
        console.log(`  ⚠️  ACTION REQUIRED: ${cov.missingVector} live procedure(s) have NO search data (no vector).`);
      }
      if (cov.offActiveModel > 0) {
        console.log(`  ⚠️  ACTION REQUIRED: ${cov.offActiveModel} live vector(s) are on a model other than ${s.activeModel || '(active)'}.`);
      }
      if (s.wrongDims > 0) {
        console.log(`  ⚠️  ACTION REQUIRED: ${s.wrongDims} live vector(s) are on ${s.activeModel} but a width other than the active one — invisible to semantic search.`);
      }
      console.log(`  ACTION REQUIRED: ${Math.max(s.needsEmbed, staleGoogle.stale, cov.missingVector, cov.offActiveModel, s.wrongDims)} row(s) must be re-embedded.`);
      console.log('  Run: tsx scripts/backfill-sop-embeddings.ts   (a normal run re-embeds exactly these rows)');
      process.exit(1); // non-zero so CI / health checks can detect this state
    }
    console.log('  No stale embeddings detected. Every live procedure has a vector for its current text.');
    console.log('  ✓ Every live procedure has search data on the active model.');
    process.exit(0);
  }

  // ----- resolve provider -----
  // Same key stores the onboarding updater reads (env, then ~/.openclaw/secrets/.env, openclaw.json env.vars).
  emb.hydrateEmbeddingKeys();
  // Rows already built with a provider whose key is present keep that provider (an explicit
  // SOP_EMBEDDING_PROVIDER still wins).
  if (!process.env.SOP_EMBEDDING_PROVIDER?.trim()) {
    const keep = emb.providerForExistingRows(
      queryAll<{ embedding_model: string; cnt: number }>(
        'SELECT embedding_model, COUNT(*) AS cnt FROM sop_embeddings GROUP BY embedding_model', []),
      Boolean(emb.resolveGoogleKey()),
      Boolean(process.env.OPENAI_API_KEY?.trim()),
    );
    if (keep) process.env.SOP_EMBEDDING_PROVIDER = keep;
  }
  const provider = resolveEmbeddingProvider();

  if (provider.name === 'none' || (!provider.apiKey && provider.name !== 'ollama')) {
    console.error('[backfill-sop-embeddings] ERROR: No embedding provider is configured.');
    console.error('  Set one of the following in your shell or .env.local:');
    console.error('    OPENAI_API_KEY             → uses OpenAI text-embedding-3-small (1536-dim)');
    console.error(`    GOOGLE_API_KEY             → uses Google ${PINNED_GOOGLE_MODEL} (3072-dim)`);
    console.error('    GOOGLE_AI_STUDIO_API_KEY   → same, alternate key name');
    console.error('    GEMINI_API_KEY             → same, alternate key name');
    console.error('  Or force a specific provider: SOP_EMBEDDING_PROVIDER=openai|google|ollama');
    process.exit(1);
  }

  // ----- model-drift report: warn loudly if there are stale Google rows -----
  if (provider.name === 'google') {
    const { stale, retiredModel } = countStaleGoogleEmbeddings();
    if (stale > 0) {
      console.log(
        `[backfill-sop-embeddings] ⚠️  MODEL-DRIFT: ${stale} row(s) stored as "${retiredModel}" ` +
        `(hard shutdown 2026-07-14) will be re-embedded with "${provider.model}".`
      );
    }
  }

  const isGoogle = provider.name === 'google';
  const DEFAULT_BATCH_SIZE = isGoogle ? 5 : 10;
  const BATCH_SIZE = batchSizeArg ? parseInt(batchSizeArg.split('=')[1], 10) : DEFAULT_BATCH_SIZE;
  const BATCH_DELAY_MS = batchDelayArg
    ? parseInt(batchDelayArg.split('=')[1], 10)
    : isGoogle ? 2000 : 1000; // longer pause between batches for Google

  console.log(`[backfill-sop-embeddings] Provider: ${provider.name} (${provider.model}, ${provider.dims}-dim)`);
  if (isGoogle) {
    console.log(
      `[backfill-sop-embeddings] NOTE: using pinned model ${PINNED_GOOGLE_MODEL} (output_dimensionality=3072). ` +
      'Google free-tier pacing active — sequential calls with delays. ' +
      'A full 2,578-SOP run may take 30–45 min. The script is resumable; ^C and re-run anytime.'
    );
  }

  // ----- local mode marker (read by provision_sop_embeddings.py) -----
  if (provider.name === 'ollama' && !dryRun) {
    run(
      `CREATE TABLE IF NOT EXISTS sop_embeddings_local_provider (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         provider TEXT NOT NULL,
         model TEXT NOT NULL,
         dims INTEGER NOT NULL,
         updated_at TEXT NOT NULL DEFAULT (datetime('now'))
       )`,
      []
    );
    run(
      `INSERT OR REPLACE INTO sop_embeddings_local_provider (id, provider, model, dims, updated_at)
       VALUES (1, ?, ?, ?, datetime('now'))`,
      [provider.name, provider.model, provider.dims]
    );
    console.log(
      `[backfill-sop-embeddings] Local mode: stamped sop_embeddings_local_provider ` +
      `(${provider.model} @${provider.dims}) — shipped-asset re-provisioning will skip this box.`
    );
  }

  // ----- report non-active-model rows (NEVER deleted here) -----
  // Deleting before the replacements exist emptied the index on a provider mismatch + 429.
  const staleRows = queryAll<{ embedding_model: string; cnt: number }>(
    'SELECT embedding_model, COUNT(*) AS cnt FROM sop_embeddings WHERE embedding_model != ? GROUP BY embedding_model',
    [provider.model]
  );
  if (staleRows.length > 0) {
    const totalStale = staleRows.reduce((s, r) => s + r.cnt, 0);
    console.log(
      `[backfill-sop-embeddings] ${totalStale} non-active-model row(s) kept until replaced:`
    );
    for (const r of staleRows) {
      console.log(`  - ${r.embedding_model}: ${r.cnt} row(s)`);
    }
    console.log('[backfill-sop-embeddings] Existing vectors stay until every replacement is written; only orphans of deleted SOPs are removed after a fully successful run.');
  } else {
    console.log('[backfill-sop-embeddings] Purge: no non-active-model rows found (already clean).');
  }

  // ----- discover work -----
  const allSOPs = queryAll<SOP>('SELECT * FROM sops WHERE deleted_at IS NULL', []);

  // ROW E5 — first run after migration 191 records content_sha on every row that
  // is provably fresh (same model, procedure NOT updated since its vector), so
  // the next run can tell a genuine text change from "predates the column".
  // Nothing is re-embedded here: rows on another model, or whose procedure moved
  // after the vector, are left for the normal (and model-drift) paths below.
  if (!dryRun) {
    const storedRows = queryAll<StoredRow>(
      'SELECT sop_id, embedded_at, content_sha, embedding_model FROM sop_embeddings',
      []
    );
    const currentById = new Map(
      allSOPs.map((sop) => [sopEmbeddingRowKey(sop), { sha: computeSOPContentSha(sop), sop }] as const)
    );
    let recorded = 0;
    for (const row of storedRows) {
      if ((row.content_sha ?? '').trim()) continue;
      if (row.embedding_model !== provider.model) continue;
      const current = currentById.get(row.sop_id);
      if (!current) continue; // procedure deleted or re-keyed — not ours to stamp
      const embeddedAt = asUtcMs(row.embedded_at);
      const updatedAt = asUtcMs(current.sop.updated_at);
      if (Number.isNaN(embeddedAt) || Number.isNaN(updatedAt) || updatedAt > embeddedAt) continue;
      run('UPDATE sop_embeddings SET content_sha = ? WHERE sop_id = ?', [current.sha, row.sop_id]);
      recorded++;
    }
    if (recorded > 0) {
      console.log(
        `[backfill-sop-embeddings] content_sha: recorded on ${recorded} provably-fresh row(s) (no re-embed)`
      );
    }
  }

  let toEmbed: SOP[];
  if (forceReEmbed) {
    toEmbed = allSOPs;
  } else {
    // DEC8 WS14-b: skip only a row that is TRUE for today's text — same model
    // AND the same content_sha. A row whose procedure was edited after its
    // vector was made is work again (it used to be skipped forever, which is
    // how 426 edited procedures kept Nov-13 vectors). A row with no recorded
    // sha is work unless the procedure was provably not edited since (the
    // checkSOPEmbeddingStaleness rule, the same one --check-stale reports).
    const stale = checkSOPEmbeddingStaleness();
    const workIds = new Set(stale.needsEmbedIds);
    toEmbed = allSOPs.filter((sop) => workIds.has(sopEmbeddingRowKey(sop)));

    // Rows with no recorded sha that are provably unchanged: stamp them so the
    // next run does no timestamp guesswork. Never touches a vector.
    if (stale.stampIds.length > 0) {
      const hasSha = (db.getDb().prepare('PRAGMA table_info(sop_embeddings)').all() as { name: string }[])
        .some((c) => c.name === 'content_sha');
      if (hasSha) {
        for (const id of stale.stampIds) {
          const sop = allSOPs.find((s) => sopEmbeddingRowKey(s) === id);
          if (!sop) continue;
          run('UPDATE sop_embeddings SET content_sha = ? WHERE sop_id = ? AND (content_sha IS NULL OR content_sha = ?)',
            [sopEmbedTextSha(sop), id, '']);
        }
        console.log(
          `[backfill-sop-embeddings] Stamped content_sha on ${stale.stampIds.length} provably-unchanged row(s) — no embed call.`
        );
      }
    }
  }

  console.log(`[backfill-sop-embeddings] Total SOPs in DB (non-deleted): ${allSOPs.length}`);
  console.log(
    `[backfill-sop-embeddings] SOPs to embed: ${toEmbed.length}` +
    `${forceReEmbed ? ' (force mode)' : ` (skipping rows whose vector still matches model=${provider.model} and today's text)`}`
  );

  if (dryRun) {
    console.log('[backfill-sop-embeddings] DRY RUN — no API calls will be made.');
    for (const sop of toEmbed) {
      const text = buildSOPEmbedText(sop);
      console.log(
        `  [dry] ${sopEmbeddingRowKey(sop)} | ${sop.name} | ${sopDepartmentGroup(sop.specialty ?? sop.department)} | ~${text.length} chars`
      );
    }
    process.exit(0);
  }

  if (toEmbed.length === 0) {
    console.log('[backfill-sop-embeddings] Nothing to do — all SOPs already have embeddings for this provider.');
    emb.purgeOrphanedStaleModelRows(provider.model, allSOPs.map((s) => sopEmbeddingRowKey(s)));
    process.exit(0);
  }

  // ----- batch embed -----
  const writeVector = (params: unknown[]): void => {
    run(
      `INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at, content_sha)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(sop_id) DO UPDATE SET
         embedding = excluded.embedding,
         embedding_model = excluded.embedding_model,
         embedding_dims = excluded.embedding_dims,
         embedded_at = excluded.embedded_at,
         content_sha = excluded.content_sha`,
      params
    );
  };
  const staging = staleRows.length > 0;
  const staged: unknown[][] = [];
  let embedded = 0;
  let failed = 0;
  let quotaHit = false;
  const failedIds: string[] = [];
  const skippedIds: string[] = [];
  const deadlineAt = EMBED_DEADLINE_MS > 0 ? Date.now() + EMBED_DEADLINE_MS : undefined;
  console.log(`[backfill-sop-embeddings] Per-request timeout=${EMBED_TIMEOUT_MS}ms retries=${EMBED_MAX_RETRIES} deadline=${EMBED_DEADLINE_MS || 'unbounded'} outer H7 bound applies`);

  for (let i = 0; i < toEmbed.length; i += BATCH_SIZE) {
    const batch = toEmbed.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const totalBatches = Math.ceil(toEmbed.length / BATCH_SIZE);
    console.log(`[backfill-sop-embeddings] Batch ${batchNum}/${totalBatches} (${batch.length} SOPs)...`);

    for (const sop of batch) {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        skippedIds.push(sopEmbeddingRowKey(sop));
        continue;
      }
      try {
        const text = buildSOPEmbedText(sop);
        const embedding = await embedWithTimeoutRetry(() => fetchEmbedding(text), { deadlineAt, label: sopEmbeddingRowKey(sop) });
        const blob = float32ToBuffer(embedding);
        const now = new Date().toISOString();

        const params = [sopEmbeddingRowKey(sop), blob, provider.model, provider.dims, now, computeSOPContentSha(sop)];
        // Provider switch: hold replacements in memory and write them all-or-nothing, so a
        // failed/partial run leaves every existing vector untouched.
        if (staging) staged.push(params); else writeVector(params);
        embedded++;
        process.stdout.write(`  ✓ ${sop.name}\n`);
      } catch (err) {
        const msg = (err as Error).message;
        if (msg === 'deadline-exceeded') {
          skippedIds.push(sopEmbeddingRowKey(sop));
          continue;
        }
        // Detect quota exhaustion (Google 429) — stop gracefully
        if (isQuota(msg)) {
          quotaHit = true;
          failed++;
          failedIds.push(sopEmbeddingRowKey(sop));
          console.error(`\n[backfill-sop-embeddings] QUOTA LIMIT HIT (${provider.name} 429): ${msg}`);
          console.error(`  Embedded so far: ${embedded}/${toEmbed.length}`);
          console.error(`  The script is RESUMABLE — re-run later and it will skip already-embedded rows.`);
          for (const rest of toEmbed.slice(toEmbed.indexOf(sop) + 1)) skippedIds.push(sopEmbeddingRowKey(rest));
          break;
        }
        failed++;
        failedIds.push(sopEmbeddingRowKey(sop));
        console.error(`  ✗ ${sop.name} (${sopEmbeddingRowKey(sop)}): ${msg}`);
      }
    }

    if (quotaHit) break;

    // Pause between batches (skip final pause)
    if (i + BATCH_SIZE < toEmbed.length) {
      await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
    }
  }

  console.log('');
  const uniqueSkipped = [...new Set(skippedIds)];
  // Z28 B3: `embedded` is the only count that reflects work actually persisted.
  // `Total` is what this run ATTEMPTED, so it must never be presented as
  // completion when the run stopped early — the true backlog is total minus
  // embedded. A quota-hit row is counted in `failed` and every unattempted row
  // in `skippedIds`, so neither of those is a completion signal either.
  const remaining = Math.max(toEmbed.length - embedded, 0);
  const complete = remaining === 0 && !quotaHit;
  console.log(
    `[backfill-sop-embeddings] ${complete ? 'Complete' : 'Partial'}. ` +
    `Embedded: ${embedded}, Failed: ${failed}, Skipped: ${uniqueSkipped.length}, ` +
    `Total: ${toEmbed.length}${quotaHit ? ' (stopped early — quota limit)' : ''}`
  );
  console.log(
    `[backfill-sop-embeddings] True backlog (rows still without a current vector): ${remaining}`
  );
  // ponytail: ids bounded 20 each — 688 missing would flood log on quota/deadline stop; counts above stay exact, rerun is missing-only so full list unnecessary. Upgrade: env SOP_EMBEDDING_ID_LIST_LIMIT.
  const _boundIds = (ids: string[]): string => ids.slice(0, 20).join(',') + (ids.length > 20 ? ` (+${ids.length - 20} more)` : '');
  if (failedIds.length) console.log(`[backfill-sop-embeddings] Failed ids: ${_boundIds(failedIds)}`);
  if (uniqueSkipped.length) console.log(`[backfill-sop-embeddings] Skipped ids: ${_boundIds(uniqueSkipped)}`);

  if (complete && failed === 0 && uniqueSkipped.length === 0 && staged.length > 0) {
    db.getDb().transaction(() => { for (const p of staged) writeVector(p); })();
    console.log(`[backfill-sop-embeddings] Wrote ${staged.length} replacement vector(s) in one transaction.`);
  }
  if (!complete || failed > 0 || uniqueSkipped.length > 0) {
    console.error(
      `[backfill-sop-embeddings] FAILED: ${remaining} of ${toEmbed.length} replacement vector(s) not written. ` +
      'Existing vectors were left in place and nothing was deleted. Exiting non-zero.'
    );
  } else {
    const orphans = emb.purgeOrphanedStaleModelRows(provider.model, allSOPs.map((s) => sopEmbeddingRowKey(s)));
    if (orphans > 0) console.log(`[backfill-sop-embeddings] Removed ${orphans} stale-model vector(s) of deleted SOPs.`);
  }

  if (quotaHit) {
    console.log('[backfill-sop-embeddings] Re-run when quota resets to embed remaining SOPs.');
    process.exit(1);
  }
  if (failed > 0 || uniqueSkipped.length > 0) {
    console.log('[backfill-sop-embeddings] Re-run to retry failed/skipped rows (already-embedded rows are skipped).');
    process.exit(1);
  }
  process.exit(0);
}

const _entry = process.argv[1] ? new URL(`file://${process.argv[1].startsWith('/') ? '' : process.cwd() + '/'}${process.argv[1]}`).href : '';
if (_entry && import.meta.url === _entry) {
  main().catch((err) => {
    console.error('[backfill-sop-embeddings] Fatal error:', err);
    process.exit(1);
  });
}
