#!/usr/bin/env tsx
/**
 * scripts/ensure-reasoning.ts — G2 ensure step (Command Center half).
 *
 * Merges reasoning ON + five thinking levels + real context window into every
 * model entry in an openclaw.json, then re-checks. Never drops fields it does
 * not know, never overwrites an existing contextWindow/maxTokens, never
 * invents 128000: a missing context window is restored only from provider
 * metadata (--meta <provider-models.json>) or the CC model_registry when
 * --from-registry is given, and otherwise REPORTED as a gap.
 *
 * Runs at the END of CC provisioning (install bootstraps, repair-command-center.sh,
 * update.sh). Exit 0 = every entry carries reasoning + five levels + context
 * + maxTokens; exit 1 = gaps remain (G3 gate: never report green with
 * stripped reasoning).
 *
 * Registry metadata is advisory only (QC fix 1): --from-registry failures
 * (C8 DATABASE_PATH guard, missing table/bindings) degrade to an empty map
 * with a WARN and never fail the step — gaps are reported honestly instead.
 *
 * Usage:
 *   npx tsx scripts/ensure-reasoning.ts [--config <path>] [--meta <path>] [--from-registry] [--check|--verify]
 *     --config        openclaw.json to fix in place (default: OPENCLAW_ROOT/openclaw.json,
 *                     else ~/.openclaw/openclaw.json, else /data/.openclaw/openclaw.json)
 *     --meta          JSON map "provider/modelId" -> {contextWindow, maxTokens}
 *     --from-registry fill contextWindow/maxTokens from the CC model_registry DB (non-fatal)
 *     --check|--verify read-only: report PRE-MERGE gaps of the stored file,
 *                     write nothing, exit 1 on any gap (G3 gate)
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ensureReasoningInConfig,
  formatReasoningFixes,
  preMergeGaps,
  type ProviderMetaMap,
} from '../src/lib/openclaw/ensure-reasoning';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
};
const CHECK = args.includes('--check') || args.includes('--verify');

function defaultConfigPath(): string {
  if (process.env.OPENCLAW_ROOT) return path.join(process.env.OPENCLAW_ROOT, 'openclaw.json');
  const home = path.join(os.homedir(), '.openclaw', 'openclaw.json');
  if (fs.existsSync(home)) return home;
  return '/data/.openclaw/openclaw.json';
}

function loadMeta(): ProviderMetaMap {
  const metaPath = opt('--meta');
  if (metaPath) {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ProviderMetaMap;
  }
  if (args.includes('--from-registry')) {
    // Metadata only fills holes — NEVER fatal (QC defect 1: the C8
    // DATABASE_PATH guard threw here and RED-ed every update.sh/repair run
    // that did not export DATABASE_PATH, perfect config or not).
    try {
      // ponytail: lazy require so --check on a bare box never needs better-sqlite3.
      const { getDb } = require('../src/lib/db') as typeof import('../src/lib/db');
      const rows = getDb()
        .prepare('SELECT model_id, context_window FROM model_registry WHERE context_window IS NOT NULL')
        .all() as { model_id: string; context_window: number }[];
      // ProviderMetaMap is Readonly — TS2542 on index assignment; build mutable, return as map.
      const map: Record<string, { contextWindow: number }> = {};
      // DB rows are snake_case (context_window); reading r.contextWindow here
      // typed undefined into every entry — registry fill silently no-opped.
      // tsc catches this only when run directly on this file (repo tsconfig
      // excludes scripts/**); the g1cc unit test does exactly that.
      for (const r of rows) {
        if (r.context_window) map[r.model_id] = { contextWindow: r.context_window };
      }
      if (rows.length > 0 && Object.keys(map).length === 0) {
        console.error(`[ensure-reasoning] WARN: model_registry returned ${rows.length} row(s) but none carried a usable context_window — continuing without registry metadata`);
      }
      return map;
    } catch (err) {
      console.error(`[ensure-reasoning] WARN: model_registry unavailable (${String(err).split('\n')[0]}) — continuing without registry metadata; gaps below are reported as-is`);
      return {};
    }
  }
  return {};
}

function main(): void {
  const configPath = opt('--config') ?? defaultConfigPath();
  if (!fs.existsSync(configPath)) {
    console.log(`[ensure-reasoning] no openclaw.json at ${configPath} — nothing to ensure`);
    process.exit(0);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    console.error(`[ensure-reasoning] ${configPath} is not valid JSON; refusing to overwrite: ${String(err)}`);
    process.exit(1);
  }

  const result = ensureReasoningInConfig(parsed, loadMeta());
  for (const line of formatReasoningFixes(result)) console.log(line);

  if (result.gaps.length > 0) {
    console.error(`[ensure-reasoning] FAIL: ${result.gaps.length} model entr${result.gaps.length === 1 ? 'y' : 'ies'} still missing reasoning fields`);
  }

  if (!CHECK && result.changed) {
    // Atomic write, mode 600 kept (config holds keys) — mirrors provider-discovery.
    const tmp = `${configPath}.ensure-reasoning-tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(result.config, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, configPath);
    console.log(`[ensure-reasoning] wrote ${configPath}`);
  }

  // Verify/check FAIL on the gaps of the file AS STORED (pre-merge): a
  // stripped stored config fails even though the in-memory merge above could
  // restore reasoning/levels (QC defect 3). A fixing run re-checks the
  // written config from scratch, so a still-stripped result fails too.
  const finalGaps = CHECK ? preMergeGaps(parsed, result) : ensureReasoningInConfig(result.config).gaps;
  if (CHECK && finalGaps.length > 0) {
    for (const g of finalGaps) {
      console.error(`[ensure-reasoning] VERIFY GAP ${g.provider}/${g.modelId}: stored entry missing ${g.missing.join(', ')}`);
    }
  }
  process.exit(finalGaps.length > 0 ? 1 : 0);
}

main();
