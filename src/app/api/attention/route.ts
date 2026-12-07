import { NextRequest, NextResponse } from 'next/server';
import { resolveLaunchAccess, TenantAccessError } from '@/lib/auth/tenant-context';
import { listAttention } from '@/lib/attention';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * GET /api/attention — the one "waiting on you" list (E7). Read-only union of
 * pending approvals, open questions, campaigns awaiting approval, social posts
 * parked or failed, and launch stages blocked. Both the agent bearer and the
 * verified owner may read. Reading never counts as a reminder and writes
 * nothing.
 *
 * Response: { count, items: [{ key, source, code, title, text, plain_ok,
 *   plain_problems, actions, link, since }] }
 */
export async function GET(request: NextRequest) {
  let scope;
  try {
    scope = await resolveLaunchAccess(request);
  } catch (err) {
    if (err instanceof TenantAccessError) return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403 });
    throw err;
  }
  const list = listAttention({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    sharedHost: scope.sharedHost,
  });
  return NextResponse.json(list);
}
