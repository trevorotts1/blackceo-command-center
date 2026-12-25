import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';
import { notThePairedCompany } from '@/lib/funnel-studio-campaigns';
import {
  funnelStudioAppAnswers,
  funnelStudioConnectionStatus,
  FunnelStudioError,
  pairFunnelStudio,
  registeredFunnelStudioOwner,
} from '@/lib/funnel-studio-pair';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * GET /api/funnel-studio/pair — whether this Command Center is paired, and
 * `app_ready: true` when the app has an address and answers there.
 * Safe fields only; the private half is never returned. Once paired, the answer
 * is given to the paired company only.
 */
export async function GET(request: NextRequest) {
  let ctx;
  try {
    ctx = await resolveTenantContext(request);
  } catch (err) {
    if (err instanceof TenantAccessError) {
      return NextResponse.json({ error: 'tenant_identity_required' }, { status: 403, headers: NO_STORE });
    }
    throw err;
  }
  if (!registeredFunnelStudioOwner(ctx)) {
    return NextResponse.json(
      { error: 'owner_required', message: 'Only the signed-in registered owner can connect Funnel Studio.' },
      { status: 403, headers: NO_STORE },
    );
  }
  const other = notThePairedCompany(ctx);
  if (other) return NextResponse.json(other, { status: 403, headers: NO_STORE });
  const ready = await funnelStudioAppAnswers();
  return NextResponse.json({ ...funnelStudioConnectionStatus(), ...(ready ? { app_ready: true } : {}) }, { status: 200, headers: NO_STORE });
}

/**
 * POST /api/funnel-studio/pair — paste the one-time code. The company and the
 * owner come from the app's pairing answer and the signed-in owner; no input
 * to this route can set either.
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
  if (!registeredFunnelStudioOwner(ctx)) {
    return NextResponse.json(
      { error: 'owner_required', message: 'Only the signed-in registered owner can connect Funnel Studio.' },
      { status: 403, headers: NO_STORE },
    );
  }

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json(
      { error: 'invalid_body', message: 'Paste the one-time code from Funnel Studio.' },
      { status: 400, headers: NO_STORE },
    );
  }
  const code = typeof (body as Record<string, unknown>).code === 'string' ? (body as Record<string, unknown>).code as string : '';

  try {
    const pairing = await pairFunnelStudio({ code });
    return NextResponse.json(
      {
        connected: true,
        box_id: pairing.box_id,
        company_id: pairing.company_id,
        app_address: pairing.app_address,
        box_address: pairing.box_address,
        paired_at: pairing.paired_at,
      },
      { status: 201, headers: NO_STORE },
    );
  } catch (err) {
    if (err instanceof FunnelStudioError) {
      return NextResponse.json(
        { error: err.code, message: err.message },
        { status: err.status, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { error: 'pairing_failed', message: 'Funnel Studio could not be connected.' },
      { status: 500, headers: NO_STORE },
    );
  }
}
