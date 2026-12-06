/**
 * POST /api/tasks/[id]/tell-support — E5: the client asks support to fix a card.
 *
 * The card face (BlockedPanel) offers this next to Try again on a stop whose
 * reason E2's table assigns to "support". One tap sends ONE escalation through
 * the existing Rescue Rangers path, marked client-requested so the board-
 * housekeeping mute in notify.ts does not drop it. A second tap inside 15
 * minutes sends nothing — the guard is a durable events row, so it survives a
 * restart and two concurrent taps (stop-card.escalateClientStopToSupport).
 *
 * Any team member already allowed to act on this box may use it (decision D3's
 * default): the route sits behind the same board session as every other task
 * action and adds no new auth of its own.
 */
import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { escalateClientStopToSupport } from '@/lib/stop-card';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const task = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id]);
    if (!task) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }
    if (task.status !== 'blocked') {
      return NextResponse.json(
        { error: 'Only a stopped card can ask for support', detail: `Task ${id} is '${task.status}'` },
        { status: 409 },
      );
    }
    const sent = escalateClientStopToSupport(id);
    return NextResponse.json({ success: true, escalated: sent, duplicate: !sent });
  } catch (err) {
    return NextResponse.json(
      { error: 'Could not reach support', detail: (err as Error).message },
      { status: 500 },
    );
  }
}
