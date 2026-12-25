import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';
import { campaignsOnBox, moveCampaigns, ownCompany } from '@/lib/funnel-studio-campaigns';
import { cafSignInOnBox, sendCafSignInToApp } from '@/lib/funnel-studio-caf-link';
import { FunnelStudioError, loadFunnelStudioPairing, registeredFunnelStudioOwner } from '@/lib/funnel-studio-pair';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function answer(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/** Several companies can share one Command Center: once it is paired, only the paired company's own owner gets past this. */
async function ownerOf(request: NextRequest): Promise<string | NextResponse> {
  try {
    const ctx = await resolveTenantContext(request);
    const owner = registeredFunnelStudioOwner(ctx);
    if (!owner) return answer({ error: 'owner_required', message: 'Only the signed-in registered owner can do this.' }, 403);
    const pairing = loadFunnelStudioPairing();
    if (pairing && ctx.companyId !== ownCompany(pairing)) {
      return answer({ error: 'move_other_company', message: 'That is not the company this Command Center is connected to the app for.' }, 403);
    }
    return owner;
  } catch (err) {
    if (err instanceof TenantAccessError) return answer({ error: 'tenant_identity_required' }, 403);
    return failed(err, 'The Funnel Studio connection on this box could not be read.');
  }
}

function failed(err: unknown, message: string): NextResponse {
  if (err instanceof FunnelStudioError) return answer({ error: err.code, message: err.message }, err.status);
  return answer({ error: 'link_failed', message }, 500);
}

/** A box with no campaign has nothing to say yes to, so the app is told so right after the link; support can then switch it on. */
async function nothingToMove(): Promise<boolean> {
  try {
    const box = await campaignsOnBox();
    if (box.moved) return true;
    if (box.campaigns + box.pages + box.quizzes > 0) return false;
    await moveCampaigns();
    return true;
  } catch {
    return false; // the link stands; the card asks about the campaigns next and says there what is wrong
  }
}

/**
 * GET /api/funnel-studio/link — the names of the three Convert & Flow values
 * and whether each is on this box. Never a value. With ?what=campaigns: how
 * many campaigns this box holds.
 */
export async function GET(request: NextRequest) {
  const owner = await ownerOf(request);
  if (typeof owner !== 'string') return owner;
  if (!loadFunnelStudioPairing()) return answer({ error: 'not_connected', message: 'not connected' }, 409);
  if (new URL(request.url).searchParams.get('what') !== 'campaigns') return answer(cafSignInOnBox());
  try {
    return answer(await campaignsOnBox());
  } catch (err) {
    return failed(err, 'The campaigns on this box could not be counted.');
  }
}

/**
 * POST /api/funnel-studio/link — the owner's yes: send the values to the
 * app once, signed with the pairing key. The answer says only that it worked.
 * With what: 'campaigns': move this box's campaigns into the app.
 */
export async function POST(request: NextRequest) {
  const owner = await ownerOf(request);
  if (typeof owner !== 'string') return owner;
  const body = (await request.json().catch(() => null)) as { owner_approved?: unknown; what?: unknown } | null;
  if (body?.owner_approved !== true) {
    return answer({ error: 'owner_yes_needed', message: 'Say yes before anything is sent.' }, 400);
  }
  if (body.what === 'campaigns') {
    try {
      await moveCampaigns();
      return answer({ moved: true });
    } catch (err) {
      return failed(err, 'The campaigns could not be moved.');
    }
  }
  try {
    await sendCafSignInToApp(owner);
  } catch (err) {
    return failed(err, 'The Convert & Flow sign-in could not be sent.');
  }
  return answer({ linked: true, nothing_to_move: await nothingToMove() }, 201);
}
