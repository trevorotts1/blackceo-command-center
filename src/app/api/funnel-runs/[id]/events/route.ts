import { NextRequest, NextResponse } from 'next/server';
import { storeFunnelEvent } from '@/lib/funnel-events';
import { authenticate, findRunForCompany, verifyWebhookSignature } from '../../_lib';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /api/funnel-runs/{id}/events — one event of a campaign run (F52).
 *
 * The engine's host posts every step, card and named event (mode, alert, routing,
 * recommendation, numbers, check_in) here, once. The route authenticates the
 * caller, resolves the run inside the caller's company (404 when the run is not
 * known — the engine then registers it first), and hands the body to the ONE
 * exported function in src/lib/funnel-events.ts. It stores an event in no other
 * way, so a direct call and this route give the same stored event, the same cards
 * and the same answer.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticate(request);
  if ('response' in auth) return auth.response;
  const { caller } = auth;

  const rawBody = await request.text();
  if (!verifyWebhookSignature(request.headers.get('x-webhook-signature'), rawBody)) {
    return NextResponse.json({ ok: false, status: 401, error: 'invalid_signature' }, { status: 401 });
  }

  const { id } = await params;
  const run = findRunForCompany(caller.companyId, id);
  if (!run) {
    return NextResponse.json({ ok: false, status: 404, error: 'run_not_found' }, { status: 404 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return NextResponse.json(
      { ok: false, status: 400, error: 'invalid_input', detail: 'Invalid JSON body' },
      { status: 400 },
    );
  }

  const answer = await storeFunnelEvent(
    { companyId: caller.companyId, locationId: run.location_id, runId: run.run_id },
    parsed,
  );
  return NextResponse.json(answer, { status: answer.status });
}
