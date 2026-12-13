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
 * update.sh). Exit 0 = every entry carries reasoning + five levels + context;
 * exit 1 = gaps remain (G3 gate: never report green with stripped reasoning).
 *
 * Usage:
 *   npx tsx scripts/ensure-reasoning.ts [--config <path>] [--meta <path>] [--from-registry] [--check]
 *     --config        openclaw.json to fix in place (default: OPENCLAW_ROOT/openclaw.json,
 *                     else ~/.openclaw/openclaw.json, else /data/.openclaw/openclaw.json)
 *     --meta          JSON map "provider/modelId" -> {contextWindow, maxTokens}
 *     --from-registry fill contextWindow/maxTokens from the CC model_registry DB
 *     --check         read-only: report gaps, write nothing, exit 1 on any gap
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ensureReasoningInConfig,
  formatReasoningFixes,
  type ProviderMetaMap,
} from '../src/lib/openclaw/ensure-reasoning';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
};
const CHECK = args.includes('--check');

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
    // ponytail: lazy require so --check on a bare box never needs better-sqlite3.
    const { getDb } = require('../src/lib/db') as typeof import('../src/lib/db');
    const rows = getDb()
      .prepare('SELECT model_id, context_window FROM model_registry WHERE context_window IS NOT NULL')
      .all() as { model_id: string; context_window: number }[];
    const map: ProviderMetaMap = {};
    for (const r of rows) map[r.model_id] = { contextWindow: r.context_window };
    return map;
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

  // Re-check the written (or, with --check, the would-be) config from scratch.
  const finalGaps = CHECK ? result.gaps : ensureReasoningInConfig(result.config).gaps;
  process.exit(finalGaps.length > 0 ? 1 : 0);
}

main();
