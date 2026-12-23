/**
 * funnel-tick.ts (F52) — the product's one scheduled job and the launcher it shares.
 *
 * `ufa-tick` (one entry in the JOBS list of src/lib/jobs/scheduler.ts) runs with
 * no model in the loop:
 *
 *   1. Skill 86's tick script (F50) — `ufa/operations/scheduler/tick.py` — for
 *      every client that has a funnel run;
 *   2. then Skill 86's pending-commands script (F09) — `ufa.campaign.commands.pending`
 *      — for each of them, so a missed start is caught up within 15 minutes.
 *
 * The actions route starts the pending-commands script through the same launcher
 * the moment an owner's command is queued. The engine is found through the one
 * resolver (src/lib/funnel-engine-path.ts).
 *
 * Kill switch: DISABLE_UFA_TICK=1 (like its neighbours). A missing engine script
 * or the kill switch answers "disabled" (the job returns a skippedReason, which
 * the scheduler records as 'disabled') and nothing is started.
 */
import { spawn, type ChildProcess } from 'child_process';
import { queryAll } from '@/lib/db';
import { resolveFunnelScript } from '@/lib/funnel-engine-path';

export const FUNNEL_TICK_KILL_SWITCH = 'DISABLE_UFA_TICK';

export function funnelScriptsDisabled(): boolean {
  const value = process.env[FUNNEL_TICK_KILL_SWITCH];
  return value === '1' || value === 'true';
}

interface ScriptResult {
  exit_code: number | null;
  timed_out: boolean;
  error?: string;
}

/** Run one child to its end (or a timeout), capturing nothing it prints. */
function runScript(command: string, args: string[], cwd: string, timeoutMs: number): Promise<ScriptResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: ScriptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ChildProcess;
    try {
      child = spawn(command, args, { cwd, env: process.env, stdio: 'ignore' });
    } catch {
      done({ exit_code: null, timed_out: false, error: 'spawn_failed' });
      return;
    }
    child.on('error', () => done({ exit_code: null, timed_out: false, error: 'spawn_failed' }));
    child.on('exit', (code) => done({ exit_code: code, timed_out: false }));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve({ exit_code: null, timed_out: true });
    }, timeoutMs);
  });
}

/** Start one child without waiting for it; resolves once the process exists (or could not be made). */
function startDetached(command: string, args: string[], cwd: string): Promise<'started' | 'failed'> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok ? 'started' : 'failed');
    };
    let child: ChildProcess;
    try {
      child = spawn(command, args, { cwd, env: process.env, stdio: 'ignore', detached: true });
    } catch {
      finish(false);
      return;
    }
    child.once('spawn', () => {
      try {
        child.unref();
      } catch {
        /* nothing to release */
      }
      finish(true);
    });
    child.once('error', () => finish(false));
    child.on('error', () => undefined);
  });
}

export interface FunnelTickResult {
  /** Present when the job did nothing because it is switched off or the script is missing. */
  skippedReason?: string;
  clients?: string[];
  tick?: { exit_code: number | null; timed_out: boolean } | null;
  pending?: Array<{ client_id: string; status: 'ran' | 'disabled' | 'failed'; exit_code: number | null; timed_out: boolean }>;
}

/** The `ufa-tick` job body. One run of the tick script, then the pending-commands script. */
export async function runFunnelTick(): Promise<FunnelTickResult> {
  if (funnelScriptsDisabled()) return { skippedReason: `disabled: ${FUNNEL_TICK_KILL_SWITCH} is set` };
  const tick = resolveFunnelScript('tick');
  if (!tick) return { skippedReason: 'disabled: Skill 86 tick script is not installed' };

  const clients = queryAll<{ company_id: string }>(
    'SELECT DISTINCT company_id FROM funnel_runs ORDER BY company_id ASC',
  )
    .map((row) => row.company_id)
    .filter((id) => typeof id === 'string' && id.trim() !== '');
  if (clients.length === 0) return { clients: [], tick: null, pending: [] };

  const tickArgs = clients.flatMap((client) => ['--client', client]);
  const tickRun = await runScript('python3', [tick.script, ...tickArgs], tick.skillFolder, 300_000);

  const pending = resolveFunnelScript('pending');
  const pendingRuns: NonNullable<FunnelTickResult['pending']> = [];
  for (const client of clients) {
    if (!pending) {
      pendingRuns.push({ client_id: client, status: 'disabled', exit_code: null, timed_out: false });
      continue;
    }
    const ran = await runScript(
      'python3',
      ['-m', 'ufa.campaign.commands.pending', '--client', client],
      pending.skillFolder,
      60_000,
    );
    pendingRuns.push({
      client_id: client,
      status: ran.error ? 'failed' : 'ran',
      exit_code: ran.exit_code,
      timed_out: ran.timed_out,
    });
  }
  return {
    clients,
    tick: { exit_code: tickRun.exit_code, timed_out: tickRun.timed_out },
    pending: pendingRuns,
  };
}

export interface PendingStart {
  status: 'started' | 'disabled' | 'failed';
  reason?: string;
}

/**
 * Start Skill 86's pending-commands script for one client (and one run when named).
 * The actions route and `ufa-tick` both start it through here.
 */
export async function launchPendingCommands(clientId: string, runId?: string): Promise<PendingStart> {
  if (funnelScriptsDisabled()) return { status: 'disabled', reason: `disabled: ${FUNNEL_TICK_KILL_SWITCH} is set` };
  const pending = resolveFunnelScript('pending');
  if (!pending) return { status: 'disabled', reason: 'disabled: Skill 86 pending-commands script is not installed' };
  const args = ['-m', 'ufa.campaign.commands.pending', '--client', clientId];
  if (runId) args.push('--run', runId);
  const started = await startDetached('python3', args, pending.skillFolder);
  return started === 'started'
    ? { status: 'started' }
    : { status: 'failed', reason: 'the pending-commands script could not be started' };
}
