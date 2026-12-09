/**
 * gateway-down-release — DEC8 ROW F4 / WS16-a.
 *
 * ── The defect this closes ──────────────────────────────────────────────────
 * Cards do not stay blocked after the gateway is back. Live evidence on the
 * operator Mac: 49 cards blocked (oldest October 6), 15 social cards stopped at
 * 11:24 AM in one morning, and nobody was told. The dispatcher blocked at the
 * retry cap with `next_dispatch_eligible_at = NULL` and NOTHING ever wrote a
 * next-try time for that class again, so a card stopped by an outage that had
 * long since healed was indistinguishable from work that could never run.
 *
 * `block-explanations.ts` labels `gateway_down` "fixes itself" — this job is the
 * thing that makes that true instead of the label being a lie.
 *
 * ── What it does ───────────────────────────────────────────────────────────
 * Every five minutes:
 *   1. Probe the gateway (bounded TCP connect — the same probe the readiness
 *      screen uses, never a new one).
 *   2. On success, write a `gateway_probe_ok` heartbeat row. That row is the
 *      durable proof of "how long it has been healthy" — no in-process state, so
 *      a restart resets the timer instead of guessing.
 *   3. Release each blocked `gateway_down` card back to its queue ONLY when the
 *      previous heartbeat is at least HEALTHY_SETTLE_MS old (the gateway has
 *      stayed up across that whole window) AND the card is not end-stated by a
 *      different cap (QC reroute).
 *
 * ── Why the dispatch budget is reset here (and nowhere else) ───────────────
 * The dispatch counter exists to stop a card that CANNOT advance from
 * re-looping forever. A gateway outage is not a property of the card: while the
 * link is down every card fails identically, and the attempts it burned were
 * never fair attempts. Releasing without clearing the counter would leave the
 * card in backlog permanently invisible to every advancer (`dispatch_attempts <
 * cap` filter) — the drag-back trap PD-TEST-063 exists to prevent, reached from
 * the other side. So this one sanctioned automatic writer clears it, bounded:
 *   • only for `gateway_down` cards,
 *   • only after a proven-healthy window,
 *   • at most GATEWAY_DOWN_CAP_CYCLES releases per card, ever (counted from the
 *     durable `gateway_down_released` event, so it survives restarts).
 * After the last release a card that fails again stays blocked and the third
 * failure has already sent ONE "our side" notice (the E5 stop path).
 *
 * The stale-task-sweep is deliberately NOT the writer: it is a watchdog and must
 * never mint budget (PD-TEST-063). This job is the infrastructure-recovery
 * authority the operator remediation script already established
 * (`scripts/remediate/unfreeze-sovereignty-blocks.ts` grants fresh budget for
 * the same class of reason), bounded and automatic.
 */

import { queryAll, queryOne, run } from '@/lib/db';
import { transition } from '@/lib/task-lifecycle';
import { v4 as uuidv4 } from 'uuid';

/** A gateway probe result, injectable so a test never needs a socket. */
export type GatewayProbe = () => Promise<{ ok: boolean }>;

/** How long the gateway must stay up before blocked cards are released. */
export const HEALTHY_SETTLE_MS = Math.max(
  1_000,
  parseInt(process.env.GATEWAY_DOWN_HEALTHY_SETTLE_MS || String(5 * 60_000), 10),
);
/** The durable heartbeat event type — one row per successful probe. */
export const GATEWAY_PROBE_OK_EVENT = 'gateway_probe_ok';
/** The durable per-card release marker and its own dedup key. */
export const GATEWAY_DOWN_RELEASED_EVENT = 'gateway_down_released';
/** Releases allowed per card, ever. Mirrors the dispatcher's cap cycles. */
export const GATEWAY_DOWN_MAX_RELEASES = Math.max(
  1,
  parseInt(process.env.GATEWAY_DOWN_CAP_CYCLES || '3', 10),
);

let probeOverride: GatewayProbe | null = null;
/** Test seam: the same pattern as __setStaleSweepClockForTests. */
export function __setGatewayProbeForTests(fn: GatewayProbe | null): void {
  probeOverride = fn;
}

const DEFAULT_GATEWAY_URL = 'ws://127.0.0.1:18789';

async function probeGateway(): Promise<{ ok: boolean }> {
  if (probeOverride) return probeOverride();
  // Reuse the readiness probe (bounded 1.5s TCP connect); lazy import keeps this
  // job's module graph small when the gateway path is not exercised.
  const { tcpProbe } = await import('@/lib/readiness/setup');
  return tcpProbe(process.env.OPENCLAW_GATEWAY_URL || DEFAULT_GATEWAY_URL);
}

export interface GatewayDownReleaseResult {
  healthy: boolean;
  /** Releases performed this tick. */
  released: number;
  releasedIds: string[];
  /** Cards at the release cap: reported, never released again. */
  cappedIds?: string[];
  skippedReason?: string;
}

interface BlockedGatewayRow {
  id: string;
  title: string;
  qc_reroute_attempts: number | null;
}

/**
 * Run one release tick. Never throws: a release that fails is logged and the
 * card keeps its block (the safe direction — a stuck card stays visible).
 */
export async function releaseGatewayDownBlockedCards(): Promise<GatewayDownReleaseResult> {
  if (process.env.DISABLE_GATEWAY_DOWN_RELEASE === '1' || process.env.DISABLE_GATEWAY_DOWN_RELEASE === 'true') {
    return { healthy: false, released: 0, releasedIds: [], skippedReason: 'DISABLE_GATEWAY_DOWN_RELEASE=1' };
  }

  let probe: { ok: boolean };
  try {
    probe = await probeGateway();
  } catch (err) {
    return { healthy: false, released: 0, releasedIds: [], skippedReason: `probe failed: ${(err as Error).message}` };
  }
  if (!probe.ok) {
    // Down: no heartbeat, no releases. Cards stay blocked and visible.
    return { healthy: false, released: 0, releasedIds: [] };
  }

  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  // How long has it been healthy? The previous heartbeat is durable state.
  let previousHeartbeatMs: number | null = null;
  try {
    const row = queryOne<{ created_at: string }>(
      `SELECT created_at FROM events WHERE type = ? ORDER BY created_at DESC LIMIT 1`,
      [GATEWAY_PROBE_OK_EVENT],
    );
    if (row?.created_at) {
      const ms = Date.parse(row.created_at.includes('T') ? row.created_at : row.created_at.replace(' ', 'T') + 'Z');
      if (!Number.isNaN(ms)) previousHeartbeatMs = ms;
    }
  } catch {
    previousHeartbeatMs = null;
  }

  // Record THIS tick's health regardless — the next tick reads it.
  try {
    run(
      `INSERT INTO events (id, type, message, created_at) VALUES (?, ?, ?, ?)`,
      [uuidv4(), GATEWAY_PROBE_OK_EVENT, 'gateway reachable (bounded TCP probe)', now],
    );
  } catch {
    /* heartbeat is best-effort; a failure only delays the next release */
  }

  if (previousHeartbeatMs === null || nowMs - previousHeartbeatMs < HEALTHY_SETTLE_MS) {
    return { healthy: true, released: 0, releasedIds: [] };
  }

  // Candidate cards: blocked FOR THE GATEWAY, never killed, never archived.
  // Cards end-stated by the QC cap are a different stop and are left alone.
  let rows: BlockedGatewayRow[];
  try {
    rows = queryAll<BlockedGatewayRow>(
      `SELECT id, title, qc_reroute_attempts FROM tasks
        WHERE status = 'blocked' AND archived_at IS NULL
          AND block_reason = 'gateway_down'
          AND (killed_at IS NULL)
        ORDER BY updated_at ASC LIMIT 100`,
    );
  } catch (err) {
    return { healthy: true, released: 0, releasedIds: [], skippedReason: `query failed: ${(err as Error).message}` };
  }

  const QC_CAP = parseInt(process.env.QC_MAX_REROUTES || '3', 10);
  const releasedIds: string[] = [];
  const cappedIds: string[] = [];

  for (const task of rows) {
    if ((task.qc_reroute_attempts ?? 0) >= QC_CAP) continue;

    // Durable release count: at most GATEWAY_DOWN_MAX_RELEASES per card, ever.
    let releases = 0;
    try {
      releases =
        queryOne<{ n: number }>(
          `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = ?`,
          [task.id, GATEWAY_DOWN_RELEASED_EVENT],
        )?.n ?? 0;
    } catch {
      releases = GATEWAY_DOWN_MAX_RELEASES; // cannot prove the count → stay blocked
    }
    if (releases >= GATEWAY_DOWN_MAX_RELEASES) {
      cappedIds.push(task.id);
      continue;
    }

    // Claim FIRST (the event is also the dedup key for a restart mid-release).
    try {
      run(
        `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          GATEWAY_DOWN_RELEASED_EVENT,
          task.id,
          `Gateway is back (healthy for ${Math.round((nowMs - previousHeartbeatMs) / 1000)}s); ` +
            `release ${releases + 1}/${GATEWAY_DOWN_MAX_RELEASES} — card returns to its queue.`,
          now,
        ],
      );
    } catch {
      continue; // no claim, no release
    }

    try {
      await transition(task.id, 'backlog', {
        actor: 'gateway-down-release',
        reason:
          '[GATEWAY-BACK] the link to the assistants is up again — the card goes back in its queue ' +
          'and starts on its own',
        expectedFrom: 'blocked',
        extraColumns: {
          next_dispatch_eligible_at: null,
          block_reason: null,
          block_needs: null,
          block_audience: null,
          blocked_on_human: null,
          ask: null,
        },
      });
    } catch (err) {
      console.warn(`[gateway-down-release] release failed for ${task.id}:`, (err as Error).message);
      continue;
    }

    // The release is only meaningful if the advancers can claim the card. Until
    // now every attempt was burned against a link that was down, so the counter
    // is cleared here — the one sanctioned automatic reset for this class. See
    // the module header for why the watchdogs may not do this.
    try {
      run('UPDATE tasks SET dispatch_attempts = 0 WHERE id = ?', [task.id]);
    } catch (err) {
      console.warn(`[gateway-down-release] budget reset failed for ${task.id}:`, (err as Error).message);
    }

    releasedIds.push(task.id);
  }

  if (releasedIds.length > 0 || cappedIds.length > 0) {
    console.log(
      `[gateway-down-release] released ${releasedIds.length} card(s)` +
        `${releasedIds.length > 0 ? ` (${releasedIds.join(', ')})` : ''}` +
        `${cappedIds.length > 0 ? `, ${cappedIds.length} at the release cap` : ''}`,
    );
  }

  return { healthy: true, released: releasedIds.length, releasedIds, cappedIds };
}
