/**
 * POST /api/interview/transcribe
 *
 * The interview mic. The owner's browser records the answer (MediaRecorder)
 * and posts it here as multipart field `audio`. This server forwards it to the
 * fleet's n8n voice door, adding the X-Rescue-Secret header from the box's own
 * secret store, and returns the words as text. The text only ever lands in the
 * answer box: this route saves nothing and never submits an answer.
 *
 * The browser never sees the n8n address or the secret. Every failure returns
 * a short code (`voice_unavailable`, `no_speech`, `too_long`,
 * `voice_not_set_up`); the reason goes to the server log, never the screen.
 *
 * Response: { ok: true, text } or { ok: false, error }.
 */

import { NextRequest, NextResponse } from 'next/server';
import { resolveInterviewTenant, refuseUnverifiedTenant } from '@/lib/interview/tenant';
import { hydrateEnvVarsFromOpenClaw } from '@/lib/studio/provider-discovery';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

/** The fleet n8n door (workflow "BlackCEO | Box Voice Transcription"). Not a secret. */
const DEFAULT_STT_URL = 'https://main.blackceoautomations.com/webhook/box-voice-transcribe';
/** The shared transcription workflow refuses anything over 8 MiB. */
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;
const SECRET_NAME = 'RESCUE_RANGERS_WEBHOOK_SECRET';

type VoiceError = 'voice_unavailable' | 'no_speech' | 'too_long' | 'voice_not_set_up' | 'invalid_request';

function fail(error: VoiceError, status: number): NextResponse {
  return NextResponse.json({ ok: false, error }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** process.env first, then the OpenClaw secret stores (same reader as every other key). */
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

export async function POST(req: NextRequest) {
  const tenant = await resolveInterviewTenant(req);
  const refusedTenant = refuseUnverifiedTenant(tenant);
  if (refusedTenant) return refusedTenant;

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
    console.error(`[interview/transcribe] ${SECRET_NAME} is not set on this box; voice answers are off`);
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
    console.error('[interview/transcribe] the voice service did not answer', (err as Error)?.name);
    return fail('voice_unavailable', 503);
  }

  const data = (await upstream.json().catch(() => null)) as { text?: unknown } | null;
  const text = typeof data?.text === 'string' ? data.text.trim() : '';
  if (upstream.ok && text) {
    return NextResponse.json({ ok: true, text }, { headers: { 'Cache-Control': 'no-store' } });
  }
  console.error(`[interview/transcribe] the voice service returned HTTP ${upstream.status}`);
  if (upstream.status === 422 || (upstream.ok && !text)) return fail('no_speech', 422);
  if (upstream.status === 413) return fail('too_long', 413);
  return fail('voice_unavailable', 503);
}
