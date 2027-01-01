import { NextRequest, NextResponse } from 'next/server';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { saveClipCaptions } from '@/lib/podcast/question-library';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

function json(body: Record<string, unknown>, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * POST /api/podcast/questions/clips/[clipId]/captions  { captions }
 *
 * Add or change captions on one question clip. A clip cannot be used without
 * captions, so an empty text is refused. Every save makes a new version.
 */
export async function POST(
  req: NextRequest,
  props: { params: Promise<{ clipId: string }> }
): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return json({ ok: false, error: 'Access unavailable' }, 401);
  }
  const { clipId } = await props.params;
  let body: { captions?: unknown } | null = null;
  try {
    body = (await req.json()) as { captions?: unknown };
  } catch {
    body = null;
  }
  const result = saveClipCaptions({ clipId, captions: body?.captions });
  if (!result.ok) {
    if (result.error === 'clip_not_found') {
      return json({ ok: false, error: result.error, message: 'That clip was not found. Reload the page.' }, 404);
    }
    if (result.error === 'captions_required') {
      return json({ ok: false, error: result.error, message: 'Type the captions before saving. A clip cannot be used without them.' }, 400);
    }
    if (result.error === 'captions_too_long') {
      return json({ ok: false, error: result.error, message: 'The captions are too long. Shorten them and try again.' }, 400);
    }
    return json({ ok: false, error: result.error, message: 'The captions could not be saved. Try again.' }, 500);
  }
  return json({ ok: true, version: result.version });
}
