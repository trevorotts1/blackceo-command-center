import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';
import { countPendingApprovals, createApprovalRequest, listApprovalRequests } from '@/lib/approval-requests';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /api/approval-requests — the AGENT registers "this needs the owner's
 * yes" (MC_API_TOKEN bearer only; an owner session answers 403). The agent can
 * create and read requests; it has no door that decides one. The owner decides
 * on /approvals/<request_id>, which mints the launch approval record.
 */
export async function POST(request: NextRequest) {
  let ctx;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 });
    throw err;
  }
  let body: unknown;
  try { body = await request.json(); } catch { body = null; }
  if (process.env.AD_TO_TEXT_ISOLATED_HOST === '1') {
    const {profile, boundOrigin} = await import('@/lib/ad-to-text/store');
    try {
      const p = profile(ctx.companyId);
      boundOrigin(p, ctx);
      const b = body as Record<string,unknown>;
      const keys = ['kind','action','location_id','object_key','plan_sha256','title','summary'];
      if (!p.pilotOnly || ctx.subject !== 'operator:api' || !b || Object.keys(b).length !== keys.length ||
          !keys.every(k => typeof b[k] === 'string') || b.kind !== 'automation_write' ||
          b.action !== 'workflow-folder-create' || b.location_id !== p.locationId || b.object_key !== 'ZHC Ad to Text' ||
          b.title !== 'Create the Ad to Text workflow folder' ||
          b.summary !== 'Create one empty folder named ZHC Ad to Text in Automations for ' + p.locationName +
            ' in Convert and Flow Go High Level. This leaves workflows and phone settings unchanged and sends no messages.') {
        return NextResponse.json({error:'pilot_scope_required'}, {status:403});
      }
    } catch { return NextResponse.json({error:'pilot_scope_required'}, {status:403}); }
  }
  const result = createApprovalRequest(ctx, body);
  return NextResponse.json(result.payload, { status: result.status });
}

/**
 * GET /api/approval-requests?status=pending|all — list for this tenant. Both
 * the agent bearer and the verified owner may read. `pending_count` counts
 * unexpired pending requests (the dashboard badge).
 */
export async function GET(request: NextRequest) {
  let ctx;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 });
    throw err;
  }
  const status = request.nextUrl.searchParams.get('status') === 'pending' ? 'pending' : 'all';
  return NextResponse.json({
    requests: listApprovalRequests(ctx.tenantId, status),
    pending_count: countPendingApprovals(ctx.tenantId),
  });
}
