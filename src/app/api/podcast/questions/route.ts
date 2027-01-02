import { NextRequest, NextResponse } from 'next/server';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { getQuestionLibraryState } from '@/lib/podcast/question-library';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/**
 * GET /api/podcast/questions
 *
 * Host question library state for the /podcast/questions screen: the latest
 * saved version, the version list, the chosen Duo question set, the four Duo
 * sets and the fixed Roundtable set, each question with its clip and
 * captions. A clip without captions comes back with usable false and no URL.
 * Signed-in hosts only.
 */
export function GET(req: NextRequest): NextResponse {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json({ error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }
  const result = getQuestionLibraryState();
  if (!result.ok) {
    return NextResponse.json(
      { error: 'The question library could not be read. Try again.' },
      { status: 500, headers: NO_STORE }
    );
  }
  return NextResponse.json(result.state, { headers: NO_STORE });
}
