/**
 * Owner-message-id oracle route (FIX-1 CC side).
 *
 * GET /api/tasks/[id]/messages/owner-ids
 *
 * The authoritative owner-approval source for the presentations engine's phase
 * skip (FIX-1). Returns the ids of the REAL owner-authored messages for a task,
 * read from task_activities where activity_type = 'owner_message' (the type the
 * messages POST route writes for sender === 'owner').
 *
 * Contract with the engine's cc_board.list_owner_message_ids():
 *   - 200 + JSON array of id strings on success (sorted, de-duplicated).
 *   - 404 only when the task does not exist.
 *   - An existing task with no owner messages returns 200 + [] — the engine
 *     must treat an empty set as "no authentic approvals exist", never as an
 *     oracle failure.
 *
 * A forged owner_msg_id (e.g. the live E2E's "e2e-test-002") is simply not in
 * the returned set — the engine's load_skip_approvals then raises
 * AF-FORGED-APPROVAL and the build FAILS. The route itself is read-only: it
 * never writes, never broadcasts, and never mutates task state.
 *
 * Auth: external callers are bearer-gated by the global middleware (MC_API_TOKEN)
 * exactly like every other /api read route; this route is NOT in the webhook
 * family, so it needs no x-webhook-signature HMAC. Same-origin board reads pass
 * the same-origin passthrough.
 */

import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { listOwnerMessageIds, getOwnerMessageEnvelope } from '@/lib/owner-message-ids';
import { resolveActiveCompanyId } from '@/lib/company';
import { tenantTaskWhere } from '@/lib/presentation-tenant-scope';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

interface RouteParams {
  params: Promise<{ id: string }>;
}

// GET /api/tasks/[id]/messages/owner-ids — real owner-authored message ids
//
// Z13 (B2): `?message_id=<id>` opts in to the single-message envelope — the
// authoritative owner identity, company, original thread, phase, revision,
// time and the owner's actual wording for ONE message. The default response
// (no query parameter) stays the bare sorted array of id strings every
// existing client already reads, byte for byte.
//
// The single-message lookup is scoped, not enumerable: it answers for one id
// on one task, and any id that is not an owner message on THIS task is the
// same 404 as an unknown id. It is also tenant-scoped (same ownership
// predicate the owner-messages read uses), so a foreign task is 404.
export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;

    const task = queryOne<{ id: string }>('SELECT id FROM tasks WHERE id = ?', [id]);
    if (!task) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    const messageId = request.nextUrl.searchParams.get('message_id')?.trim();
    if (messageId) {
      // Tenant scope: a foreign task answers exactly like an unknown one.
      const own = tenantTaskWhere(resolveActiveCompanyId());
      const owned = queryOne<{ id: string }>(
        `SELECT t.id FROM tasks t WHERE t.id = ? AND ${own.sql}`,
        [id, ...own.params],
      );
      if (!owned) {
        return NextResponse.json({ error: 'Message not found' }, { status: 404 });
      }
      const envelope = getOwnerMessageEnvelope(id, messageId);
      if (!envelope) {
        return NextResponse.json({ error: 'Message not found' }, { status: 404 });
      }
      return NextResponse.json(envelope);
    }

    const ids = listOwnerMessageIds(id);
    return NextResponse.json(ids);
  } catch (error) {
    console.error('[owner-ids:GET]', error);
    return NextResponse.json({ error: 'Failed to fetch owner message ids' }, { status: 500 });
  }
}
