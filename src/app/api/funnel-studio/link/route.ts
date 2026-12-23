import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';
import { cafSignInOnBox, sendCafSignInToApp } from '@/lib/funnel-studio-caf-link';
import { FunnelStudioError, loadFunnelStudioPairing, registeredFunnelStudioOwner } from '@/lib/funnel-studio-pair';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function answer(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

async function ownerOf(request: NextRequest): Promise<string | NextResponse> {
  try {
    const owner = registeredFunnelStudioOwner(await resolveTenantContext(request));
    return (
      owner ??
      answer({ error: 'owner_required', message: 'Only the signed-in registered owner can send the sign-in.' }, 403)
    );
  } catch (err) {
    if (err instanceof TenantAccessError) return answer({ error: 'tenant_identity_required' }, 403);
    throw err;
  }
}

/**
 * GET /api/funnel-studio/link — the names of the three Convert & Flow values
 * and whether each is on this box. Never a value.
 */
export async function GET(request: NextRequest) {
  const owner = await ownerOf(request);
  if (typeof owner !== 'string') return owner;
  if (!loadFunnelStudioPairing()) return answer({ error: 'not_connected', message: 'not connected' }, 409);
  return answer(cafSignInOnBox());
}

/**
 * POST /api/funnel-studio/link — the owner's yes: send the three values to the
 * app once, signed with the pairing key. The answer says only that it worked.
 */
export async function POST(request: NextRequest) {
  const owner = await ownerOf(request);
  if (typeof owner !== 'string') return owner;
  const body = (await request.json().catch(() => null)) as { owner_approved?: unknown } | null;
  if (body?.owner_approved !== true) {
    return answer({ error: 'owner_yes_needed', message: 'Say yes before the sign-in is sent.' }, 400);
  }
  try {
    await sendCafSignInToApp(owner);
    return answer({ linked: true }, 201);
  } catch (err) {
    if (err instanceof FunnelStudioError) return answer({ error: err.code, message: err.message }, err.status);
    return answer({ error: 'link_failed', message: 'The Convert & Flow sign-in could not be sent.' }, 500);
  }
}
