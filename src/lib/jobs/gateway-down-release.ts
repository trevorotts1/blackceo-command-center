/**
 * gateway-down-release.ts — WS16 (dec8 CC-SETUP): no card stays stuck after the
 * gateway is back.
 *
 * ── The defect this closes (SPEC-DEC8-ALL-FIXES Part 2 row 29, addendum A-5) ──
 * On the operator Mac 49 cards sat `blocked` with `block_reason='gateway_down'`
 * and audience SYSTEM long after `/healthz` answered 200. `block-explanations.ts`
 * tells the owner this class "fixes itself", but nothing ever retried it:
 * `recordDispatchFailure` blocks a gateway_down card AT THE CAP (task-dispatcher
 * `:1545-1560`) and the block path writes `next_dispatch_eligible_at = NULL`, so
 * no advancer may select it again. The exploitable consequence is the opposite
 * of the label: the card says "Fixes itself. Nothing for you to do." and then
 * never moves.
 *
 * ── What this module does, exactly (spec WS16 item 3 / addendum WS16-a) ──────
 * ONE function, called once per stale-task-sweep tick (10 min):
 *
 *   1. Nothing runs unless the gateway is genuinely reachable. A release that
 *      fires while the gateway is still down would bounce the card straight back
 *      into `blocked` — a furnace, not a fix. The probe is the Command Center's
 *      own live connection (`getOpenClawClient().isConnected()`), which is the
 *      same signal `autoDispatchTask` gates on. Tests inject `probe` explicitly.
 *
 *   2. A card qualifies when ALL of these hold:
 *        status = 'blocked'
 *        block_reason = 'gateway_down'
 *        block_audience = 'SYSTEM'            (a client never sees this path)
 *        archived_at IS NULL, killed_at IS NULL
 *        qc_reroute_attempts below the QC cap (FIX 41's rule, unchanged)
 *        its gateway_down release count is below GATEWAY_DOWN_MAX_RELEASES (see 4.)
 *      (A card at dispatch_attempts >= MAX is still released: the failure class
 *      WAS the gateway, not the card — the release resets the counter exactly as
 *      a successful advance would, and step 4's release count is the brake that
 *      replaces the dispatch budget for this class.)
 *
 *   3. It goes back to `backlog` through the shared state machine
 *      (`transition(id,'backlog',{actor:'gateway-down-release'})`), which also
 *      clears `blocked_notice_sent_at` (per-block claim) and the task-lifecycle
 *      CAS prevents racing a concurrent writer. `dispatch_attempts` is reset to
 *      0 BEFORE the transition (a reset is required: every advancer gates on
 *      `dispatch_attempts < cap`, so a preserved counter would park the card in
 *      backlog forever — the exact drag-back trap PD-TEST-063 documents). The
 *      reset is bounded by step 4, not by hope.
 *
 *   4. Release accounting. The release itself is the audited `task_events` row
 *      `transition()` writes (actor `gateway-down-release`, blocked → backlog),
 *      so the count can never drift from a release that really happened.
 *      Failure 1 and failure 2 each get ONE automatic release once the gateway
 *      is healthy again. The THIRD time the same card is found blocked for
 *      gateway_down (two releases already on the ledger) it is held, and ONE
 *      "our side" notice goes to the operator (notifySystem, the SYSTEM lane;
 *      the client is never messaged). The notice is claimed atomically through
 *      `blocked_notice_sent_at IS NULL` so a second tick, a restart mid-send, or
 *      two concurrent ticks collapse to exactly one. After the notice the card
 *      stays blocked — no silent re-loop, no silent rot.
 *
 * "No client message for a card that recovers" is structural: this module never
 * calls an owner/requester sender at all.
 *
 * ── What it deliberately does NOT do ─────────────────────────────────────────
 *  - It never touches a card blocked for any other reason (k4-k6: untouched).
 *  - It never releases while the gateway probe says down (an unreadable probe is
 *    DOWN, never a pass).
 *  - It never deletes, merges or re-keys: no row leaves the table; only status,
 *    the attempt counter, the backoff window and the per-block notice claim move.
 *  - It writes no settings, no model, no credential.
 */

import { v4 as uuidv4 } from 'uuid';
import { queryAll, queryOne, run, sqlTime } from '@/lib/db';
import { getOpenClawClient } from '@/lib/openclaw/client';
import { notifySystem } from '@/lib/notify';
import { transition, TransitionError } from '@/lib/task-lifecycle';
import { MAX_DISPATCH_ATTEMPTS } from '@/lib/task-dispatcher';
import { QC_MAX_REROUTES } from '@/lib/qc-scorer';

/** The machine reason `recordDispatchFailure` writes for this class. */
export const GATEWAY_DOWN_REASON = 'gateway_down';

/**
 * How many automatic releases one card gets before it is end-stated.
 *
 * Spec WS16 item 3 / k5: "a card that fails the same way three times stays
 * blocked and raises ONE 'our side' notice". Failure 1 and failure 2 each get
 * ONE automatic release once the gateway is healthy again; the THIRD time the
 * same card is found blocked for gateway_down it is held, and exactly one
 * operator notice goes out. Nothing releases it after that.
 */
export const GATEWAY_DOWN_MAX_RELEASES = 2;

/** The events row that IS the dedup key and the cycle counter. */
export const GATEWAY_DOWN_RELEASE_EVENT = 'gateway_down_release';

/** The operator notice text. Plain words, no code, no path, no command. */
export const GATEWAY_DOWN_STUCK_NOTICE =
  'A card keeps stopping because our link to the assistants went down and came back. ' +
  'It has been released and stopped three times. It is holding now so it stops looping. ' +
  'No work was lost.';

export interface GatewayDownReleaseResult {
  /** Cards examined in this tick (only those that reached the probe stage). */
  scanned: number;
  /** Cards put back on the queue this tick. */
  released: number;
  /** releasedIds, in the order they were released. */
  releasedIds: string[];
  /** Cards found blocked past their cycle budget (left blocked, notice claimed). */
  endStated: number;
  endStatedIds: string[];
  /** Why the tick did nothing, when it did nothing. */
  skippedReason?: string;
}

export interface GatewayDownReleaseOptions {
  /** Health probe. Defaults to the Command Center's live gateway connection. */
  probe?: () => boolean;
  /**
   * "Healthy for 5 minutes": the earliest ms a card must have been blocked to
   * qualify. The sweep runs on a 10-minute cron, so in production this is
   * `blocked_at + 5 min`; tests pass 0 to drive the pure behaviour. Default: 5
   * minutes before NOW for the card's block timestamp, which the cron cadence
   * makes conservative, never optimistic.
   */
  minHealthyMs?: number;
}

/** The default probe: the CC's own connection state, fail-CLOSED on any throw. */
function defaultProbe(): boolean {
  try {
    return getOpenClawClient().isConnected();
  } catch {
    return false;
  }
}

interface CandidateRow {
  id: string;
  title: string;
  qc_reroute_attempts: number | null;
  updated_at: string | null;
}

/**
 * How many gateway_down releases this card has already been given. Counted from
 * the audited `task_events` row `transition()` writes for each release, so the
 * counter can never drift from the release that actually happened. Unreadable
 * accounting is 0 (the conservative direction: one more release, never a
 * silent end-state on a read error).
 */
function releaseCycles(taskId: string): number {
  try {
    const row = queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_events
        WHERE task_id = ? AND actor = 'gateway-down-release' AND from_status = 'blocked' AND to_status = 'backlog'`,
      [taskId],
    );
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** Claim the one operator notice for this block, atomically. */
function claimStuckNotice(taskId: string): boolean {
  try {
    const res = run(
      `UPDATE tasks SET blocked_notice_sent_at = ? WHERE id = ? AND blocked_notice_sent_at IS NULL`,
      [new Date().toISOString(), taskId],
    );
    return (res.changes ?? 0) > 0;
  } catch {
    return false; // pre-migration DB — the card still stays blocked; no silent claim
  }
}

export async function releaseGatewayDownCards(
  opts: GatewayDownReleaseOptions = {},
): Promise<GatewayDownReleaseResult> {
  const result: GatewayDownReleaseResult = {
    scanned: 0,
    released: 0,
    releasedIds: [],
    endStated: 0,
    endStatedIds: [],
  };

  // 1. The gateway must be reachable. An unreadable probe is DOWN.
  const probe = opts.probe ?? defaultProbe;
  let healthy = false;
  try {
    healthy = probe() === true;
  } catch {
    healthy = false;
  }
  if (!healthy) {
    result.skippedReason = 'gateway not healthy — no release attempted';
    return result;
  }

  // 2. The candidate set. Deliberately narrow: this reason, this audience, live
  //    rows only, and below the QC cap FIX 41 already end-states at.
  const minHealthyMs = Math.max(0, opts.minHealthyMs ?? 5 * 60_000);
  const blockedBefore = new Date(Date.now() - minHealthyMs).toISOString();
  const qcCap = Math.max(1, parseInt(process.env.QC_MAX_REROUTES || String(QC_MAX_REROUTES), 10) || QC_MAX_REROUTES);

  let rows: CandidateRow[];
  try {
    rows = queryAll<CandidateRow>(
      `SELECT id, title, qc_reroute_attempts, updated_at
         FROM tasks
        WHERE status = 'blocked'
          AND block_reason = ?
          AND block_audience = 'SYSTEM'
          AND archived_at IS NULL
          AND ${sqlTime('updated_at')} <= ${sqlTime('?')}
          AND (qc_reroute_attempts IS NULL OR qc_reroute_attempts < ?)
        ORDER BY ${sqlTime('updated_at')} ASC
        LIMIT 200`,
      [GATEWAY_DOWN_REASON, blockedBefore, qcCap],
    );
  } catch (err) {
    result.skippedReason = `candidate query failed: ${(err as Error).message}`;
    return result;
  }

  for (const row of rows) {
    result.scanned++;
    try {
      // FIX-17 / Rule R12 — an OWNER-KILLED card is terminal for dispatch. Leave
      // it exactly where it is; the kill is the owner's explicit end state.
      const killed = queryOne<{ killed_at: string | null; description: string | null }>(
        'SELECT killed_at, description FROM tasks WHERE id = ?',
        [row.id],
      );
      if (killed?.killed_at || /OWNER KILLED/i.test(killed?.description ?? '')) continue;

      const releases = releaseCycles(row.id);

      if (releases >= GATEWAY_DOWN_MAX_RELEASES) {
        // This is the THIRD same-failure block. Leave the card blocked (never
        // silent-rot it into backlog) and claim exactly one operator notice for
        // THIS block.
        const claimed = claimStuckNotice(row.id);
        result.endStated++;
        result.endStatedIds.push(row.id);
        if (claimed) {
          try {
            notifySystem(
              `[gateway-down-release] Card "${row.title}" (${row.id}) keeps stopping when the gateway drops. ` +
                `It was released ${releases} times and is now held. ${GATEWAY_DOWN_STUCK_NOTICE}`,
              { agent: 'gateway-down-release', action: 'escalate' },
            );
          } catch {
            /* notify best-effort — never fail the sweep on a message */
          }
        }
        continue;
      }

      // 3a. The counter reset MUST land before the transition: every advancer
      //     gates on dispatch_attempts < cap, and transition()'s CAS only guards
      //     the status. A card the selector drops between the two writes is
      //     corrected by the next tick (updated_at <= blockedBefore again), so
      //     the failure mode is "released one tick later", never "lost".
      run(
        `UPDATE tasks SET dispatch_attempts = 0, next_dispatch_eligible_at = NULL WHERE id = ? AND status = 'blocked'`,
        [row.id],
      );

      // 3b. Release through the state machine: the CAS, the legal-transition
      //     guard, `blocked_notice_sent_at = NULL` on leaving blocked, and the
      //     task_events audit row all come from one funnel.
      await transition(row.id, 'backlog', {
        actor: 'gateway-down-release',
        reason: `[gateway-down-release] gateway healthy; returning from gateway_down block (release ${releases + 1} of ${GATEWAY_DOWN_MAX_RELEASES})`,
        expectedFrom: 'blocked',
      });

      // 3c. The cycle key. Written only AFTER the release lands, so a card that
      //     stays blocked (concurrent writer) never burns a cycle it did not get.
      run(
        `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          GATEWAY_DOWN_RELEASE_EVENT,
          row.id,
          `Gateway recovered; card released to the queue (release ${releases + 1} of ${GATEWAY_DOWN_MAX_RELEASES}).`,
          new Date().toISOString(),
        ],
      );

      result.released++;
      result.releasedIds.push(row.id);
    } catch (err) {
      // A CAS conflict means another writer already moved the card — not a
      // release we get to count. Any other error is logged and the sweep goes on;
      // one bad card never stalls the rest.
      if (!(err instanceof TransitionError) || err.code !== 'CAS_CONFLICT') {
        console.warn(`[gateway-down-release] card ${row.id} not released:`, (err as Error).message);
      }
    }
  }

  return result;
}
