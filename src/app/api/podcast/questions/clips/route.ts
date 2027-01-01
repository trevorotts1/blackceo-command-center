import { NextRequest, NextResponse } from 'next/server';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { QUESTION_CLIP_MAX_BYTES, saveQuestionClip } from '@/lib/podcast/question-library';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

function json(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function statusForError(error: string): number {
  switch (error) {
    case 'clip_too_large':
      return 413;
    case 'audio_required':
      return 415;
    case 'unknown_question_set':
    case 'unknown_question':
    case 'clip_empty':
    case 'captions_too_long':
      return 400;
    default:
      return 500;
  }
}

function messageForError(error: string): string {
  switch (error) {
    case 'clip_too_large':
      return 'The clip is over 50 MB. Record a shorter clip and try again.';
    case 'audio_required':
      return 'That file is not audio. Record the question again.';
    case 'clip_empty':
      return 'The recording was empty. Record the question again.';
    case 'captions_too_long':
      return 'The captions are too long. Shorten them and try again.';
    case 'unknown_question':
    case 'unknown_question_set':
      return 'That question is not in the Duo question sets.';
    default:
      return 'The clip could not be saved. Try again.';
  }
}

/**
 * POST /api/podcast/questions/clips  (multipart: set, question_id, audio, optional captions)
 *
 * Record or replace one question clip. The size is checked from the file
 * descriptor before the bytes are read, and again after. A clip over 50 MB is
 * refused. With captions the clip is usable; without them it is stored
 * pending and cannot be used until captions are added. Saves a new version.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return json({ ok: false, error: 'Access unavailable' }, 401);
  }

  const declared = Number(req.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > QUESTION_CLIP_MAX_BYTES + 1024 * 1024) {
    return json({ ok: false, error: 'clip_too_large', message: messageForError('clip_too_large') }, 413);
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ ok: false, error: 'bad_request', message: 'Expected multipart/form-data' }, 400);
  }

  const questionId = form.get('question_id');
  const setKey = form.get('set');
  const audio = form.get('audio');
  const captionsRaw = form.get('captions');

  if (typeof questionId !== 'string' || questionId.trim().length === 0) {
    return json({ ok: false, error: 'unknown_question', message: messageForError('unknown_question') }, 400);
  }
  if (typeof setKey !== 'string' || setKey.trim().length === 0) {
    return json({ ok: false, error: 'unknown_question_set', message: messageForError('unknown_question_set') }, 400);
  }
  if (audio === null || typeof audio === 'string' || audio.size === 0) {
    return json({ ok: false, error: 'audio_required', message: messageForError('audio_required') }, 400);
  }
  const mime = (audio.type || '').toLowerCase().split(';')[0].trim();
  if (mime && !mime.startsWith('audio/')) {
    return json({ ok: false, error: 'audio_required', message: messageForError('audio_required') }, 415);
  }
  if (audio.size > QUESTION_CLIP_MAX_BYTES) {
    return json({ ok: false, error: 'clip_too_large', message: messageForError('clip_too_large') }, 413);
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await audio.arrayBuffer());
  } catch {
    return json({ ok: false, error: 'bad_request', message: 'The recording could not be read.' }, 400);
  }
  if (bytes.length > QUESTION_CLIP_MAX_BYTES) {
    return json({ ok: false, error: 'clip_too_large', message: messageForError('clip_too_large') }, 413);
  }

  const result = saveQuestionClip({
    setKey: setKey.trim(),
    questionId: questionId.trim(),
    bytes,
    mime: mime || 'audio/webm',
    captions: typeof captionsRaw === 'string' ? captionsRaw : null,
  });
  if (!result.ok) {
    return json({ ok: false, error: result.error, message: messageForError(result.error) }, statusForError(result.error));
  }
  return json(
    {
      ok: true,
      version: result.version,
      clipId: result.clipId,
      usable: result.usable,
      captions: result.captions,
    },
    201
  );
}
