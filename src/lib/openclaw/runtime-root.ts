/** Explicit runtime isolation shared by dispatch and QC session evidence. */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { detectPlatform, openclawConfigPath } from '@/lib/platform';
export function resolveOpenClawRuntimeRoot(): string {
  if (process.env.OPENCLAW_ROOT !== undefined) {
    if (!process.env.OPENCLAW_ROOT || !path.isAbsolute(process.env.OPENCLAW_ROOT)) throw new Error('openclaw_runtime_root_invalid');
    return process.env.OPENCLAW_ROOT;
  }
  return detectPlatform() === 'vps-docker' ? '/data/.openclaw' : path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), '.openclaw');
}

/** Maximum bytes of `openclaw.json` we will read — mirrors `/api/openclaw/models`. */
const MAX_CONFIG_SIZE_BYTES = 1024 * 1024;

/** The runtime accepts either a bare model id or `{primary, fallbacks}`. */
export type OpenClawModelConfig = string | { primary?: string; fallbacks?: string[] };

export interface OpenClawAgentConfigEntry {
  id?: string;
  model?: OpenClawModelConfig;
}

export interface OpenClawConfigShape {
  agents?: {
    defaults?: { model?: OpenClawModelConfig };
    list?: OpenClawAgentConfigEntry[];
    entries?: Record<string, OpenClawAgentConfigEntry>;
  };
}

/**
 * Read `openclaw.json` once, tolerantly. Returns null on any failure (missing
 * file, unparseable JSON, oversized file) — never throws.
 *
 * It lives here, not in runtime-model.ts, so that the migrations can read the
 * roster without loading the app's database module (`@/lib/db`).
 *
 * `configPathOverride` exists for tests / maintenance scripts that want a
 * deterministic fixture instead of the live box config.
 */
export function readOpenClawConfig(configPathOverride?: string): OpenClawConfigShape | null {
  try {
    const p = configPathOverride || (process.env.OPENCLAW_ROOT !== undefined ? path.join(resolveOpenClawRuntimeRoot(),'openclaw.json') : openclawConfigPath());
    if (!fs.existsSync(p)) return null;
    const stat = fs.statSync(p);
    if (stat.size > MAX_CONFIG_SIZE_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return parsed as OpenClawConfigShape;
  } catch {
    return null;
  }
}
