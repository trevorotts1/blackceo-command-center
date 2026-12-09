/**
 * Gateway-down release (F2 row F4, status BUILT-BUT-BROKEN).
 *
 * THE DEFECT: a card blocked with `block_reason = 'gateway_down'` never comes
 * back. `recordDispatchFailure` at the attempt cap writes
 * `next_dispatch_eligible_at = NULL` together with `status = 'blocked'`
 * (task-dispatcher.ts, the cap branch), so no backoff window exists to expire
 * and nothing in the codebase ever moves the card out of Blocked. On the
 * operator Mac that left 49 cards stuck — the oldest since October 6 — and
 * `block-explanations.ts` told the owner these "fix themselves", which was
 * false. 15 social cards stopped silently at 11:24 AM on December 8 and nobody
 * was told.
 *
 * THE FIX, at the cause, in two parts:
 *   1. THIS FILE — a bounded release: when the gateway is reachable again, a
 *      `gateway_down` block auto-releases back to backlog. Bounded by an age
 *      window (GW_RELEASE_MAX_AGE_HOURS, default 72) so a card blocked months
 *      ago for a different reason that merely shares the reason string is not
 *      resurrected into a fresh dispatch budget: its dispatch_attempts is left
 *      exactly as it was, so the dispatcher's own cap guard still holds it.
 *   2. The stale-task-sweep calls it once per tick, before its own branch, so
 *      the release is one bounded query per 10-minute tick — never a per-card
 *      loop.
 *
 * The release is a pure state change: blocked -> backlog, `block_*` cleared,
 * `next_dispatch_eligible_at` set to now. It never touches dispatch_attempts
 * (PD-TEST-063's contract: only a genuine successful advance may zero it).
 */

import { queryAll, queryOne, run } from '@/lib/db';
import { recordStatusEvent } from '@/lib/task-lifecycle';
import { getOpenClawClient } from '@/lib/openclaw/client';

/** How long a gateway_down block may sit before it is left for a human. */
export const GW_RELEASE_MAX_AGE_HOURS = (() => {
  const raw = process.env.GW_RELEASE_MAX_AGE_HOURS;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 72;
})();

/** Most cards released in one tick — bounded, never a full-board sweep. */
export const GW_RELEASE_LIMIT = 100;

export interface GatewayDownReleaseResult {
  /** The gateway is reachable, as observed by the connected client. */
  healthy: boolean;
  /** Cards the release query matched. */
  matched: number;
  /** Cards actually moved blocked -> backlog. */
  released: number;
  /** Reasons the release did nothing, when it did nothing. */
  skippedReason?: string;
}

/**
 * True when the gateway is reachable. `isConnected()` is the same liveness the
 * dispatcher gates on (task-dispatcher.ts GUARD 6's sibling: it calls
 * `client.connect()` and treats a throw as gateway-down) — so a box that can
 * dispatch can also release.
 */
export function gatewayReachable(): boolean {
  try {
    return getOpenClawClient().isConnected();
  } catch {
    return false;
  }
}

/**
 * Release `gateway_down` blocks back to backlog, once per tick.
 *
 * Returns counts; never throws into the sweep. A pre-migration DB (no
 * block_reason column) matches nothing rather than erroring.
 */
export async function releaseGatewayDownBlocks(): Promise<GatewayDownReleaseResult> {
  if (!gatewayReachable()) {
    return { healthy: false, matched: 0, released: 0, skippedReason: 'gateway not connected' };
  }

  let rows: Array<{ id: string; status: string }>;
  try {
    rows = queryAll<{ id: string; status: string }>(
      `SELECT id, status FROM tasks
        WHERE status = 'blocked' AND archived_at IS NULL
          AND block_reason = 'gateway_down'
          AND updated_at >= datetime('now', ?)
        ORDER BY updated_at ASC
        LIMIT ?`,
      [`-${GW_RELEASE_MAX_AGE_HOURS} hours`, GW_RELEASE_LIMIT],
    );
  } catch {
    return { healthy: true, matched: 0, released: 0, skippedReason: 'cannot read tasks' };
  }
  if (rows.length === 0) {
    return { healthy: true, matched: 0, released: 0, skippedReason: 'nothing blocked by the gateway' };
  }

  const now = new Date().toISOString();
  let released = 0;
  for (const row of rows) {
    try {
      // U99-RAW-STATUS-WRITER: compound single-row UPDATE (status plus the
      // block_* / ask / dispatch-eligibility reset in one statement) guarded by
      // a CAS on status = 'blocked' AND block_reason = 'gateway_down', which
      // transition()'s single expectedFrom cannot express. Paired with
      // recordStatusEvent() below (DISP-10 thin variant) so the release still
      // lands a structured task_events audit row.
      const res = run(
        `UPDATE tasks SET status = 'backlog', block_reason = NULL, block_needs = NULL,
           block_audience = NULL, blocked_on_human = NULL, ask = NULL,
           next_dispatch_eligible_at = ?, last_progress_at = ?, updated_at = ?
         WHERE id = ? AND status = 'blocked' AND block_reason = 'gateway_down'`,
        [now, now, now, row.id],
      );
      if ((res?.changes ?? 0) > 0) {
        released++;
        recordStatusEvent(row.id, 'blocked', 'backlog', {
          actor: 'gateway-down-release',
          reason: 'gateway back; blocked card returned to the queue',
        });
        run(
          `INSERT INTO events (id, type, task_id, message, created_at)
           VALUES (lower(hex(randomblob(16))), 'task_returned', ?, ?, ?)`,
          [row.id, '[GATEWAY-RELEASED] the gateway is back; this card returned to the queue by itself', now],
        );
      }
    } catch {
      // One unreadable row never stops the release of the others.
    }
  }
  return { healthy: true, matched: rows.length, released };
}

/**
 * True when a card's block is a gateway-down stop the release path owns.
 * Used by the sweep's blocked branch to leave such a card completely alone
 * (no re-ping, no stale return) on a tick where the gateway is still down —
 * the release will handle it the moment the gateway answers.
 */
export function isGatewayDownBlock(blockReason: string | null | undefined): boolean {
  return (blockReason ?? '').trim().toLowerCase() === 'gateway_down';
}

/** Test seam: does this card match the release window right now? */
export function withinReleaseWindow(updatedAt: string | null | undefined): boolean {
  if (!updatedAt) return false;
  const row = queryOne<{ n: number }>(
    `SELECT 1 AS n FROM tasks WHERE updated_at = ? AND updated_at >= datetime('now', ?) LIMIT 1`,
    [updatedAt, `-${GW_RELEASE_MAX_AGE_HOURS} hours`],
  );
  return !!row;
}
