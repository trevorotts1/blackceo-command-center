import { NextRequest, NextResponse } from 'next/server';
import { launchPendingCommands } from '@/lib/jobs/funnel-tick';
import {
  authenticate,
  findQueuedCommandByKey,
  findRunForCompany,
  prepareFunnelCommand,
  recordQueuedCommand,
} from '../../_lib';
import { isFunnelObject } from '@/lib/funnel-commands';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /api/funnel-runs/{id}/actions — queue one owner command (F52, F09).
 *
 * The one writing route the browser calls (the campaign view, later the app), so
 * it is NOT on the bearer-only list. It accepts the signed-in owner (the same
 * registered-owner rule an approval decision uses) or the operator bearer, and
 * nobody else. A command name not on the list in src/lib/funnel-commands.ts is
 * refused before anything is written.
 *
 * The command is recorded once per request key: a retry returns the same record
 * (replayed) and does not start the script again; changed content for the same
 * key is a conflict. The command stays in `pending_actions` until a step event
 * carrying its id arrives. Recording a new command starts Skill 86's
 * pending-commands script through the job launcher; when the script is absent or
 * the kill switch is set the answer records "disabled" and nothing is started.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { caller } = auth;

  const rawBody = await request.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ ok: false, error: 'invalid_input', detail: 'Invalid JSON body' }, { status: 400 });
  }
  if (!isFunnelObject(parsed)) {
    return NextResponse.json({ ok: false, error: 'invalid_input', detail: 'body must be an object' }, { status: 400 });
  }

  const { id } = await params;
  const run = findRunForCompany(caller.companyId, id);
  if (!run) return NextResponse.json({ ok: false, error: 'run_not_found' }, { status: 404 });

  const prepared = prepareFunnelCommand(caller, run, parsed);
  if (!prepared.ok) {
    return NextResponse.json({ ok: false, error: prepared.error, detail: prepared.detail }, { status: prepared.status });
  }

  const existing = findQueuedCommandByKey(caller.companyId, prepared.command.request_key);
  if (existing) {
    if (existing.fingerprint !== prepared.fingerprint) {
      return NextResponse.json(
        { ok: false, error: 'conflict', detail: 'the same request_key arrived with different content' },
        { status: 409 },
      );
    }
    return NextResponse.json(
      { ok: true, replayed: true, command: existing.command, start: { status: 'replayed' } },
      { status: 200 },
    );
  }

  recordQueuedCommand({
    company_id: caller.companyId,
    location_id: run.location_id,
    run_id: run.run_id,
    request_key: prepared.command.request_key,
    action: prepared.command.action,
    fingerprint: prepared.fingerprint,
    command: prepared.command,
  });

  const start = await launchPendingCommands(caller.companyId, run.run_id);
  return NextResponse.json(
    { ok: true, replayed: false, command: prepared.command, start },
    { status: 201 },
  );
}
