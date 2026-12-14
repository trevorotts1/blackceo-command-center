/**
 * Owner-message-id oracle (FIX-1 CC side).
 *
 * The authoritative owner-approval source for phase-skip authenticity. A phase
 * skip in the presentations engine is authentic ONLY when its owner_msg_id
 * resolves to a REAL owner-authored message row in Command Center
 * task_activities. Presence of a string in phase_skip_approvals.json is never
 * proof — the live E2E forged "e2e-test-002" and it authorized 9+ skips
 * (ERRORS-DETECTED E1 / R1).
 *
 * Owner-authored messages are the rows written by
 * POST /api/tasks/[id]/messages with sender === 'owner', which land in
 * task_activities as activity_type = 'owner_message' (see
 * src/app/api/tasks/[id]/messages/route.ts). They carry NO agent_id — an owner
 * message is a human write, never an agent write. This is the ONLY writer of
 * the 'owner_message' type in the codebase, so the type is the complete,
 * exclusive marker of an owner-authored message.
 *
 * The read is served to the engine through GET /api/tasks/[id]/messages/
 * owner-ids (the route in this package), which returns a plain JSON array of id
 * strings. The engine's cc_board.list_owner_message_ids() treats a non-200 or a
 * non-array response as UNDETERMINED and fails CLOSED (a skip that cannot be
 * proven authentic is DENIED), so this route must stay 200+array on success and
 * 404 only for an unknown task.
 *
 * listOwnerMessageIds is the reusable, side-effect-free query so both the route
 * and tests share ONE implementation.
 */

import { queryAll, queryOne } from '@/lib/db';

/**
 * Resolve a task to the set of REAL owner-authored message ids in CC
 * task_activities.
 *
 * Owner-authored messages are identified by activity_type = 'owner_message'
 * (the exclusive marker the messages POST route writes for sender === 'owner').
 * Returns the ids as a sorted, de-duplicated array of non-empty strings.
 * Returns an EMPTY array when the task exists but has no owner messages, or
 * when no rows match — never throws.
 *
 * Callers must NOT use the return value to conclude "the task is unknown": a
 * nonexistent task and a task with no owner messages both yield []. The route
 * layers task-existence on top (404 vs 200 []) so the engine can distinguish
 * "oracle knows this task, it has no owner messages" from "no such task".
 */
export function listOwnerMessageIds(taskId: string): string[] {
  if (!taskId || !String(taskId).trim()) return [];

  const rows = queryAll<{ id: string }>(
    `SELECT id
       FROM task_activities
      WHERE task_id = ? AND activity_type = 'owner_message'
      ORDER BY created_at ASC`,
    [taskId],
  );

  const ids = new Set<string>();
  for (const row of rows) {
    const id = row?.id;
    if (typeof id === 'string' && id.trim()) ids.add(id.trim());
  }
  // Array.from, not spread — the repo tsconfig leaves `target` at the ES5
  // default, where `[...set]` needs --downlevelIteration. Array.from is emitted
  // without it and reads identically.
  return Array.from(ids).sort();
}

/**
 * Z13 — one owner message's authoritative approval envelope.
 *
 * The presentation engine must prove not just that a message id is REAL but
 * WHAT it approved, on WHICH task, in WHICH thread, at WHICH phase/revision and
 * WHEN (ZHC Z13 B2/B3). This returns exactly that record for ONE message and
 * nothing else, so a caller cannot enumerate a task's messages through it.
 *
 * The owner test is NOT restated: the id must be a member of
 * listOwnerMessageIds(taskId), the one definition of "owner-authored".
 *
 * Fields CC can attest truthfully:
 *   id, task_id, text, created_at   — the task_activities row itself.
 *   company_id                      — the task's workspace company, else the
 *                                     durable ingest identity, else null.
 *   thread                          — the task's originating channel/chat
 *                                     (tasks.requester_channel/_chat_id).
 *   phase, revision                 — only when the message row's own metadata
 *                                     carries them; null otherwise (never
 *                                     invented from the task's current state).
 *
 * Returns null for an unknown/foreign/non-owner message — the caller must not
 * be able to tell "wrong id" from "not yours" from "not an owner message".
 */
export interface OwnerMessageEnvelope {
  id: string;
  task_id: string;
  company_id: string | null;
  thread: { channel: string | null; chat_id: string | null };
  phase: string | null;
  revision: string | null;
  created_at: string;
  text: string;
}

export function getOwnerMessageEnvelope(
  taskId: string,
  messageId: string,
): OwnerMessageEnvelope | null {
  const tid = String(taskId ?? '').trim();
  const mid = String(messageId ?? '').trim();
  if (!tid || !mid) return null;
  // One definition of owner: the message must be in the oracle's set.
  if (!listOwnerMessageIds(tid).includes(mid)) return null;

  const row = queryOne<{
    id: string;
    task_id: string;
    message: string;
    metadata: string | null;
    created_at: string;
    workspace_company_id: string | null;
    requester_channel: string | null;
    requester_chat_id: string | null;
  }>(
    `SELECT a.id, a.task_id, a.message, a.metadata, a.created_at,
            w.company_id AS workspace_company_id,
            t.requester_channel, t.requester_chat_id
       FROM task_activities a
       JOIN tasks t ON t.id = a.task_id
       LEFT JOIN workspaces w ON w.id = t.workspace_id
      WHERE a.id = ? AND a.task_id = ? AND a.activity_type = 'owner_message'`,
    [mid, tid],
  );
  if (!row) return null;

  // Company: the task's workspace company, else the durable ingest identity
  // stamped at creation (task_request_keys), else null. Never guessed.
  let companyId = row.workspace_company_id;
  if (!companyId) {
    const key = queryOne<{ company_id: string }>(
      'SELECT company_id FROM task_request_keys WHERE task_id = ? ORDER BY rowid LIMIT 1',
      [tid],
    );
    companyId = key?.company_id ?? null;
  }

  // phase/revision come from the message's OWN metadata when the writer
  // recorded them; absent means null, never the task's current state.
  let phase: string | null = null;
  let revision: string | null = null;
  if (row.metadata) {
    try {
      const meta = JSON.parse(row.metadata) as Record<string, unknown>;
      if (typeof meta.phase_id === 'string' && meta.phase_id.trim()) phase = meta.phase_id.trim();
      const rev = meta.revision;
      if (typeof rev === 'string' && rev.trim()) revision = rev.trim();
      else if (typeof rev === 'number' && Number.isFinite(rev)) revision = String(rev);
    } catch {
      /* malformed metadata attests nothing */
    }
  }

  return {
    id: row.id,
    task_id: row.task_id,
    company_id: companyId ?? null,
    thread: { channel: row.requester_channel ?? null, chat_id: row.requester_chat_id ?? null },
    phase,
    revision,
    created_at: row.created_at,
    text: row.message,
  };
}
