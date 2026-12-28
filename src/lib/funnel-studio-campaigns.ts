/**
 * Moving this box's campaigns into Funnel Studio (Design 7) with the owner's press.
 * This Command Center only starts the box engine's own move command, which does the
 * whole move, is safe to repeat, and hands its move file back to POST /api/funnel-studio/move.
 */
import { execFile } from 'node:child_process';
import { resolveFunnelEngine } from '@/lib/funnel-engine-path';
import { tenantRegistration, type TenantContext } from '@/lib/auth/tenant-context';
import { FunnelStudioError, loadFunnelStudioPairing, type FunnelStudioPairing } from '@/lib/funnel-studio-pair';

/** The company id the box's engine uses, or null when this box has no clear own company. */
export function ownCompany(pairing: FunnelStudioPairing): string | null {
  try {
    return tenantRegistration(new URL(pairing.box_address).hostname.toLowerCase()).companyId;
  } catch {
    return null;
  }
}

/** The Funnel Studio answers are given to the paired company only; for another company this is the answer instead. Null: go on. */
export function notThePairedCompany(ctx: TenantContext): { error: string; message: string } | null {
  const pairing = loadFunnelStudioPairing();
  if (!pairing || ctx.companyId === ownCompany(pairing)) return null;
  return { error: 'move_other_company', message: 'That is not the company this Command Center is connected to the app for.' };
}

export interface CampaignsOnBox {
  campaigns: number;
  pages: number;
  quizzes: number;
  moved: boolean;
}

type Said = Record<string, unknown> & { state?: unknown; message?: unknown };

/** One run of the engine's move command: its one JSON line, or null when it gave none. */
function runMove(option: '--look' | '--campaigns-only', timeout: number): Promise<Said | null> {
  const pairing = loadFunnelStudioPairing();
  if (!pairing) throw new FunnelStudioError(409, 'not_connected', 'not connected');
  const company = ownCompany(pairing);
  if (!company) throw new FunnelStudioError(409, 'company_unknown', 'This Command Center does not know its own company, so nothing was moved. Ask BlackCEO support.');
  const cwd = resolveFunnelEngine()?.skillFolder;
  if (!cwd) return Promise.resolve(null);
  // The engine calls back into this same process, on the port it listens on.
  const env = { ...process.env, MISSION_CONTROL_URL: `http://127.0.0.1:${process.env.CC_PORT || process.env.PORT || '4000'}` };
  return new Promise((resolve) => {
    execFile('python3', ['-m', 'ufa.campaign.commands.run', 'move', '--client', company, option], { cwd, env, timeout }, (_error, stdout) => {
      try {
        const said: unknown = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
        resolve(said && typeof said === 'object' ? (said as Said) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** What the owner sees before saying yes. Nothing is changed. */
export async function campaignsOnBox(): Promise<CampaignsOnBox> {
  const said = await runMove('--look', 30_000);
  if (said?.state !== 'done' || typeof said.campaigns !== 'number') {
    throw new FunnelStudioError(503, 'engine_not_ready', 'The funnel skill on this box did not say what it holds, so nothing was changed. Try again; if it stays like this, ask BlackCEO support to update this box.');
  }
  return { campaigns: said.campaigns, pages: Number(said.pages), quizzes: Number(said.quizzes), moved: said.moved === true };
}

let running: Promise<Said | null> | null = null;

/** The whole move. The caller has already checked the registered owner and the owner's yes. Two presses at once share one run. */
export async function moveCampaigns(timeout = 90_000): Promise<void> {
  // Under the 100 seconds Cloudflare waits for an answer. A move cut here goes on where it stopped when it is asked for again.
  running ??= runMove('--campaigns-only', timeout).finally(() => {
    running = null;
  });
  const said = await running;
  if (said?.state === 'done') return;
  if (/ has a job running /.test(String(said?.message))) {
    throw new FunnelStudioError(409, 'job_running', 'One of your campaigns still has work running on this box, so nothing was moved. Wait until it ends, or ask your agent to stop it, then press again.');
  }
  throw new FunnelStudioError(
    said?.state === 'refused' ? 409 : 503,
    'move_failed',
    typeof said?.message === 'string' && said.message
      ? said.message
      : 'The move did not answer, so it is not known whether it is finished. Press again: it goes on where it stopped and moves nothing twice.',
  );
}
