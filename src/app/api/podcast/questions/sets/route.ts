import { NextRequest, NextResponse } from 'next/server';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { saveDuoSetChoice } from '@/lib/podcast/question-library';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/**
 * POST /api/podcast/questions/sets  { set }
 *
 * Choose the Duo question set for the show. Every save makes a new version
 * number; invitations made after this save record the new version.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json({ error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }
  let body: { set?: unknown } | null = null;
  try {
    body = (await req.json()) as { set?: unknown };
  } catch {
    body = null;
  }
  const result = saveDuoSetChoice(body?.set);
  if (!result.ok) {
    const status = result.error === 'unknown_question_set' ? 400 : 500;
    const message =
      result.error === 'unknown_question_set'
        ? 'Pick one of the Duo question sets.'
        : 'The choice could not be saved. Try again.';
    return NextResponse.json({ ok: false, error: result.error, message }, { status, headers: NO_STORE });
  }
  return NextResponse.json({ ok: true, version: result.version }, { headers: NO_STORE });
}
