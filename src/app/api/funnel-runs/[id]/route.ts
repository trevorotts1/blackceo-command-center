import { NextRequest, NextResponse } from 'next/server';
import { clientLedger, openAlerts, pageRouting } from '@/lib/funnel-runs';
import { listFunnelCards } from '@/lib/funnel-board';
import { authenticate, buildRunView, findRunForCompany } from '../_lib';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /api/funnel-runs/{id} — the campaign run (F52, REA section 11).
 *
 * The engine reads the frozen `run_view` shape here through F02:
 *   { mode, pending_actions, app, open_path, events }
 * exactly those five keys (F02 checks the shape with additionalProperties false).
 * `after=<event id>` returns only the events stored after that one; the latest
 * mode, the pending actions and app/open_path are still for the whole run.
 *
 * The campaign view (the signed-in owner, or any caller with `?view=full`) also
 * gets the full view: the same five keys plus the run, its cards (K01's cards of
 * this run in the caller's own company only), ledger figures, routing and open
 * alerts. `?view=run_view` asks for the five-key shape explicitly.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { caller } = auth;

  const { id } = await params;
  const run = findRunForCompany(caller.companyId, id);
  if (!run) return NextResponse.json({ error: 'run_not_found' }, { status: 404 });

  const { searchParams } = new URL(request.url);
  const view = searchParams.get('view');
  if (view !== null && view !== 'run_view' && view !== 'full') {
    return NextResponse.json(
      { ok: false, error: 'invalid_input', detail: 'view must be run_view or full' },
      { status: 400 },
    );
  }
  const afterRaw = searchParams.get('after');
  const after = afterRaw && afterRaw.trim() ? afterRaw.trim() : null;

  const scope = { companyId: caller.companyId, locationId: run.location_id };
  const runView = buildRunView(scope, run, after);
  const wantFull = view === 'full' || (view === null && caller.ownerId !== null);
  if (!wantFull) return NextResponse.json(runView, { status: 200 });

  return NextResponse.json(
    {
      ...runView,
      run_id: run.run_id,
      campaign_run_id: run.campaign_run_id,
      goal: run.goal,
      working_mode: run.working_mode,
      workspace_id: run.workspace_id,
      binding_id: run.binding_id,
      cards: listFunnelCards(run.run_id, caller.companyId),
      figures: clientLedger(scope, run.run_id),
      routing: pageRouting(scope, run.run_id),
      alerts: openAlerts(scope, run.run_id),
    },
    { status: 200 },
  );
}
