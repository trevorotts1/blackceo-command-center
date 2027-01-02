import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getGuestInvitationById, type GuestInvitation } from '@/lib/guest/token';
import { readGuestApiSession } from '@/lib/guest/session';
import { sendEvent } from '@/lib/guest/events';
import {
  GUEST_VOICE_MAX_BYTES,
  GUEST_VOICE_TMP_MAX_BYTES,
  GUEST_VOICE_WORDING_VERSION,
  allowGuestVoiceUpload,
  directorySizeBytes,
  guestVoiceTmpDir,
  guestVoiceTmpRoot,
  isSafeInvitationId,
  readGuestSampleState,
} from '@/lib/guest/voice';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
};

function json(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function currentInvitation(req: NextRequest): GuestInvitation | null {
  const session = readGuestApiSession(req);
  if (!session) return null;
  return getGuestInvitationById(session.invitationId);
}

function extensionFor(mime: string): string {
  const lowered = mime.toLowerCase();
  if (lowered.includes('mp4') || lowered.includes('m4a') || lowered.includes('aac')) return 'm4a';
  if (lowered.includes('ogg')) return 'ogg';
  if (lowered.includes('wav')) return 'wav';
  return 'webm';
}

/**
 * GET /api/guest/voice
 *
 * What the engine last reported for the signed-in guest's sample
 * (podcast_speakers.sample_state). The voice page shows Saved only when the
 * engine reports the sample as stored (ready), and the quiet-clip message when
 * the engine reports failed.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const invitation = currentInvitation(req);
  if (!invitation) return json({ ok: false, error: 'session_required' }, 401);
  const state = readGuestSampleState(invitation.job_id, invitation.contact_id);
  return json({ ok: true, state, stored: state === 'ready' });
}

/**
 * POST /api/guest/voice  (multipart: audio + consent)
 *
 * Checks the /guest session (an interview invitation only: a progress link
 * never uploads), the checkbox ("I am 18 or older and I say yes"), the 8 MB
 * size cap and the limit of 5 uploads per invitation per hour. The clip is
 * saved to guest-voice-tmp/<invitation_id>/ beside the job database through a
 * temporary file renamed into place, file mode 600, with a meta.json holding
 * the time, the wording version and the sha256. An earlier take is replaced
 * only once the new clip is in place. The folder tree is refused when it is
 * over 200 MB. Then the event voice_uploaded is sent (file first, then the
 * podcast hook).
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const invitation = currentInvitation(req);
  if (!invitation) return json({ ok: false, error: 'session_required' }, 401);
  if (invitation.purpose !== 'interview') return json({ ok: false, error: 'forbidden' }, 403);

  const declared = Number(req.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > GUEST_VOICE_MAX_BYTES + 1024 * 1024) {
    return json({ ok: false, error: 'too_large' }, 413);
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ ok: false, error: 'bad_request' }, 400);
  }

  const consent = form.get('consent');
  if (consent !== 'yes') return json({ ok: false, error: 'consent_required' }, 400);

  const audio = form.get('audio');
  if (audio === null || typeof audio === 'string' || audio.size === 0) {
    return json({ ok: false, error: 'audio_required' }, 400);
  }
  const mime = (audio.type || '').toLowerCase();
  if (mime && !mime.startsWith('audio/')) {
    return json({ ok: false, error: 'audio_required' }, 415);
  }
  if (audio.size > GUEST_VOICE_MAX_BYTES) return json({ ok: false, error: 'too_large' }, 413);

  const invitationId = invitation.invitation_id;
  if (!isSafeInvitationId(invitationId)) return json({ ok: false, error: 'invalid_invitation' }, 400);

  if (!allowGuestVoiceUpload(invitationId)) {
    return json({ ok: false, error: 'too_many_uploads' }, 429);
  }

  const tmpRoot = guestVoiceTmpRoot();
  if (directorySizeBytes(tmpRoot) + audio.size > GUEST_VOICE_TMP_MAX_BYTES) {
    return json({ ok: false, error: 'storage_full' }, 507);
  }

  let bytes: Buffer;
  try {
    bytes = Buffer.from(await audio.arrayBuffer());
  } catch {
    return json({ ok: false, error: 'bad_request' }, 400);
  }
  if (bytes.length > GUEST_VOICE_MAX_BYTES) return json({ ok: false, error: 'too_large' }, 413);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const dir = guestVoiceTmpDir(invitationId);
  const fileName = `voice.${extensionFor(mime)}`;
  const clipPath = path.join(dir, fileName);
  const metaPath = path.join(dir, 'meta.json');
  // Write the new take and its meta to temporary files in the same folder,
  // then rename both into place. The earlier good clip stays until the new
  // one has landed, so a mid-write failure never loses the previous take.
  const stamp = `${process.pid}.${Date.now()}`;
  const tmpClip = path.join(dir, `.${fileName}.${stamp}.tmp`);
  const tmpMeta = path.join(dir, `.meta.json.${stamp}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(tmpClip, bytes, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpClip, 0o600);
    const meta = {
      uploaded_at: new Date().toISOString(),
      wording_version: GUEST_VOICE_WORDING_VERSION,
      sha256,
      bytes: bytes.length,
      mime: mime || 'audio/webm',
      file: fileName,
      invitation_id: invitationId,
      consented: true,
    };
    fs.writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmpMeta, 0o600);
    fs.renameSync(tmpClip, clipPath);
    fs.renameSync(tmpMeta, metaPath);
    // One clip per invitation: an earlier take kept under another extension
    // is removed only after the new clip and its meta are in place.
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith('voice.') && entry !== fileName) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    }
  } catch {
    for (const tmp of [tmpClip, tmpMeta]) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* temp file cleanup is best effort */
      }
    }
    return json({ ok: false, error: 'save_failed' }, 500);
  }

  await sendEvent('voice_uploaded', {
    invitation_id: invitationId,
    contact_id: invitation.contact_id,
    job_id: invitation.job_id,
    sha256,
    bytes: bytes.length,
    wording_version: GUEST_VOICE_WORDING_VERSION,
  });

  return json({ ok: true, state: 'uploaded' });
}
