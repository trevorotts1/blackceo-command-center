/**
 * CEO delegation sweep (B8 — OPTIONAL safety net).
 *
 * Inbound tasks are now routed by content IN-PROCESS at create time
 * (createTaskCore → routeTask), so most tasks never land unassigned on the CEO
 * in the first place. This sweep is the safety net for the residue: tasks that
 * were created before this fix shipped, created with routing disabled, or that
 * scored to the CEO/master only because no agents existed yet at create time.
 *
 * It periodically takes backlog/unassigned tasks sitting in the CEO workspace,
 * re-runs routeTask() across ALL departments, and re-homes any that score above
 * a confidence threshold into the matching department + agent (broadcasting
 * `task_updated` so the card moves). Tasks that don't clear the threshold stay
 * on the CEO for genuine human/exec decisions — that's the safe fallback, so
 * the CEO is a dispatcher, not a dumping ground.
 *
 * QC-fail re-dispatch (v4.12.0):
 * Also sweeps backlog tasks that have been kicked back by the QC scorer
 * (they have a `department` set and a `[QC-FAIL]` marker in description).
 * These tasks know their target department, so routeTask is run with the
 * original department hint to re-assign the right specialist.
 *
 * PAUSED BY DEFAULT (SWEEP-01): intake-advance-sweep now owns board
 * advancement (including CEO-stranded re-homing). This legacy safety net is
 * opt-in — it runs ONLY when CEO_DELEGATION_SWEEP_ENABLED=1 (or =true). Its
 * JOBS entry stays registered so re-enabling needs no code change.
 */

import { queryAll, run, queryOne } from '@/lib/db';
import { broadcast } from '@/lib/events';
import { routeTask } from '@/lib/routing/department-router';
import { resolveDeptSlugForWrite } from '@/lib/routing/resolve-dept-slug-for-write';
import { autoDispatchTask, planningInProgressSql } from '@/lib/task-dispatcher';
import { blockDispatchIfOwnerKilled, loadKilledAtDefensive } from '@/lib/owner-killed';
import { ensureCampaignForTask } from '@/lib/campaigns';
import { v4 as uuidv4 } from 'uuid';
import type { Task } from '@/lib/types';

// Minimum routing score required to re-home a task off the CEO. Below this we
// leave it on the CEO for a human exec decision.
const CONFIDENCE_THRESHOLD = parseFloat(process.env.CEO_DELEGATION_MIN_SCORE || '1');

// ── FIX 38b: engine-owned cards are NOT re-homable / re-dispatchable ─────────
// A card whose ingest `source` is an ENGINE source (build_deck / build_deck_phase)
// is owned by the Presentations engine, which sequences its own phases. The
// delegation sweep used to select those rows from the CEO workspace and from the
// QC-fail backlog query and re-home + re-dispatch them, making a SECOND executor
// race the live engine run (MASTER Fix 38, R5B §F1/§E.1). Both SELECTs below
// must therefore exclude them.
//
// Column guard: `tasks.source` arrives with migration 089. On a pre-089 box the
// clause is omitted entirely (all rows are NULL-source legacy tasks and remain
// eligible exactly as before) instead of throwing "no such column". File-local
// helpers, same shape as the sibling sweeps (intake-advance-sweep,
// backlog-redispatch-sweep) so the vocabulary cannot drift.
const ENGINE_OWNED_SOURCES = ['build_deck', 'build_deck_phase', 'podcast-engine', 'ad-campaign', 'funnel-campaign', 'ad-to-text-system'] as const;

function tasksHaveSourceColumn(): boolean {
  try {
    const cols = queryAll<{ name: string }>('PRAGMA table_info(tasks)', []);
    return cols.some((c) => c.name === 'source');
  } catch {
    return false;
  }
}

function engineSourceExclusionClause(): string {
  if (!tasksHaveSourceColumn()) return '';
  const list = ENGINE_OWNED_SOURCES.map(() => '?').join(',');
  return `AND (t.source IS NULL OR t.source NOT IN (${list}))`;
}

function engineSourceExclusionParams(): string[] {
  return tasksHaveSourceColumn() ? [...ENGINE_OWNED_SOURCES] : [];
}

interface CeoTaskRow {
  id: string;
  title: string;
  description: string | null;
  priority: Task['priority'];
  workspace_id: string;
  department: string | null;
  /** Non-null when task was kicked back by QC scorer (has [QC-FAIL] marker). */
  qc_reroute_attempts: number | null;
}

export async function runCeoDelegationSweep(): Promise<{ skippedReason?: string }> {
  // SWEEP-01: PAUSED BY DEFAULT. Opt in per box with CEO_DELEGATION_SWEEP_ENABLED=1.
  // Previously this only skipped on an explicit =0, so it ran at default even
  // though the CHANGELOG claimed it stayed paused.
  if (
    process.env.CEO_DELEGATION_SWEEP_ENABLED !== '1' &&
    process.env.CEO_DELEGATION_SWEEP_ENABLED !== 'true'
  ) {
    return { skippedReason: 'ceo-delegation paused (opt in with CEO_DELEGATION_SWEEP_ENABLED=1)' };
  }

  // W8.2 anti-furnace: never re-select a task that has hit the dispatch attempt
  // cap or is still inside its exponential-backoff window. Pairs with the same
  // guards in autoDispatchTask + the intake-advance/backlog sweeps.
  const dispatchCap = Math.max(1, parseInt(process.env.MAX_DISPATCH_ATTEMPTS || '5', 10));
  const nowIso = new Date().toISOString();
  // SWEEP-04: complete the 4-part anti-furnace SELECT that backlog-redispatch
  // already uses — a QC re-route cap, a dispatch-attempt cap, a backoff window,
  // and (below) a 120s grace + master exclusion. Grace stops a just-created
  // CEO-stranded task from being re-homed + re-dispatched before its first
  // attempt has had time to land.
  const cap = parseInt(process.env.QC_MAX_REROUTES || '3', 10);
  const graceSeconds = parseInt(process.env.CEO_DELEGATION_GRACE_SECONDS || '120', 10);
  const graceCutoff = new Date(Date.now() - graceSeconds * 1000).toISOString();

  // ── 1. CEO-workspace stranded tasks (original behavior) ─────────────────
  const ceoWorkspaceIds = (queryAll<{ id: string }>(
    `SELECT id FROM workspaces WHERE LOWER(slug) IN ('ceo','dept-ceo') OR id = 'dept-ceo' OR id = 'ceo'`
  )).map((w) => w.id);

  const ceoTasks: CeoTaskRow[] = [];
  if (ceoWorkspaceIds.length > 0) {
    const placeholders = ceoWorkspaceIds.map(() => '?').join(',');
    // SWEEP-04: full anti-furnace SELECT — QC re-route cap + dispatch cap +
    // backoff + grace window + master exclusion (via LEFT JOIN, for symmetry
    // with branch 2 / backlog-redispatch; branch-1 tasks are unassigned so the
    // exclusion is a no-op here but keeps the two branches structurally aligned).
    // FIX 38b: + engine-source exclusion (params bound right after the cap).
    const sourceExclusion = engineSourceExclusionClause();
    const rows = queryAll<CeoTaskRow>(
      `SELECT t.id, t.title, t.description, t.priority, t.workspace_id, t.department, t.qc_reroute_attempts
       FROM tasks t
       LEFT JOIN agents a ON t.assigned_agent_id = a.id
       WHERE t.workspace_id IN (${placeholders})
         AND t.status = 'backlog'
         AND t.assigned_agent_id IS NULL
         AND (t.qc_reroute_attempts IS NULL OR t.qc_reroute_attempts < ?)
         ${sourceExclusion}
         AND (t.dispatch_attempts IS NULL OR t.dispatch_attempts < ?)
         AND (t.next_dispatch_eligible_at IS NULL OR t.next_dispatch_eligible_at <= ?)
         AND (a.is_master IS NULL OR a.is_master = 0)
         AND NOT ${planningInProgressSql('t')}
         AND t.updated_at <= ?`,
      [...ceoWorkspaceIds, cap, ...engineSourceExclusionParams(), dispatchCap, nowIso, graceCutoff],
    );
    ceoTasks.push(...rows);
  }

  // ── 2. Returned and QC-fail backlog tasks from ANY department ─────────────
  // Covers two sources:
  //   (a) QC-fail tasks (original v4.12.0 addition): kicked back by the QC scorer.
  //   (b) Worker handback tasks (N36 / SOP-01): returned via the
  //       return-to-orchestrator endpoint (description contains '[HANDBACK' or
  //       '[STALE-RETURN'). These have qc_reroute_attempts > 0 and a structured
  //       problem note the re-router reads.
  //
  // Escalation cap: tasks with qc_reroute_attempts >= cap (default 3) are not
  // re-routed -- they already carry a task_escalated event. We skip them here
  // so they stay visible in Backlog for human triage and do not re-loop.
  // SWEEP-04: also add the 120s grace window + master exclusion so this branch
  // matches backlog-redispatch's full anti-furnace SELECT (cap already present).
  // FIX 38b: + engine-source exclusion — a QC-returned engine phase card stays
  // engine-owned; re-homing it to a specialist makes a second executor.
  const qcSourceExclusion = engineSourceExclusionClause();
  const qcFailTasks = queryAll<CeoTaskRow>(
    `SELECT t.id, t.title, t.description, t.priority, t.workspace_id, t.department, t.qc_reroute_attempts
     FROM tasks t
     LEFT JOIN agents a ON t.assigned_agent_id = a.id
     WHERE t.status = 'backlog'
       AND t.qc_reroute_attempts > 0
       AND t.qc_reroute_attempts < ?
       AND t.archived_at IS NULL
       ${qcSourceExclusion}
       AND (t.dispatch_attempts IS NULL OR t.dispatch_attempts < ?)
       AND (t.next_dispatch_eligible_at IS NULL OR t.next_dispatch_eligible_at <= ?)
       AND (a.is_master IS NULL OR a.is_master = 0)
       AND NOT ${planningInProgressSql('t')}
       AND t.updated_at <= ?`,
    [cap, ...engineSourceExclusionParams(), dispatchCap, nowIso, graceCutoff],
  );

  // Merge: de-duplicate by id (a CEO-workspace QC-fail task would appear in both).
  const seenIds = new Set<string>();
  const allTasks: CeoTaskRow[] = [];
  for (const t of [...ceoTasks, ...qcFailTasks]) {
    if (!seenIds.has(t.id)) {
      seenIds.add(t.id);
      allTasks.push(t);
    }
  }

  if (allTasks.length === 0) return {};

  for (const task of allTasks) {
    try {
      // FIX-17 / Error 12 / Rule R12: an OWNER-KILLED task (killed_at column OR
      // the "OWNER KILLED" note marker) is terminal-for-dispatch. This re-homing
      // sweep must not re-route or re-dispatch it — autoDispatchTask's own
      // GUARD 4b is the backstop, but this check stops the route + task_dispatched
      // write that happen before it. Re-fetch killed_at defensively (the row
      // SELECT may predate migration 123); the description text marker is always
      // present in the row.
      if (blockDispatchIfOwnerKilled(
        { id: task.id, title: task.title, killed_at: loadKilledAtDefensive(task.id), description: task.description },
        'ceo-delegation-sweep',
      )) {
        console.warn(
          `[ceo-delegation] task ${task.id} is OWNER-KILLED (Rule R12) — excluded from re-homing/re-dispatch; task stays dead`,
        );
        continue;
      }

      const isQcFail = (task.qc_reroute_attempts ?? 0) > 0;

      // Route across ALL departments (workspace_id: null) so the task can be
      // delegated DOWN. For QC-fail tasks, pass the known department hint so
      // the router re-selects the right specialist.
      const routing = await routeTask({
        title: task.title,
        description: task.description || '',
        priority: task.priority,
        workspace_id: null,
        department: task.department || undefined,
      });

      if (!routing) {
        if (isQcFail) {
          console.warn(`[ceo-delegation] QC-fail re-dispatch: no route found for "${task.title}" (${task.id}) — stays in backlog`);
        }
        continue;
      }
      if (routing.score < CONFIDENCE_THRESHOLD) continue;
      if (!isQcFail && /^(dept-)?(ceo|com)$/i.test(routing.department.trim())) continue; // CEO/COM — leave for human

      const now = new Date().toISOString();
      // G8-KANBAN fix: assign agent + department but LEAVE status at backlog.
      // Pre-setting status='in_progress' here tripped autoDispatchTask GUARD 3
      // (SKIP_STATUSES includes 'in_progress'), so the OpenClaw invocation below
      // returned before chat.send — card moved but the agent never ran.
      // autoDispatchTask is the sole authority for the backlog → in_progress flip
      // and only flips after chat.send succeeds (mirrors createTaskCore). If
      // dispatch aborts, the task stays assigned-in-backlog and the
      // backlog-redispatch sweep retries it.
      // The card moves to the chosen agent's workspace: an assignee in another workspace is never dispatched.
      const workspaceId = routing.workspaceId ?? task.workspace_id;
      run(
        `UPDATE tasks SET assigned_agent_id = ?, department = ?, workspace_id = ?, updated_at = ? WHERE id = ?`,
        [routing.agentId, resolveDeptSlugForWrite(routing.department), workspaceId, now, task.id],
      );
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          'task_dispatched',
          routing.agentId,
          task.id,
          isQcFail
            ? `QC-fail re-dispatch (attempt ${task.qc_reroute_attempts}): ${routing.reason}`
            : `CEO delegation: ${routing.reason}`,
          now,
        ],
      );
      // W8.4: feed the re-homed card onto its department's campaign board.
      ensureCampaignForTask(task.id, {
        workspaceId,
        department: routing.department,
        title: task.title,
      });

      const updated = queryOne<Task>(
        `SELECT t.*, aa.name as assigned_agent_name, aa.avatar_emoji as assigned_agent_emoji
         FROM tasks t LEFT JOIN agents aa ON t.assigned_agent_id = aa.id WHERE t.id = ?`,
        [task.id],
      );
      if (updated) broadcast({ type: 'task_updated', payload: updated });
      console.log(
        `[ceo-delegation] ${isQcFail ? 'QC-fail re-dispatch' : 'Re-homed'} task ${task.id} ("${task.title}") → ${routing.agentName} (${routing.department})`,
      );

      // AUTO-DISPATCH (v4.14.0): fire OpenClaw invocation after re-homing.
      // Guards inside autoDispatchTask handle master/CEO skip + status checks.
      void autoDispatchTask(task.id, 'ceo-delegation-sweep');
    } catch (err) {
      console.warn(`[ceo-delegation] Sweep failed for task ${task.id}:`, (err as Error).message);
    }
  }
  return {};
}
