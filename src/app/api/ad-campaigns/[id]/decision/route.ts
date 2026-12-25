import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { answerRunDecision } from '@/lib/ad-campaigns';
import { resolveTenantContext, TenantAccessError } from '@/lib/auth/tenant-context';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * POST /api/ad-campaigns/[id]/decision - a "Needs you" button on a Drama Studio run's card (U23).
 * `[id]` = the run (== campaigns.id).
 *
 * Who may press it: whoever is signed in to the board. src/middleware.ts guards this route like
 * every other one the board calls: a verified sign-in plus the signed CSRF cookie, or the bearer
 * (a shared dashboard passes the owner's press on with it). It is NOT on the bearer-only list, or
 * the owner's own browser would be refused. The same identity check runs here once more, because
 * an answer can be a yes to spending money.
 */
const PressSchema = z.object({
  decision_id: z.string().min(1).max(80),
  answer: z.string().min(1).max(500),
  change_words: z.string().max(2000).nullish(),
});

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    await resolveTenantContext(request);
  } catch (err) {
    if (!(err instanceof TenantAccessError)) throw err;
    return NextResponse.json({ saved: false, say: 'Please sign in again to answer.' }, { status: 403 });
  }
  const press = PressSchema.safeParse(await request.json().catch(() => null));
  if (!press.success) {
    return NextResponse.json({ saved: false, say: 'I did not catch that. Tap one of the answers on the card.' }, { status: 400 });
  }
  const { id } = await params;
  const { status, ...body } = answerRunDecision(id, press.data);
  return NextResponse.json(body, { status });
}
