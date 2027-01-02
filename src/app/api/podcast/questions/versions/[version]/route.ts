import { NextRequest, NextResponse } from 'next/server';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { getQuestionSetByVersion } from '@/lib/podcast/question-library';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/**
 * GET /api/podcast/questions/versions/[version]?set=<question set key>
 *
 * The question set exactly as it was saved at one version number: question
 * text, and for each question only a usable clip (one with captions) as a
 * clip URL with its captions. Older versions are immutable, so this is what a
 * guest invited with that version sees.
 */
export async function GET(
  req: NextRequest,
  props: { params: Promise<{ version: string }> }
): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json({ error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }
  const { version } = await props.params;
  const setKey = req.nextUrl.searchParams.get('set');
  const questionSet = getQuestionSetByVersion(version, setKey);
  if (!questionSet) {
    return NextResponse.json(
      { ok: false, error: 'version_not_found', message: 'That version does not exist.' },
      { status: 404, headers: NO_STORE }
    );
  }
  return NextResponse.json({ ok: true, questionSet }, { headers: NO_STORE });
}
