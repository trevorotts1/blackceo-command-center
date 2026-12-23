/**
 * POST /api/tasks/bulk — Bulk operations on the kanban board.
 *
 * MR-45: adds multi-select support so the operator can move, archive, or
 * assign many cards in one request instead of N individual interactions.
 *
 * ACCEPTED operations:
 *   - "move":   move each selected task to a target status column.
 *   - "archive": soft-archive each selected task (stamp archived_at).
 *   - "assign":  assign each selected task to a single agent.
 *
 * The route processes each task independently — one failure does not abort the
 * rest. Results are enumerated per-task so the UI can revert individual cards
 * whose PATCH was rejected.
 *
 * Gates: bulk move carries no updated_by_agent_id, so the agent-only PATCH
 * gates do not apply — but the gates PATCH applies to operator moves DO:
 * the completion-evidence gate (T0-01) on any move into 'done', the SAME
 * evidence invariant on any move into 'review' (FIX 25 — review exists to have
 * artifacts QC'd; an evidence-less card in that column is queued for a QC run
 * that has nothing to read), the presentations no-skip proof gate (registered
 * process_certificate_sha) on a presentations task moved into 'done', and the
 * Triad Rule gate on any move out of 'backlog'. Bulk move is therefore never a
 * bypass of the invariants the single-card PATCH path protects.
 *
 * Body: { operation: "move" | "archive" | "assign", taskIds: string[], ...params }
 */

import { NextRequest, NextResponse } from 'next/server';
import { collectCompletionEvidence, noEvidenceMessage, type CompletionEvidence } from '@/lib/completion-evidence';
import { validateExecutionCompletion } from '@/lib/execution-attempts';
import { queryOne, run } from '@/lib/db';
import { broadcast } from '@/lib/events';
import { activeCardSql } from '@/lib/agents/active-card';
import { evaluatePresentationsCompletionGate } from '@/lib/presentations-cert-gate';
import { checkTriad } from '@/lib/sops';
import { recordStatusEvent } from '@/lib/task-lifecycle';
import type { Task, TaskStatus } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

interface BulkRequest {
  operation: 'move' | 'archive' | 'assign';
  taskIds: string[];
  /** Required for move: target status column. */
  targetStatus?: TaskStatus;
  /** Required for move into 'review' when the task has an execution: its id. */
  execution_id?: string;
  /** Required for assign: agent id to assign. */
  agentId?: string;
}

type TaskResult = {
  taskId: string;
  ok: boolean;
  title?: string;
  status?: string;
  error?: string;
};

/**
 * Review-flavored refusal. `noEvidenceMessage` is done-framed ("Cannot record
 * this task as done"), so this states the same requirement for the review door
 * in review's own words — it lives here rather than in task-lifecycle because
 * task-lifecycle's counterpart is module-private and this route must not pull
 * the whole lifecycle module in for one string.
 */
function completionEvidenceRefusal(taskId: string, evidence: CompletionEvidence): string {
  // ponytail: separate copy of lifecycle's reviewEvidenceRefusalMessage text; hoist both to one shared export if a third door needs it.
  const detail =
    evidence.rows.length === 0
      ? 'No deliverable of any kind is registered against this task.'
      : `Registered deliverables are all unreachable: ${evidence.problems.join('; ')}.`;
  return (
    `Cannot move this task to review: no completion evidence. ${detail} ` +
    `Review requires at least one registered, reachable deliverable — the same ` +
    `requirement done has (quality is the QC scorer's call, existence is not). ` +
    `Register one with POST /api/tasks/${taskId}/deliverables ` +
    `— {"deliverable_type":"file","title":"<name>","path":"<absolute path>"} for a produced file, ` +
    `or {"deliverable_type":"url","title":"<name>","path":"https://..."} for work that lives somewhere else.`
  );
}

export async function POST(request: NextRequest) {
  try {
    const body: BulkRequest = await request.json();

    if (!body.operation || !Array.isArray(body.taskIds) || body.taskIds.length === 0) {
      return NextResponse.json(
        { error: 'Missing required fields: operation, taskIds (non-empty array)' },
        { status: 400 },
      );
    }

    if (body.taskIds.length > 100) {
      return NextResponse.json(
        { error: 'Bulk operations are limited to 100 tasks at a time.' },
        { status: 400 },
      );
    }

    const { operation, taskIds } = body;
    const now = new Date().toISOString();
    const results: TaskResult[] = [];

    for (const taskId of taskIds) {
      try {
        const existing = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
        if (!existing) {
          results.push({ taskId, ok: false, error: 'Task not found' });
          continue;
        }

        switch (operation) {
          case 'move': {
            const targetStatus = body.targetStatus;
            if (!targetStatus) {
              results.push({ taskId, ok: false, error: 'targetStatus is required for move' });
              continue;
            }

            // Don't no-op move to same status
            if (existing.status === targetStatus) {
              results.push({
                taskId,
                ok: true,
                title: existing.title,
                status: targetStatus,
              });
              continue;
            }

            // This route is an operator convenience tool: it carries no
            // updated_by_agent_id, so the AGENT-only PATCH gates (blocked-field
            // gate N36, QC-authority/self-grade/score-on-record gates T0-42)
            // legitimately do not apply — those only fire for agent callers, and
            // the UI already refuses 'blocked' as a bulk target (it needs
            // per-task human fields).
            //
            // But TWO gates PATCH applies to OPERATOR moves too must hold here
            // as well, or bulk move becomes a bypass:
            //
            // 1. COMPLETION-EVIDENCE GATE (T0-01): every move into 'done' —
            //    from ANY source status, by ANY caller — requires a registered,
            //    reachable deliverable. Without this check a bulk move could
            //    mark evidence-less tasks done, which PATCH refuses.
            if (targetStatus === 'done') {
              const completion = collectCompletionEvidence(taskId);
              if (!completion.hasEvidence) {
                results.push({
                  taskId,
                  ok: false,
                  error: noEvidenceMessage(taskId, completion),
                });
                continue;
              }
            }

            // 1b. REVIEW EVIDENCE GATE (FIX 25, same invariant as `done` above).
            //    PATCH (validateExecutionCompletion), transition() (checkPreconditions
            //    BEFORE the operatorOverride bail-out) and the create path all
            //    require completion evidence to enter 'review'; this door had no
            //    such check, so a bulk move pushed evidence-less cards straight
            //    into the QC column. The execution-identity leg is the same helper
            //    PATCH calls — a stale/absent execution id on a task that HAS an
            //    execution is refused, a legacy task with none passes.
            if (targetStatus === 'review') {
              const identityError = validateExecutionCompletion(taskId, {
                executionId: body.execution_id,
              });
              if (identityError) {
                results.push({ taskId, ok: false, error: identityError });
                continue;
              }
              const completion = collectCompletionEvidence(taskId);
              if (!completion.hasEvidence) {
                results.push({
                  taskId,
                  ok: false,
                  error: completionEvidenceRefusal(taskId, completion),
                });
                continue;
              }
            }

            // 2. PRESENTATIONS NO-SKIP PROOF GATE: a presentations task moved to
            //    'done' requires a registered process_certificate_sha (same pure
            //    decision PATCH uses). Bulk move carries no presented cert, so the
            //    only legal path is stored-or-absent-department; without this check
            //    bulk move bypasses the cert gate entirely (F01).
            //
            //    PRES-022: the composed gate ALSO requires VERIFIED, CURRENT
            //    completion proof (the active verification receipt) — bulk move
            //    consumes the ONE gate every other status-changing path uses.
            if (targetStatus === 'done') {
              const certGate = evaluatePresentationsCompletionGate({
                taskId,
                department: existing.department,
                currentStatus: existing.status,
                targetStatus,
                storedCert: existing.process_certificate_sha,
                providedCert: null,
              });
              if (certGate.applies && !certGate.ok) {
                results.push({
                  taskId,
                  ok: false,
                  error: `${certGate.error} ${certGate.remediation ?? ''}`.trim(),
                });
                continue;
              }
            }

            // 3. TRIAD RULE GATE: leaving 'backlog' requires description +
            //    valid SOP + valid persona. PATCH evaluates this for operator
            //    moves too (and auto-resolves missing pieces in-band); bulk
            //    move does no auto-resolve, so it rejects and names what is
            //    missing. The operator can fix the card and retry, or move it
            //    individually (drag-drop auto-resolves via PATCH).
            if (existing.status === 'backlog') {
              const { missing } = checkTriad({
                description: existing.description,
                sop_id: existing.sop_id,
                persona_id: existing.persona_id,
              });
              if (missing.length > 0) {
                results.push({
                  taskId,
                  ok: false,
                  error: `Triad incomplete — cannot leave backlog (missing: ${missing.join(', ')}). Fix the task or move it individually.`,
                });
                continue;
              }
            }

            // U99-RAW-STATUS-WRITER: deliberate raw writer (NOT routed through
            // transition()). The bulk-move operator tool moves cards across
            // ARBITRARY columns in one request; routing through transition()
            // would subject each move to the legal-transition guard +
            // preconditions, which would reject legitimate operator repositioning
            // (e.g. done→inbox) the UI explicitly permits here. The two gates
            // that MUST hold for operator moves (completion-evidence on →done,
            // Triad on leaving backlog) are enforced manually above. Paired with
            // recordStatusEvent() below (DISP-10 thin variant) so the move still
            // lands a structured task_events audit row — this writer is NOT
            // unaudited.
            run('UPDATE tasks SET status = ?, updated_at = ?, last_progress_at = ? WHERE id = ?', [
              targetStatus, now, now, taskId,
            ]);

            // Structured task_events audit row (DISP-10 thin variant) — closes
            // the audit gap the raw writer would otherwise leave.
            recordStatusEvent(taskId, existing.status, targetStatus, {
              actor: 'bulk-move',
              reason: `bulk-moved to ${targetStatus}`,
            });

            // Write an audit event
            run(
              `INSERT INTO events (id, type, task_id, message, created_at)
               VALUES (?, 'task_status_changed', ?, ?, ?)`,
              [
                crypto.randomUUID(),
                taskId,
                `"${existing.title}" bulk-moved to ${targetStatus}`,
                now,
              ],
            );

            // Append to task_history if the table exists
            try {
              run(
                `INSERT INTO task_history (id, task_id, status_from, status_to, changed_at)
                 VALUES (?, ?, ?, ?, ?)`,
                [crypto.randomUUID(), taskId, existing.status, targetStatus, now],
              );
            } catch {
              // pre-migration-027 DB — skip
            }

            const updated = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
            if (updated) broadcast({ type: 'task_updated', payload: updated });

            results.push({ taskId, ok: true, title: existing.title, status: targetStatus });
            break;
          }

          case 'archive': {
            // Idempotent: COALESCE keeps the original archived_at.
            run(
              'UPDATE tasks SET archived_at = COALESCE(archived_at, ?), updated_at = ? WHERE id = ?',
              [now, now, taskId],
            );

            const updated = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
            if (updated) broadcast({ type: 'task_updated', payload: updated });

            results.push({ taskId, ok: true, title: existing.title, status: 'archived' });
            break;
          }

          case 'assign': {
            const agentId = body.agentId;
            if (!agentId) {
              results.push({ taskId, ok: false, error: 'agentId is required for assign' });
              continue;
            }

            // Verify agent exists and is a live card
            const agent = queryOne<{ id: string; name: string }>(
              `SELECT a.id, a.name FROM agents a WHERE a.id = ? AND ${activeCardSql('a')}`,
              [agentId],
            );
            if (!agent) {
              results.push({ taskId, ok: false, error: `Agent ${agentId} not found or no longer active` });
              continue;
            }

            run('UPDATE tasks SET assigned_agent_id = ?, updated_at = ? WHERE id = ?', [
              agentId, now, taskId,
            ]);

            // Write an assignment event
            run(
              `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
               VALUES (?, 'task_assigned', ?, ?, ?, ?)`,
              [
                crypto.randomUUID(),
                agentId,
                taskId,
                `"${existing.title}" bulk-assigned to ${agent.name}`,
                now,
              ],
            );

            const updated = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
            if (updated) broadcast({ type: 'task_updated', payload: updated });

            results.push({
              taskId,
              ok: true,
              title: existing.title,
              status: `assigned to ${agent.name}`,
            });
            break;
          }

          default:
            results.push({ taskId, ok: false, error: `Unknown operation: ${operation}` });
        }
      } catch (err) {
        results.push({
          taskId,
          ok: false,
          error: (err as Error).message ?? 'Unknown error',
        });
      }
    }

    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;

    return NextResponse.json({
      operation,
      total: results.length,
      ok: okCount,
      failed: failCount,
      results,
    });
  } catch (error) {
    console.error('[bulk] Failed to process bulk operation:', error);
    return NextResponse.json({ error: 'Failed to process bulk operation' }, { status: 500 });
  }
}
