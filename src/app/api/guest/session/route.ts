import { NextRequest, NextResponse } from 'next/server';
import { getPodcastReadDb } from '@/lib/podcast/db';
import { verifyGuestToken } from '@/lib/guest/token';
import {
  findConnectInvitation,
  guestSessionConfigured,
  logGuestInvitationOpened,
  markInvitationOpened,
  setGuestSessionCookies,
} from '@/lib/guest/session';
import { sendEvent } from '@/lib/guest/events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
};

function json(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function latestInvitationForContact(contactId: string): { invitation_id: string; job_id: string } | null {
  const db = getPodcastReadDb();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        'SELECT invitation_id, job_id FROM podcast_invitations WHERE contact_id = ? ORDER BY created_at DESC LIMIT 1',
      )
      .get(contactId) as { invitation_id: string; job_id: string } | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * GET /api/guest/session?token=<raw>
 *
 * The first valid open of a private invitation link. The guest page sends the
 * browser here, the token is verified and traded for the 2 hour /guest session
 * cookie, and the browser lands on the invitation home. A missing, unknown,
 * expired or replaced token is refused (the page renders the expired-link
 * notice itself before ever calling this).
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const token = req.nextUrl.searchParams.get('token') ?? '';
  const invitation = verifyGuestToken(token);
  if (!invitation) return json({ ok: false, error: 'invalid_link' }, 401);

  const landing = new URL(`/guest/${encodeURIComponent(token)}`, req.url);
  const res = NextResponse.redirect(landing, 303);
  res.headers.set('Cache-Control', NO_STORE['Cache-Control']);
  res.headers.set('Referrer-Policy', NO_STORE['Referrer-Policy']);
  if (!setGuestSessionCookies(res, invitation.invitation_id)) {
    return json({ ok: false, error: 'session_unavailable' }, 503);
  }
  // First open wins: best effort on the link path too, so the connect screen
  // stops offering a session for an invitation the guest already opened.
  markInvitationOpened(invitation.invitation_id);
  logGuestInvitationOpened(invitation.invitation_id);
  return res;
}

/**
 * POST /api/guest/session
 *
 * Three bodies, all JSON:
 *   { token }                     trade a valid private link token for the
 *                                 session cookie (same as GET, no redirect);
 *   { contact_id }                the connect screen's poll: a session only
 *                                 when the contact's invitation was created in
 *                                 the last 15 minutes and never opened. First
 *                                 open wins; every other case answers
 *                                 { ready: false };
 *   { contact_id, action: 'resend' }  sends the event invite_resend_requested.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  let body: { token?: unknown; contact_id?: unknown; action?: unknown } | null = null;
  try {
    body = (await req.json()) as { token?: unknown; contact_id?: unknown; action?: unknown };
  } catch {
    body = null;
  }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'bad_request' }, 400);

  const contactId = typeof body.contact_id === 'string' ? body.contact_id.trim() : '';
  const action = typeof body.action === 'string' ? body.action.trim() : '';
  const token = typeof body.token === 'string' ? body.token : '';

  // 1. Private link token -> session.
  if (token) {
    const invitation = verifyGuestToken(token);
    if (!invitation) return json({ ok: false, error: 'invalid_link' }, 401);
    const res = json({ ok: true, invitation_id: invitation.invitation_id });
    if (!setGuestSessionCookies(res, invitation.invitation_id)) {
      return json({ ok: false, error: 'session_unavailable' }, 503);
    }
    markInvitationOpened(invitation.invitation_id);
    logGuestInvitationOpened(invitation.invitation_id);
    return res;
  }

  if (!contactId || contactId.length < 4 || contactId.length > 128) {
    return json({ ok: false, ready: false, error: 'contact_required' }, 400);
  }

  // 2. Send it again: the guest asked for the private link again.
  if (action === 'resend') {
    const invitation = latestInvitationForContact(contactId);
    const result = await sendEvent('invite_resend_requested', {
      contact_id: contactId,
      invitation_id: invitation?.invitation_id,
      job_id: invitation?.job_id,
    });
    return json({ ok: true, event_id: result.event_id });
  }

  // 3. The connect screen's poll.
  if (!guestSessionConfigured()) return json({ ok: false, ready: false, error: 'session_unavailable' }, 503);
  const invitation = findConnectInvitation(contactId);
  if (!invitation) return json({ ok: true, ready: false });

  // The first open wins: only one caller can move the invitation to opened.
  if (!markInvitationOpened(invitation.invitation_id)) {
    return json({ ok: true, ready: false });
  }
  const res = json({ ok: true, ready: true, invitation_id: invitation.invitation_id });
  if (!setGuestSessionCookies(res, invitation.invitation_id)) {
    return json({ ok: false, ready: false, error: 'session_unavailable' }, 503);
  }
  logGuestInvitationOpened(invitation.invitation_id);
  return res;
}
