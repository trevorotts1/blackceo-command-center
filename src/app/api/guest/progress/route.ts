import { NextRequest, NextResponse } from 'next/server';
import { readGuestApiInvitation } from '@/components/guest/progress/guest-access';
import { loadGuestProgress } from '@/components/guest/progress/guest-progress-data';
import type { GuestProgress } from '@/components/guest/progress/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * GET /api/guest/progress -> { progress }
 *
 * The guest's own receipt and progress, limited to the invitation the /guest
 * API session cookie was issued for (src/lib/guest/session.ts). Carries no
 * cost, no error detail and no other guest's contact details.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const invitation = readGuestApiInvitation(req);
  if (!invitation) {
    return NextResponse.json({ error: 'Not available' }, { status: 401, headers: NO_STORE });
  }
  const progress: GuestProgress = await loadGuestProgress(invitation, '');
  return NextResponse.json({ progress }, { headers: NO_STORE });
}
