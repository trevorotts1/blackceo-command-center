import { NextRequest, NextResponse } from 'next/server';
import { getGuestInvitationById } from '@/lib/guest/token';
import {
  logGuestInvitationOpened,
  markInvitationOpened,
  setGuestSessionCookies,
} from '@/lib/guest/session';
import { findInterviewInvitationForGuest } from '@/lib/guest/state';
import { readGuestApiInvitation } from '@/components/guest/progress/guest-access';
import { loadGuestProgress } from '@/components/guest/progress/guest-progress-data';
import type { GuestProgress } from '@/components/guest/progress/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };
const REDIRECT_HEADERS = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

function redirectTo(req: NextRequest, path: string): NextResponse {
  const res = NextResponse.redirect(new URL(path, req.url), 303);
  res.headers.set('Cache-Control', REDIRECT_HEADERS['Cache-Control']);
  res.headers.set('Referrer-Policy', REDIRECT_HEADERS['Referrer-Policy']);
  return res;
}

/**
 * GET /api/guest/progress -> { progress }
 *
 * The guest's own receipt and progress, limited to the invitation the /guest
 * API session cookie was issued for (src/lib/guest/session.ts). Carries no
 * cost, no error detail and no other guest's contact details.
 *
 * GET /api/guest/progress?continue=interview opens the interview for the guest
 * on this receipt. An interview link already holds an interview session; a
 * progress-purpose link does not, so the session is re-bound to the same
 * guest's own live interview invitation (same job and contact) before the
 * interview home opens. Never another guest, never another episode.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const invitation = readGuestApiInvitation(req);
  if (!invitation) {
    return NextResponse.json({ error: 'Not available' }, { status: 401, headers: NO_STORE });
  }
  if (req.nextUrl.searchParams.get('continue') === 'interview') {
    const current = getGuestInvitationById(invitation.invitationId);
    if (!current) {
      return NextResponse.json({ error: 'Not available' }, { status: 401, headers: NO_STORE });
    }
    if (current.purpose === 'interview') {
      return redirectTo(req, `/guest/${encodeURIComponent(current.invitation_id)}`);
    }
    const target = findInterviewInvitationForGuest(current.job_id, current.contact_id);
    if (!target) {
      return redirectTo(req, `/guest/${encodeURIComponent(current.invitation_id)}/progress`);
    }
    const res = redirectTo(req, `/guest/${encodeURIComponent(target.invitation_id)}`);
    if (!setGuestSessionCookies(res, target.invitation_id)) {
      return redirectTo(req, `/guest/${encodeURIComponent(current.invitation_id)}/progress`);
    }
    markInvitationOpened(target.invitation_id);
    logGuestInvitationOpened(target.invitation_id);
    return res;
  }
  const progress: GuestProgress = await loadGuestProgress(invitation, '');
  return NextResponse.json({ progress }, { headers: NO_STORE });
}
