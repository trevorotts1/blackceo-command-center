import { NextRequest, NextResponse } from 'next/server';
import { sendEvent } from '@/lib/guest/events';
import { readGuestApiInvitation, resolveGuestTokenForDelete } from '@/components/guest/progress/guest-access';
import { readVoiceDeleteContext } from '@/components/guest/progress/guest-progress-data';
import type { DeleteVoiceReceipt } from '@/components/guest/progress/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };

function refusal(status: number, message: string): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: NO_STORE });
}

/**
 * POST /api/guest/delete-voice -> { requestedAt, dueAt, alreadyDeleted?, deletedAt? }
 *
 * "Delete my voice" (F35 step 5). Authenticates by the /guest API session or
 * by the private link token in the body. An expired link still works here on
 * purpose (F35 step 7): the guest can always ask for their recording to be
 * deleted. A replaced or unknown link is refused.
 *
 * The Command Center never changes a job row. This route only sends the event
 * voice_delete_requested through the shared sendEvent (src/lib/guest/events.ts);
 * the engine's delete_guest_samples.py --request does the deletion.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  let body: { token?: unknown } = {};
  try {
    const parsed = (await req.json()) as unknown;
    if (parsed && typeof parsed === 'object') body = parsed as { token?: unknown };
  } catch {
    body = {};
  }

  let invitation = readGuestApiInvitation(req);
  if (!invitation) {
    const link = resolveGuestTokenForDelete(typeof body.token === 'string' ? body.token : null);
    if (!link.invitation) {
      return refusal(410, 'This link is no longer available.');
    }
    invitation = link.invitation;
  }

  const ctx = readVoiceDeleteContext(invitation);

  if (ctx.alreadyDeleted) {
    const receipt: DeleteVoiceReceipt = {
      requestedAt: ctx.requestedAt,
      dueAt: ctx.dueAt,
      alreadyDeleted: true,
      deletedAt: ctx.deletedAt,
    };
    return NextResponse.json(receipt, { headers: NO_STORE });
  }
  if (ctx.alreadyRequested) {
    const receipt: DeleteVoiceReceipt = { requestedAt: ctx.requestedAt, dueAt: ctx.dueAt };
    return NextResponse.json(receipt, { headers: NO_STORE });
  }

  try {
    await sendEvent('voice_delete_requested', {
      job_id: invitation.jobId,
      contact_id: invitation.contactId,
      invitation_id: invitation.invitationId,
      sample_id: ctx.sampleId,
      requested_at: ctx.requestedAt,
      due_at: ctx.dueAt,
    });
  } catch {
    return refusal(503, 'We could not save your request just now. Please try again.');
  }

  const receipt: DeleteVoiceReceipt = { requestedAt: ctx.requestedAt, dueAt: ctx.dueAt };
  return NextResponse.json(receipt, { headers: NO_STORE });
}
