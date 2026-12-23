/**
 * F54: the server reads behind the campaign view that the read route does not
 * return: which runs exist, the three separate statuses, the offer's name, the
 * approvals and the decisions. Reads only. The caller is checked by the same rule
 * as the funnel-runs routes, and every row is scoped by that caller's company.
 */
import { NextRequest } from 'next/server';
import { authenticate, findRunForCompany } from '@/app/api/funnel-runs/_lib';
import {
  dictOf,
  latestEvent,
  textOf,
  say,
  safeLine,
  APPROVAL_KIND_WORDS,
  type CampaignFacts,
  type CampaignFactsAnswer,
  type Dict,
  type ViewProblem,
} from '@/components/funnel-runs/records';
import { loadApprovalRequest } from '@/lib/approval-requests';
import { getClientContext } from '@/lib/clients';
import { queryAll, queryOne } from '@/lib/db';
import { listFunnelDecisions, listFunnelEvents, listRunApprovals } from '@/lib/funnel-runs';

interface Viewer { tenantId: string; companyId: string; client: { id: string; name: string } }

/** The signed-in owner looking at this box's own client, or why the view stays shut. */
async function viewerOf(headers: Headers): Promise<Viewer | { problem: ViewProblem }> {
  const auth = await authenticate(new NextRequest('http://command-center.local/', { headers }));
  if ('response' in auth) return { problem: 'denied' };
  const { ctx, companyId } = auth.caller;
  // Every run on this box belongs to the box's own client, never to a remote one picked in the header.
  const picked = await getClientContext();
  if (picked && !picked.is_self) return { problem: 'other_client' };
  const company = queryOne<{ name: string }>('SELECT name FROM companies WHERE id = ?', [companyId]);
  return { tenantId: ctx.tenantId, companyId, client: { id: companyId, name: company?.name ?? picked?.name ?? companyId } };
}

/** The Campaign record's own fields: wrapped under `payload` when first registered, bare after a revision. */
function campaignOf(payloadJson: string): Dict {
  const parsed = dictOf(JSON.parse(payloadJson));
  return parsed.payload === undefined ? parsed : dictOf(parsed.payload);
}

export async function funnelRunExistsFor(headers: Headers): Promise<boolean> {
  const viewer = await viewerOf(headers);
  if ('problem' in viewer) return false;
  return Boolean(queryOne('SELECT 1 FROM funnel_runs WHERE company_id = ? LIMIT 1', [viewer.companyId]));
}

export interface CampaignListItem { runId: string; name: string; goal: string | null }

export async function listCampaignsFor(
  headers: Headers,
): Promise<{ client: string; campaigns: CampaignListItem[] } | { problem: ViewProblem }> {
  const viewer = await viewerOf(headers);
  if ('problem' in viewer) return viewer;
  const rows = queryAll<{ run_id: string; goal: string | null; payload_json: string }>(
    'SELECT run_id, goal, payload_json FROM funnel_runs WHERE company_id = ? ORDER BY created_at DESC, run_id ASC',
    [viewer.companyId],
  );
  return {
    client: viewer.client.name,
    campaigns: rows.map((row) => ({
      runId: row.run_id,
      name: safeLine(textOf(campaignOf(row.payload_json).offer_name) ?? row.goal ?? 'Campaign with no name yet'),
      goal: row.goal && safeLine(row.goal),
    })),
  };
}

export async function campaignFactsFor(headers: Headers, runId: string): Promise<CampaignFactsAnswer> {
  const viewer = await viewerOf(headers);
  if ('problem' in viewer) return { ok: false, problem: viewer.problem };
  const run = findRunForCompany(viewer.companyId, runId);
  if (!run) return { ok: false, problem: 'not_found' };

  const scope = { companyId: viewer.companyId, locationId: run.location_id };
  const row = queryOne<{ payload_json: string }>(
    'SELECT payload_json FROM funnel_runs WHERE company_id = ? AND campaign_run_id = ?',
    [viewer.companyId, run.campaign_run_id],
  );
  const events = listFunnelEvents(scope, run.run_id);
  const registered = campaignOf(row?.payload_json ?? '{}');
  // The events route stores a `run` event without touching the registration, so the higher revision wins.
  const told = dictOf(dictOf(latestEvent(events, 'run', 'campaign')?.body).campaign);
  const campaign = Number(told.revision) > Number(registered.revision ?? 0) ? told : registered;

  // An approval is known from the stage that waits on it, from its own stored copy, or both.
  const stored = new Map(listRunApprovals(scope, run.run_id).map((a) => [a.approval_id, a]));
  const asked = events.map((e) => textOf(e.approval_id)).filter((id) => id !== null);
  const approvals: CampaignFacts['approvals'] = [];
  for (const id of new Set([...asked, ...Array.from(stored.keys())])) {
    const request = loadApprovalRequest(viewer.tenantId, id);
    const copy = stored.get(id);
    if (!request && !copy) continue;
    // Only the stored copy can say a yes was taken back or replaced.
    const overruled = copy && ['revoked', 'superseded'].includes(copy.status);
    approvals.push({
      id,
      title: safeLine(request?.title ?? say(APPROVAL_KIND_WORDS, textOf(dictOf(copy?.request).kind))),
      status: overruled || !request ? copy!.status : request.status,
      decidedAt: request?.decided_at ?? textOf(copy?.decided_at),
      path: request?.path ?? null,
    });
  }

  return {
    ok: true,
    client: viewer.client,
    offer: textOf(campaign.offer_name),
    build: textOf(campaign.build_state),
    delivery: textOf(campaign.provider_delivery_state),
    experiment: textOf(campaign.experiment_state),
    practice: campaign.environment === 'test',
    // The same base and default as the file preview route.
    fileBase: process.env.WORKSPACE_BASE_PATH || '~/projects',
    approvals,
    decisions: listFunnelDecisions(scope, run.run_id).map((d) => ({
      verdict: d.verdict,
      reason: textOf(d.reason),
      decidedAt: textOf(d.decided_at),
    })),
  };
}
