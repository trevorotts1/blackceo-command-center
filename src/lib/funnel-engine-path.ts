/**
 * funnel-engine-path.ts (F52) — the one resolver for Skill 86's installed folder.
 *
 * The engine sits under the box's OpenClaw root, in `skills/86-ultimate-funnel-ai`:
 *   - a Mac:                     ~/.openclaw/skills/86-ultimate-funnel-ai
 *   - a server box:              /data/.openclaw/skills/86-ultimate-funnel-ai
 *   - a box that declares one:   $OPENCLAW_ROOT/skills/86-ultimate-funnel-ai
 *
 * The box's root comes from `resolveOpenClawRuntimeRoot` (F52 reuses the existing
 * platform helper; no path is guessed here). A missing folder or script resolves
 * to null so the caller answers "disabled" and starts nothing.
 */
import fs from 'fs';
import path from 'path';
import { resolveOpenClawRuntimeRoot } from '@/lib/openclaw/runtime-root';

export const FUNNEL_SKILL_FOLDER = '86-ultimate-funnel-ai';
export const FUNNEL_TICK_SCRIPT = 'ufa/operations/scheduler/tick.py';
export const FUNNEL_PENDING_SCRIPT = 'ufa/campaign/commands/pending.py';

export type FunnelScriptName = 'tick' | 'pending';

export interface FunnelEngine {
  skillFolder: string;
  tickScript: string;
  pendingScript: string;
}

/** The skill folder this box would load, whether or not it is installed; null when the root is unusable. */
export function funnelSkillFolder(): string | null {
  try {
    return path.join(resolveOpenClawRuntimeRoot(), 'skills', FUNNEL_SKILL_FOLDER);
  } catch {
    return null;
  }
}

/** The installed engine folder, or null when the folder is not there. */
export function resolveFunnelEngine(): FunnelEngine | null {
  const skillFolder = funnelSkillFolder();
  if (!skillFolder) return null;
  try {
    if (!fs.statSync(skillFolder).isDirectory()) return null;
  } catch {
    return null;
  }
  return {
    skillFolder,
    tickScript: path.join(skillFolder, FUNNEL_TICK_SCRIPT),
    pendingScript: path.join(skillFolder, FUNNEL_PENDING_SCRIPT),
  };
}

/** One script of the installed engine, or null when the engine or that script is missing. */
export function resolveFunnelScript(name: FunnelScriptName): { skillFolder: string; script: string } | null {
  const engine = resolveFunnelEngine();
  if (!engine) return null;
  const script = name === 'tick' ? engine.tickScript : engine.pendingScript;
  try {
    if (!fs.statSync(script).isFile()) return null;
  } catch {
    return null;
  }
  return { skillFolder: engine.skillFolder, script };
}
