/**
 * POST /api/guest/answers/transcribe
 *
 * The Say it mic for guest question screens. The guest's browser records the
 * spoken answer (2 minutes at most, enforced in the browser) and posts it here
 * as multipart field `audio`. This route forwards it to the same voice door
 * the interview feature uses, adding the X-Rescue-Secret header, and returns
 * the words as text. The text only ever lands in the guest's answer box so
 * they can fix names and wrong words before saving. Nothing is saved here and
 * no answer is submitted here.
 *
 * The guest session is checked first; turning audio into text then confirms
 * the invitation is still a live interview. The browser never sees the voice door
 * address or the secret. Every failure returns a short code (`voice_unavailable`,
 * `no_speech`, `too_long`, `voice_not_set_up`, `not_signed_in`, `forbidden`); the reason
 * goes to the server log, never the screen, and the guest's words are never
 * logged.
 *
 * GET returns { ok: true, maxSeconds } from the engine's voice-rules.json so
 * Say it stops at the rule length instead of a typed copy.
 *
 * Response: { ok: true, text } or { ok: false, error }.
 */

import { NextRequest, NextResponse } from 'next/server';
import { readGuestApiSession } from '@/lib/guest/session';
import { getGuestInvitationById } from '@/lib/guest/token';
import { GUEST_VOICE_MAX_BYTES, voiceRuleNumber } from '@/lib/guest/voice';
import { hydrateEnvVarsFromOpenClaw } from '@/lib/studio/provider-discovery';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

/** The fleet n8n door (workflow "BlackCEO | Box Voice Transcription"). Not a secret. */
const DEFAULT_STT_URL = 'https://main.blackceoautomations.com/webhook/box-voice-transcribe';
/** The shared transcription workflow refuses anything over the guest voice size cap (8 MiB). */
const MAX_AUDIO_BYTES = GUEST_VOICE_MAX_BYTES;
const UPSTREAM_TIMEOUT_MS = 30_000;
const SECRET_NAME = 'RESCUE_RANGERS_WEBHOOK_SECRET';

type VoiceError = 'voice_unavailable' | 'no_speech' | 'too_long' | 'voice_not_set_up' | 'invalid_request' | 'not_signed_in' | 'forbidden';

function fail(error: VoiceError, status: number): NextResponse {
  return NextResponse.json({ ok: false, error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * The session grant alone is not enough to turn a spoken answer into text:
 * the invitation row must still be a live interview, the same check the
 * answers route makes, so a replaced, expired or progress link is refused.
 */
function refuseClosedInterview(req: NextRequest): NextResponse | null {
  const session = readGuestApiSession(req);
  if (!session) return fail('not_signed_in', 401);
  const invitation = getGuestInvitationById(session.invitationId);
  if (!invitation) return fail('not_signed_in', 401);
  if (invitation.purpose !== 'interview') return fail('forbidden', 403);
  return null;
}

/** process.env first, then the OpenClaw secret stores (same reader as the interview mic). */
function voiceSecret(): string | null {
  if (!process.env[SECRET_NAME]) {
    try {
      hydrateEnvVarsFromOpenClaw([SECRET_NAME]);
    } catch {
      /* an unreadable store is the same as "not set" */
    }
  }
  const raw = (process.env[SECRET_NAME] || '').split(',')[0].trim();
  return raw || null;
}

/** GET: the longest a spoken answer may run, from the engine's voice-rules.json. */
export async function GET(req: NextRequest) {
  const session = readGuestApiSession(req);
  if (!session) return fail('not_signed_in', 401);
  return NextResponse.json(
    { ok: true, maxSeconds: voiceRuleNumber('spoken_answer_max_seconds', 120) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

export async function POST(req: NextRequest) {
  const refused = refuseClosedInterview(req);
  if (refused) return refused;

  // Refuse an oversized upload before reading it (multipart adds a little overhead).
  if (Number(req.headers.get('content-length') || 0) > MAX_AUDIO_BYTES + 64 * 1024) {
    return fail('too_long', 413);
  }

  let audio: File | null = null;
  try {
    const form = await req.formData();
    const entry = form.get('audio');
    if (entry && typeof entry === 'object' && 'arrayBuffer' in entry) audio = entry as File;
  } catch {
    return fail('invalid_request', 400);
  }
  if (!audio || audio.size === 0) return fail('no_speech', 422);
  if (audio.size > MAX_AUDIO_BYTES) return fail('too_long', 413);

  const secret = voiceSecret();
  if (!secret) {
    console.error(`[guest/answers/transcribe] ${SECRET_NAME} is not set on this box; spoken answers are off`);
    return fail('voice_not_set_up', 503);
  }

  const upstreamForm = new FormData();
  upstreamForm.append('audio', audio, audio.name || 'answer');

  let upstream: Response;
  try {
    upstream = await fetch(process.env.INTERVIEW_STT_URL || DEFAULT_STT_URL, {
      method: 'POST',
      headers: { 'X-Rescue-Secret': secret },
      body: upstreamForm,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (err) {
    console.error('[guest/answers/transcribe] the voice service did not answer', (err as Error)?.name);
    return fail('voice_unavailable', 503);
  }

  const data = (await upstream.json().catch(() => null)) as { text?: unknown } | null;
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (upstream.ok && text) {
    return NextResponse.json({ ok: true, text }, { headers: { 'Cache-Control': 'no-store' } });
  }
  console.error(`[guest/answers/transcribe] the voice service returned HTTP ${upstream.status}`);
  if (upstream.status === 422 || (upstream.ok && !text)) return fail('no_speech', 422);
  if (upstream.status === 413) return fail('too_long', 413);
  return fail('voice_unavailable', 503);
}
