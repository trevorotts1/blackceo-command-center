/**
 * heal-phantom-assignments.ts — C-03 + C-04 (skill6-v2 U34/U35).
 *
 * THE PROBLEM (Stuck-card-pattern S2, class (a) — "fake agent"):
 *   `autoDispatchTask` used to load the task's `assigned_agent_id`, find no
 *   matching `agents` row, and silently `console.warn` + return — no event,
 *   no `recordDispatchFailure`, no backoff, no block, no operator alert. The
 *   card kept its phantom `assigned_agent_id` forever; `intake-advance`
 *   re-selects it every ~2 minutes and re-skipped it forever — a quiet loop,
 *   invisible on the board (task-dispatcher.ts:426-436 pre-fix).
 *
 *   A phantom id can appear even though `tasks.assigned_agent_id` carries a
 *   `REFERENCES agents(id)` clause and the app runs with
 *   `PRAGMA foreign_keys = ON`, because: (i) SQLite only enforces a REFERENCES
 *   clause that was baked into the table's ORIGINAL `CREATE TABLE` — a box
 *   whose `tasks` table predates the clause never enforces it; (ii) migrations
 *   legitimately run windows with `PRAGMA foreign_keys = OFF`
 *   (db/migrations.ts); (iii) raw SQL / manual DB surgery bypasses the API
 *   route's own FK-safe path entirely.
 *
 * THE FIX — ONE shared healing primitive, used by THREE call sites so every
 * phantom assignment produces the SAME durable, queryable event vocabulary
 * regardless of how it was discovered:
 *
 *   1. `autoDispatchTask`'s own real-time "agent not found" branch
 *      (task-dispatcher.ts) — catches a phantom the instant a dispatch
 *      attempt actually touches it. LOUD (console.error + one events row +
 *      one SYSTEM notify), SELF-HEALING (clears the phantom id instead of
 *      hard-blocking), CAPPED (the CAS-guarded UPDATE only fires the event
 *      once per phantom-id-instance — a losing race writes nothing).
 *   2. `intake-advance-sweep`'s per-tick tail — proactively heals any
 *      advanceable-status phantom BEFORE that tick's selection query runs, so
 *      a phantom introduced after this fix ships (raw SQL, a restored
 *      backup, a foreign-keys-off migration window) is healed AND re-routed
 *      within the SAME tick.
 *   3. `scripts/heal-phantom-assignments.ts` — a one-time idempotent sweep
 *      over every non-done, non-archived task in the database (broader scope
 *      than #2, which only looks at the advanceable-status subset).
 *
 * WHY UN-ASSIGNING (not blocking) IS THE RIGHT FIX:
 *   Unlike the `no_specialist_runtime` hold (task-dispatcher.ts, C-06 — a
 *   department genuinely has NO OpenClaw runtime and needs a human to wire
 *   one), a phantom `assigned_agent_id` is immediately, mechanically
 *   recoverable: NULL it and `routeTask()` (department-router.ts) — which
 *   only ever returns REAL agent rows — re-routes the card on the very next
 *   `intake-advance` tick. Hard-blocking it would just trade one silent stall
 *   (skip forever) for another (blocked forever, waiting on a human who has
 *   nothing to fix). The `events` row is the permanent, honest record of what
 *   was removed and why — never discarded, never silently overwritten.
 */

import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import { getDb, run, queryOne, queryAll, transaction } from '@/lib/db';
import { broadcast } from '@/lib/events';
import type { Task } from '@/lib/types';

/** The exact event `type` every phantom-assignment heal writes. */
export const PHANTOM_HEALED_EVENT_TYPE = 'phantom_agent_healed';
/** The exact `metadata.reason` every phantom-assignment heal writes. */
export const PHANTOM_HEALED_REASON = 'assigned_agent_missing';
/**
 * Z26/B3 — the reason written when the assigned agent ROW still exists but the
 * roster reconciled it away (`agents.is_active = 0`, migration 189). Same
 * primitive, same CAS, same event type; only the reason distinguishes "no row
 * at all" from "retired row kept for history". Historic attribution (the agent
 * row, every comment/attachment/question/delivery row) is untouched — only
 * `assigned_agent_id` is cleared so the card re-routes to a live successor.
 */
export const PHANTOM_RETIRED_REASON = 'assigned_agent_retired';

/**
 * Heal ONE task's phantom assignment.
 *
 * CAS-guarded with optimistic locking: the UPDATE's WHERE clause matches
 * `assigned_agent_id = deadAgentId` (the exact stale value the caller
 * observed) AND optionally `updated_at = expectedUpdatedAt` (the row
 * snapshot timestamp from the batch SELECT). When a concurrent operation
 * modifies the row between SELECT and UPDATE — whether it cleared the
 * assignment, reassigned it to a different agent, or rewrote the phantom
 * id itself — the `updated_at` bump invalidates the snapshot and the CAS
 * loses cleanly: UPDATE matches 0 rows, writes NO duplicate event, and
 * returns `false`.
 *
 * Without the `updated_at` guard on the batch path, a concurrent re-assign
 * to a DIFFERENT phantom id between the SELECT and per-row heal could slip
 * past the `assigned_agent_id`-only WHERE clause — the row would carry a
 * new phantom that the batch scan already passed, requiring another sweep
 * tick to catch (the TOCTOU oscillation described in MR-33). The
 * optimistic-lock `updated_at` check closes that window: ANY row
 * modification between scan and heal → CAS failure → row stays in the
 * phantom set for the NEXT tick's batch scan to pick up. Two callers
 * racing the SAME phantom id (e.g. a dispatch attempt and the sweep-tail
 * firing in the same window) still heal it exactly once — the loser's
 * UPDATE matches 0 rows, writes NO duplicate event, and returns `false`.
 * This is the "capped" half of "loud, capped, self-healing": no matter how
 * many callers observe the same phantom, exactly one events row and one
 * broadcast result from it.
 *
 * Never touches a `done` task (callers are expected to pre-filter, but the
 * WHERE clause additionally excludes it defensively so this primitive is
 * safe to call from any context) and never DELETEs anything — the events
 * row preserves what was removed.
 *
 * @param expectedUpdatedAt — when provided (batch path), the UPDATE also
 *   requires `updated_at` to still match this value, catching any
 *   concurrent modification of the row between scan and heal. When omitted
 *   (real-time dispatch catch in autoDispatchTask), the caller has a fresh
 *   in-memory observation so the simpler CAS is sufficient.
 * @returns true if THIS call performed the heal; false if there was nothing
 *   to heal (already healed by a concurrent caller, row modified since
 *   scan, or the id no longer matches).
 */
export function healPhantomAgentAssignment(
  taskId: string,
  deadAgentId: string,
  healedBy: string,
  expectedUpdatedAt?: string,
  reason: string = PHANTOM_HEALED_REASON,
): boolean {
  const now = new Date().toISOString();
  return transaction(() => {
    const hasSnapshot = expectedUpdatedAt !== undefined;
    const claim = run(
      hasSnapshot
        ? `UPDATE tasks SET assigned_agent_id = NULL, updated_at = ?
             WHERE id = ? AND assigned_agent_id = ? AND status != 'done'
               AND updated_at = ?`
        : `UPDATE tasks SET assigned_agent_id = NULL, updated_at = ?
             WHERE id = ? AND assigned_agent_id = ? AND status != 'done'`,
      hasSnapshot
        ? [now, taskId, deadAgentId, expectedUpdatedAt as string]
        : [now, taskId, deadAgentId],
    );
    if (claim.changes !== 1) {
      // Already healed (or reassigned to something else) by a concurrent
      // caller, row modified since scan, or the task is done. No duplicate
      // event, no duplicate alert.
      return false;
    }
    const retired = reason === PHANTOM_RETIRED_REASON;
    run(
      `INSERT INTO events (id, type, agent_id, task_id, message, metadata, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?)`,
      [
        uuidv4(),
        PHANTOM_HEALED_EVENT_TYPE,
        taskId,
        retired
          ? `[phantom-agent-healed] Task ${taskId} was assigned to agent "${deadAgentId}" ` +
            `which the roster reconciled away (is_active = 0). Cleared the assignment (by ` +
            `${healedBy}) so intake-advance re-routes it to a live successor; the retired ` +
            `row and this task's history are kept.`
          : `[phantom-agent-healed] Task ${taskId} referenced agent id "${deadAgentId}" ` +
            `which has no agents row on this box. Cleared the phantom assignment (by ` +
            `${healedBy}) so intake-advance re-routes it to a real agent.`,
        JSON.stringify({
          reason,
          dead_agent_id: deadAgentId,
          healed_by: healedBy,
        }),
        now,
      ],
    );
    return true;
  });
}

export interface PhantomHealBatchResult {
  healed: number;
  healedIds: string[];
}

/**
 * The "this assignment points at an agent that can no longer run" predicate.
 *
 * Z26/B3: two shapes mean the same thing to an in-flight card.
 *   1. NO row at all — the original phantom (a deleted/never-synced id).
 *   2. A row the roster reconciled away — `agents.is_active = 0` (migration
 *      189). `reconcileAgentRoster` keeps those rows on purpose so history,
 *      comments and the name the client saw survive; but they are not runnable,
 *      and nothing else ever moves the OPEN work off them. Without this the
 *      card sits `assigned` forever: dispatch skips it (no runtime) and the
 *      sweep's `!agentId` branch never fires because the id is still set.
 * A pre-189 database has no `is_active` column; the predicate then means
 * "no row" exactly as before.
 */
function unassignableAgentPredicate(db: Database.Database): string {
  const hasIsActive = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[])
    .some((c) => c.name === 'is_active');
  return hasIsActive
    ? `assigned_agent_id NOT IN (SELECT id FROM agents WHERE is_active = 1)`
    : `assigned_agent_id NOT IN (SELECT id FROM agents)`;
}

/** Why this task's assignment is unassignable: a retired row, or no row at all. */
function unassignableReason(db: Database.Database, agentId: string): string {
  try {
    const row = db.prepare('SELECT 1 AS x FROM agents WHERE id = ?').get(agentId);
    return row ? PHANTOM_RETIRED_REASON : PHANTOM_HEALED_REASON;
  } catch {
    return PHANTOM_HEALED_REASON;
  }
}

/**
 * Batch-heal every task whose `assigned_agent_id` references a nonexistent
 * or RETIRED `agents` row.
 *
 * Scope:
 *   - `statuses` provided (intake-advance-sweep's per-tick tail): only tasks
 *     currently in one of those statuses — cheap, and matches exactly the set
 *     that tick's own selection query cares about.
 *   - `statuses` omitted (the standalone script): every task that is not
 *     `done` and not archived — the full-box one-time sweep the spec asks for
 *     (`UPDATE tasks SET assigned_agent_id = NULL WHERE assigned_agent_id IS
 *     NOT NULL AND assigned_agent_id NOT IN (SELECT id FROM agents) AND
 *     status NOT IN ('done')`, done here as a SELECT-then-heal so each row
 *     gets its own durable event instead of one anonymous bulk UPDATE).
 *
 * A task that already reached `done` is never touched: its record of who
 * finished it is history, and the batch is not allowed to replay a completed
 * task onto a successor.
 *
 * Idempotent: a second call over the same DB heals 0 rows (once the id has
 * been cleared it is NULL and fails the scan's first predicate).
 *
 * Never throws: a scan or per-row failure is logged and treated as 0 healed
 * for that row — this runs inside a sweep tick and must never abort it.
 */
export function healPhantomAssignmentsBatch(opts: {
  healedBy: string;
  statuses?: string[];
}): PhantomHealBatchResult {
  const { healedBy, statuses } = opts;

  let rows: Array<{ id: string; assigned_agent_id: string; updated_at: string }>;
  let unassignable = '';
  try {
    unassignable = unassignableAgentPredicate(getDb());
    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => '?').join(',');
      rows = queryAll(
        `SELECT id, assigned_agent_id, updated_at FROM tasks
          WHERE assigned_agent_id IS NOT NULL
            AND ${unassignable}
            AND status IN (${placeholders})
            AND archived_at IS NULL`,
        statuses,
      );
    } else {
      rows = queryAll(
        `SELECT id, assigned_agent_id, updated_at FROM tasks
          WHERE assigned_agent_id IS NOT NULL
            AND ${unassignable}
            AND status NOT IN ('done')
            AND archived_at IS NULL`,
        [],
      );
    }
  } catch (err) {
    // Pre-migration DB (no events table, e.g.) — non-fatal, matches every
    // other sweep in this codebase's tolerance for an un-migrated box.
    console.warn(
      `[heal-phantom-assignments] scan failed (non-fatal): ${(err as Error).message}`,
    );
    return { healed: 0, healedIds: [] };
  }

  const healedIds: string[] = [];
  for (const row of rows) {
    try {
      const reason = unassignableReason(getDb(), row.assigned_agent_id);
      if (healPhantomAgentAssignment(row.id, row.assigned_agent_id, healedBy, row.updated_at, reason)) {
        healedIds.push(row.id);
        try {
          const updated = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [row.id]);
          if (updated) broadcast({ type: 'task_updated', payload: updated });
        } catch {
          /* broadcast best-effort */
        }
      }
    } catch (err) {
      console.warn(
        `[heal-phantom-assignments] heal failed for task ${row.id} (non-fatal): ${(err as Error).message}`,
      );
    }
  }
  return { healed: healedIds.length, healedIds };
}
