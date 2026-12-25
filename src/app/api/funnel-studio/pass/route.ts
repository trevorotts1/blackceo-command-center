import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';
import { notThePairedCompany } from '@/lib/funnel-studio-campaigns';
import {
  createFunnelStudioPass,
  FunnelStudioError,
  registeredFunnelStudioOwner,
} from '@/lib/funnel-studio-pair';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * POST /api/funnel-studio/pass — one 60-second pass for the signed-in
 * registered owner of the paired box. The request body is never read: the
 * company comes from the paired box and the owner from the verified identity,
 * so no input can change either. The pass is given to the paired company only.
 * Unpaired answers "not connected".
 */
export async function POST(request: NextRequest) {
  let ctx;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) {
      return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403, headers: NO_STORE });
    }
    throw err;
  }
  const identity = registeredFunnelStudioOwner(ctx);
  if (!identity) {
    return NextResponse.json(
      { error: 'owner_required', message: 'Only the signed-in registered owner gets a pass.' },
      { status: 403, headers: NO_STORE },
    );
  }

  try {
    const other = notThePairedCompany(ctx);
    if (other) return NextResponse.json(other, { status: 403, headers: NO_STORE });
    const pass = createFunnelStudioPass({ identity });
    return NextResponse.json(pass, { status: 200, headers: NO_STORE });
  } catch (err) {
    if (err instanceof FunnelStudioError) {
      const payload: Record<string, unknown> = { error: err.code, message: err.message };
      if (err.code === 'not_connected') payload.connected = false;
      return NextResponse.json(payload, { status: err.status, headers: NO_STORE });
    }
    return NextResponse.json(
      { error: 'pass_failed', message: 'A pass could not be made.' },
      { status: 500, headers: NO_STORE },
    );
  }
}
