/**
 * GET /api/guest/answers/clip/[clipId]
 *
 * The host's recorded question clip for a guest question screen (card F34
 * step 5). The host clip route (src/app/api/podcast/questions/clips/[clipId])
 * needs a Command Center login, which guests never have, so this guest route
 * serves the same audio behind the 2-hour guest session
 * (src/lib/guest/session.ts).
 *
 * A guest can hear only a clip that is in the question set at the version
 * saved on their own invitation: the clip id must appear among that guest's
 * own questions, and the bytes come from readQuestionClipBytes (F56). A clip
 * the host replaces later gets a new clip id, so an invitation already out
 * keeps the clip it was invited with. The raw token is never read or logged.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getGuestInvitationById } from '@/lib/guest/token';
import { readGuestApiSession } from '@/lib/guest/session';
import { readQuestionClipBytes } from '@/lib/podcast/question-library';
import { loadGuestQuestionContext } from '@/components/guest/questions/question-context';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

function json(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export async function GET(
  req: NextRequest,
  props: { params: Promise<{ clipId: string }> },
): Promise<NextResponse> {
  const session = readGuestApiSession(req);
  if (!session) return json({ ok: false, error: 'not_signed_in' }, 401);

  const invitation = getGuestInvitationById(session.invitationId);
  if (!invitation) return json({ ok: false, error: 'not_signed_in' }, 401);
  if (invitation.purpose !== 'interview') return json({ ok: false, error: 'forbidden' }, 403);

  const { clipId } = await props.params;
  const context = loadGuestQuestionContext(invitation);
  const allowed = context.questions.some((q) => typeof q.clipId === 'string' && q.clipId === clipId);
  if (!allowed) return json({ ok: false, error: 'clip_not_found' }, 404);

  const found = readQuestionClipBytes(clipId);
  if (!found.ok) return json({ ok: false, error: 'clip_not_found' }, 404);

  return new NextResponse(new Uint8Array(found.bytes), {
    status: 200,
    headers: {
      'Content-Type': found.mime || 'audio/webm',
      'Content-Length': String(found.bytes.length),
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline',
    },
  });
}
