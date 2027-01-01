import { NextRequest, NextResponse } from 'next/server';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { readQuestionClipBytes } from '@/lib/podcast/question-library';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

function json(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * GET /api/podcast/questions/clips/[clipId]
 *
 * The host's recorded question audio. A clip cannot be used until it has
 * captions, so a clip without captions is refused with 409 captions_required.
 * The bytes come from the show's own question-library/clips/ folder.
 */
export async function GET(
  req: NextRequest,
  props: { params: Promise<{ clipId: string }> }
): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return json({ ok: false, error: 'Access unavailable' }, 401);
  }
  const { clipId } = await props.params;
  const found = readQuestionClipBytes(clipId);
  if (!found.ok) {
    if (found.error === 'captions_required') {
      return json({ ok: false, error: 'captions_required', message: 'Add captions before this clip can be used.' }, 409);
    }
    return json({ ok: false, error: 'clip_not_found' }, 404);
  }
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
