/**
 * Execution-completion watcher (B2).
 *
 * The board advances a card the moment a `task_updated` SSE event with the new
 * status is broadcast (the UI half — useSSE.ts / store.ts — already works). The
 * missing piece was the SIGNAL that fires that broadcast when an agent finishes
 * an EXECUTION task. There are two ways a completion reaches the board:
 *
 *   1. INSTANT (preferred) — the agent self-reports by POSTing
 *      `/api/webhooks/agent-completion` (with `TASK_COMPLETE: <summary>`), which
 *      now sets status `review` AND broadcasts `task_updated` immediately. This
 *      is event-driven: the card moves the instant the agent reports, with no
 *      polling delay. Dispatch already instructs the agent to do this.
 *
 *   2. SAFETY NET (this module, OPTIONAL) — a low-frequency reconcile that
 *      catches DROPPED completion reports (agent forgot to call back, webhook
 *      lost, gateway hiccup). For every `in_progress` task that has an active
 *      OpenClaw session, it reads the agent's recent assistant messages via the
 *      verified `chat.history` RPC (same call the planning poll uses) and looks
 *      for `TASK_COMPLETE:`. On a match it advances the task to `review` and
 *      broadcasts — exactly like the webhook path.
 *
 * This is intentionally a LOW-FREQUENCY reconcile, NOT the primary mechanism.
 * It is registered as a single cron in scheduler.ts and is trivially disabled
 * by removing that one JOBS entry (or setting EXECUTION_WATCHER_ENABLED=0).
 *
 * MR-15 GATEWAY-DOWN FALLBACK: when the OpenClaw gateway is unreachable, every
 * chat.history probe returns [] — the reconcile sees no TASK_COMPLETE marker and
 * never advances the task. A completed-but-unreportable task rots in_progress
 * until (a) the stuck-in-progress-sweep's 180-min threshold or (b) forever if
 * that sweep is disabled. The fallback checks registered deliverables and
 * on-disk output via the shared recoverFinishedTaskToReview() gate — the same
 * canonical recovery both sweeps already use — so a finished task is never
 * stranded when the gateway goes down. Opt out per box with
 * EXECUTION_WATCHER_GATEWAY_DOWN_RECOVERY=0.
 */

import { latestExecution, recoverExpiredExecutions, validateExecutionCompletion, completeExecution, recordExecutionEvidence, failExecutionWithoutEvidence } from '@/lib/execution-attempts';
import { growProviderPools } from '@/lib/capacity/provider-pools';
import { throwIfJobLeaseLost } from './job-lease';
import { queryAll, queryOne, run, timeNow, parseDbTime } from '@/lib/db';
import { broadcast } from '@/lib/events';
import { getMessagesFromOpenClaw } from '@/lib/planning-utils';
import { getOpenClawClient } from '@/lib/openclaw/client';
import { runQCOnReview } from '@/lib/qc-scorer';
import { transition, TransitionError } from '@/lib/task-lifecycle';
import { resolveSpecialistSessionKey, deterministicOpenclawSessionId } from '@/lib/task-dispatcher';
import { recoverFinishedTaskToReview } from './finished-work-recovery';
import { parseCompletionReport, renderCompletionReport, openNeedsOwnerQuestion } from '@/lib/completion-report';
import { v4 as uuidv4 } from 'uuid';
import type { Task, Agent } from '@/lib/types';

// Matches the same completion marker the webhook + dispatch instructions use.
const TASK_COMPLETE_RE = /TASK_COMPLETE:\s*(.+)/i;

/**
 * CORE-16 — the four-line report, read off the agent's own last message.
 *
 * Both reconcile paths used to close a card with a canned line, so a real
 * completion that DID carry TASK_COMPLETE / WHERE / NEEDS OWNER / NEXT reached
 * review with the report dropped. Same parser and same renderer as the webhook,
 * so a card reads identically whichever path closed it.
 */
export function completionReportIn(
  messages: RawHistoryMessage[],
): { text: string; needsOwner: string | null } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (String(m.role ?? '').toLowerCase() !== 'assistant') continue;
    const content = typeof m.content === 'string' ? m.content : '';
    const report = parseCompletionReport(content);
    if (report) return { text: renderCompletionReport(report), needsOwner: report.needsOwner };
  }
  return null;
}

interface InProgressRow {
  id: string;
  title: string;
  status: string;
  assigned_agent_id: string | null;
  assigned_agent_name: string | null;
  assigned_agent_role: string | null;
  workspace_id: string | null;
  openclaw_session_id: string | null;
}

/**
 * NAMESPACE FIX — ordered, de-duplicated OpenClaw session keys to probe for a
 * task's completion marker.
 *
 * A dispatched DEPARTMENT agent runs under `agent:dept-<slug>:<session>` (or a
 * bare `agent:<slug>:<session>`), resolved EXACTLY as dispatch does — from the
 * on-disk runtime dir via resolveSpecialistSessionKey — NOT the legacy
 * `agent:main:<session>`. The reconcile previously read ONLY `agent:main:`, so
 * it never saw a dept agent's `TASK_COMPLETE:`; the finished dept task was never
 * advanced to `review` and got swept to `blocked` (the carded-but-trapped
 * defect's late-completion sibling). We now probe the RESOLVED dept key FIRST,
 * then fall back to `agent:main:` (covers the CEO/orchestrator and any dept whose
 * runtime dir is not present on this box), so a late completion reconciles
 * regardless of which namespace its session lives in. Reading a non-existent key
 * is harmless (chat.history returns nothing / the call is caught), so trying both
 * costs only a cheap RPC on the drop-path.
 */
/**
 * Tasks whose specialist key could not be resolved, keyed by task id and valued
 * by the ASSIGNMENT the miss was measured against.
 *
 * A task with no execution row re-enters this function on every reconcile tick.
 * `resolveSpecialistSessionKey` answers it by stat-ing runtime directories on
 * disk, and when the department has no runtime dir the answer is the same miss
 * every time — the same miss that produced 7,788 identical log lines on one box
 * for one task. Recording the miss against the assignment that produced it lets
 * the next tick skip the whole filesystem walk and go straight to the legacy key.
 *
 * The value is the assignment SIGNATURE, not a bare flag, so the skip expires
 * exactly when it should: re-assign the task, move it to another workspace or
 * give it a new session id and the signature changes, the memo misses, and the
 * resolver runs again. A runtime dir that appears later is picked up on the next
 * process start or the next assignment change — acceptable for a path whose
 * fallback (`agent:main:<id>`) is tried on every tick regardless.
 */
const unresolvableTaskAssignments = new Map<string, string>();

/** The resolver's own inputs, in one comparable string. */
function assignmentSignature(task: InProgressRow): string {
  return [task.assigned_agent_id, task.assigned_agent_name, task.assigned_agent_role, task.workspace_id, task.openclaw_session_id]
    .map((v) => v ?? '')
    .join('|');
}

/** Test seam: forget every recorded miss. */
export function resetUnresolvableTaskMemo(): void { unresolvableTaskAssignments.clear(); }

export function candidateSessionKeys(task: InProgressRow): string[] {
  const execution=latestExecution(task.id);
  // An execution exists, so any earlier miss is history: drop it so a later
  // re-assignment is never judged against a stale signature.
  if(execution) { unresolvableTaskAssignments.delete(task.id); return [execution.session_key]; }
  const sessionId = task.openclaw_session_id;
  if (!sessionId) return [];
  const keys: string[] = [];
  const signature = assignmentSignature(task);
  // Same task, same assignment, already proved unresolvable — skip the disk walk.
  if (unresolvableTaskAssignments.get(task.id) === signature) return [`agent:main:${sessionId}`];
  try {
    // resolveSpecialistSessionKey only reads .name/.role/.workspace_id — pass a
    // minimal agent shim (cast is localized + runtime-safe).
    const agentLike = {
      id: task.assigned_agent_id ?? '',
      name: task.assigned_agent_name ?? '',
      role: task.assigned_agent_role ?? '',
      workspace_id: task.workspace_id ?? '',
    } as unknown as Agent;
    const resolved = resolveSpecialistSessionKey(
      agentLike,
      sessionId,
      task.workspace_id ?? undefined,
      'execution-watcher',
    );
    if (resolved) keys.push(resolved);
    else {
      if (unresolvableTaskAssignments.size > 2048) unresolvableTaskAssignments.clear();
      unresolvableTaskAssignments.set(task.id, signature);
    }
  } catch (err) {
    // A THROW is not a proved miss — the resolver never reached a verdict — so
    // it is not memoised. Only a clean `null` return records one.
    console.warn(`[execution-watcher] session-key resolve failed for ${task.id} (non-fatal):`, (err as Error).message);
  }
  const legacy = `agent:main:${sessionId}`;
  if (!keys.includes(legacy)) keys.push(legacy);
  return keys;
}

/**
 * B5: derive a probe-ready session id for an in_progress task even when the
 * openclaw_sessions row is missing (purged / never written). The id is a pure
 * function of the agent name — identical to what the dispatcher would have stored.
 */
export function sessionIdForTask(task: {
  openclaw_session_id: string | null;
  assigned_agent_name: string | null;
}): string | null {
  if (task.openclaw_session_id) return task.openclaw_session_id;
  return task.assigned_agent_name ? deterministicOpenclawSessionId(task.assigned_agent_name) : null;
}

/**
 * B5: UPSERT the agent's active openclaw_sessions row so a completion detected on
 * a derived key is durable — future webhook / reconcile lookups then resolve it
 * instead of 404-ing. Best-effort: never throws into the caller.
 */
export function upsertActiveSession(agentId: string | null, openclawSessionId: string, taskId: string): void {
  if (!agentId) return;
  try {
    const now = timeNow();
    const existing = queryOne<{ id: string }>(
      `SELECT id FROM openclaw_sessions WHERE agent_id = ? AND task_id = ? AND status = 'active' AND deleted_at IS NULL LIMIT 1`,
      [agentId, taskId],
    );
    if (existing) {
      run(
        `UPDATE openclaw_sessions SET openclaw_session_id = ?, task_id = ?, updated_at = ? WHERE id = ?`,
        [openclawSessionId, taskId, now, existing.id],
      );
    } else {
      run(
        `INSERT INTO openclaw_sessions (id, agent_id, openclaw_session_id, channel, status, task_id, created_at, updated_at)
         VALUES (?, ?, ?, 'mission-control', 'active', ?, ?, ?)`,
        [uuidv4(), agentId, openclawSessionId, taskId, now, now],
      );
    }
  } catch (err) {
    console.warn(`[execution-watcher] session upsert failed for ${taskId} (non-fatal):`, (err as Error).message);
  }
}

// Message-object timestamp field candidates the gateway may expose on chat.history.
// `content` is the message text body; it is optional (some gateways omit it from
// the history RPC) but is used by the liveness probe to scope messages to a
// specific task so unrelated agent chatter cannot mask a dead card.
export interface RawHistoryMessage {
  role?: string;
  /** Gateways that carry tool calls as their own entries name them here. */
  type?: string;
  content?: string;
  ts?: unknown;
  timestamp?: unknown;
  time?: unknown;
  createdAt?: unknown;
  created_at?: unknown;
  updatedAt?: unknown;
}

/** Extract an epoch-ms timestamp from a raw chat.history message, tolerating
 *  number (s or ms) and ISO-string forms. Returns null when none is present. */
function extractMessageTimeMs(m: RawHistoryMessage): number | null {
  const candidates = [m.ts, m.timestamp, m.time, m.createdAt, m.created_at, m.updatedAt];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) {
      // Heuristic: values below ~1e12 are seconds, not millis.
      return c < 1e12 ? c * 1000 : c;
    }
    if (typeof c === 'string' && c) {
      const ms = parseDbTime(c);
      if (!Number.isNaN(ms)) return ms;
    }
  }
  return null;
}

export type SessionLiveness = 'alive' | 'idle' | 'unknown';

/** A raw chat.history reader for one session key. Injectable so the liveness
 *  logic is unit-testable without a live gateway. */
export type SessionHistoryReader = (sessionKey: string) => Promise<RawHistoryMessage[]>;

/**
 * Default reader: fetch raw chat.history for a session key.
 *
 * IMPORTANT: this does NOT initiate a socket connect. A not-yet-connected client
 * calling connect() against a configured-but-unreachable gateway BLOCKS the whole
 * sweep (and would hang the test runner on a dangling socket). The
 * execution-watcher reconcile keeps the singleton connected in production; when
 * it is not connected we return no history, so the probe degrades to 'unknown'
 * and the block path still runs (safety net preserved). Never throws.
 */
export async function readSessionHistory(sessionKey: string): Promise<RawHistoryMessage[]> {
  try {
    const client = getOpenClawClient();
    // Constructing the shared client starts a 5-min cache-cleanup setInterval that
    // is not unref'd; unref it so a best-effort probe never keeps a short-lived
    // process (a test run, a one-shot CLI) alive. Harmless in the long-lived
    // server — its HTTP/WS listeners keep the loop alive regardless, and the timer
    // still fires. Idempotent.
    const cleanupTimer = (globalThis as Record<string, unknown>)['__openclaw_cache_cleanup_timer__'] as
      | { unref?: () => void }
      | undefined;
    cleanupTimer?.unref?.();
    if (!client.isConnected()) return [];
    const result = await client.call<{ messages?: RawHistoryMessage[] }>('chat.history', {
      sessionKey,
      limit: 50,
    });
    return result?.messages ?? [];
  } catch (err) {
    console.warn(`[execution-watcher] liveness probe read failed (${sessionKey}):`, (err as Error).message);
    return [];
  }
}

/**
 * EVIDENCE-BASED `unknown` RESOLUTION (2026-09).
 *
 * A dispatch whose chat.send acknowledgement never arrived is quarantined as
 * state='unknown', and that row holds the worker's capacity — deliberately:
 * a missing acknowledgement is not evidence the remote work did not start.
 * Nothing ever ASKED the gateway, though, so the quarantine could only end by
 * ageing out after UNKNOWN_QUARANTINE_MS (24 h). On a live box one such row held
 * a department's only worker for four days.
 *
 * The gateway can answer the question directly. Every execution owns a unique
 * session key, and the dispatched message embeds `**Execution ID:** <id>`, so
 * the id appearing anywhere in that session's chat.history is POSITIVE PROOF the
 * send landed:
 *
 *   • id present → the gateway has the work. Promote to `running` when the agent
 *     has already answered, `accepted` when it has not. The quarantine is over
 *     and the row behaves like any other live execution.
 *   • id absent, gateway REACHABLE, row older than UNKNOWN_RESOLVE_AFTER_MS
 *     (default 15 min) → the send did not land. Fail as
 *     `execution_unknown_no_evidence`, release the capacity, and hand the card
 *     back to the same worker (guarded on assignment_version + agent + still
 *     in_progress, exactly like the expired-reservation path).
 *   • gateway UNREACHABLE → do NOTHING. A down gateway returns an empty history
 *     for every session; treating that as absence would fail every quarantined
 *     row at once and re-dispatch work that may well be running. The negative
 *     leg requires a reachable instrument, never a blind read.
 *
 * The 24 h age-out in recoverExpiredExecutions stays as the backstop for a
 * gateway that is never reachable again. No new idempotency key is ever minted.
 */

/** Rows examined per tick. Bounded so one reconcile cannot outrun its job lease. */
export const UNKNOWN_RECONCILE_BATCH = 20;

/** Per-call bound on the history RPC (the client's own timeout is 30 s). */
const UNKNOWN_HISTORY_TIMEOUT_MS = 10_000;

/** How long a quarantine survives with no evidence before it is failed (ms). */
export function unknownResolveAfterMs(): number {
  const raw = Number.parseInt(process.env.UNKNOWN_RESOLVE_AFTER_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60_000;
}

/** Resolve to `fallback` if the promise has not settled in `ms`. The timer is
 *  unref'd so a best-effort probe never keeps a short-lived process alive. */
async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** chat.history carries `content` as a plain string on some gateway versions and
 *  as a block array on others. Serialize either shape so an id match works on
 *  both — the execution id is a uuid, so a substring hit cannot collide. */
function messageHaystack(m: RawHistoryMessage): string {
  const content = (m as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (content == null) return '';
  try {
    return JSON.stringify(content);
  } catch {
    return '';
  }
}

interface UnknownExecutionRow {
  id: string;
  task_id: string;
  agent_id: string;
  session_key: string;
  updated_at: string;
}

export interface UnknownReconcileResult {
  /** Rows the gateway proved it received — promoted to accepted/running. */
  evidenced: number;
  /** Rows with no evidence past the window — failed, capacity released. */
  failed: number;
  /** Rows left alone (too young, or the gateway could not be asked). */
  waiting: number;
}

export async function reconcileUnknownExecutions(
  opts: { reader?: SessionHistoryReader; gatewayConnected?: boolean; now?: number } = {},
): Promise<UnknownReconcileResult> {
  const result: UnknownReconcileResult = { evidenced: 0, failed: 0, waiting: 0 };
  const rows = queryAll<UnknownExecutionRow>(
    `SELECT id, task_id, agent_id, session_key, updated_at
       FROM task_executions WHERE state = 'unknown'
      ORDER BY updated_at ASC LIMIT ?`,
    [UNKNOWN_RECONCILE_BATCH],
  );
  if (rows.length === 0) return result;

  const reader = opts.reader ?? readSessionHistory;
  const connected = opts.gatewayConnected ?? getOpenClawClient().isConnected();
  const now = opts.now ?? Date.now();
  const cutoff = now - unknownResolveAfterMs();

  for (const row of rows) {
    throwIfJobLeaseLost();
    let messages: RawHistoryMessage[] = [];
    if (connected) {
      try {
        messages = await withTimeout(reader(row.session_key), UNKNOWN_HISTORY_TIMEOUT_MS, []);
      } catch (err) {
        // A reachable gateway that refuses this session is absence, not silence —
        // the age check below still gates the destructive leg.
        console.warn(`[execution-watcher] unknown-reconcile history read failed (${row.session_key}):`, (err as Error).message);
      }
    }

    if (messages.some((m) => messageHaystack(m).includes(row.id))) {
      const state = messages.some((m) => m.role === 'assistant') ? 'running' : 'accepted';
      if (recordExecutionEvidence(row.id, state)) {
        result.evidenced++;
        console.log(`[execution-watcher] unknown-reconcile: gateway history proves execution ${row.id} landed → ${state}`);
        recordReconcileActivity(
          row,
          `Gateway session history contains this dispatch; execution resolved from unknown to ${state}.`,
        );
      } else {
        result.waiting++; // Another writer moved it first — leave it to them.
      }
      continue;
    }

    if (!connected) {
      result.waiting++; // Never conclude absence from an instrument we could not reach.
      continue;
    }
    const updatedMs = parseDbTime(row.updated_at);
    if (Number.isNaN(updatedMs) || updatedMs > cutoff) {
      result.waiting++; // Young enough that a late acknowledgement is still plausible.
      continue;
    }
    const outcome = failExecutionWithoutEvidence(row.id);
    if (!outcome.failed) {
      result.waiting++;
      continue;
    }
    result.failed++;
    console.warn(
      `[execution-watcher] unknown-reconcile: no gateway evidence for execution ${row.id} (task ${row.task_id}) ` +
        `after ${Math.round((now - updatedMs) / 60_000)} min — failed, worker capacity released` +
        (outcome.taskReset ? ', task returned to assigned' : ''),
    );
    recordReconcileActivity(
      row,
      'Gateway session history does not contain this dispatch; execution failed as execution_unknown_no_evidence and the worker slot was released' +
        (outcome.taskReset ? '. The task is back in assigned for re-dispatch.' : '.'),
    );
  }
  return result;
}

/** Name the reconcile on the card's Activity tab. Best-effort, never throws. */
function recordReconcileActivity(row: UnknownExecutionRow, message: string): void {
  try {
    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, created_at)
       VALUES (?, ?, ?, 'execution_reconciled_from_gateway', ?, ?)`,
      [uuidv4(), row.task_id, row.agent_id, message, timeNow()],
    );
  } catch (err) {
    console.warn('[execution-watcher] reconcile activity non-fatal:', (err as Error).message);
  }
}

/**
 * ORPHANED ACCEPTS (2026-09) — a run the gateway took and then lost.
 *
 * `chat.send` is acknowledged, the row goes `accepted`, and then the gateway
 * PROCESS DIES before the run produces anything. Measured on a client box: two
 * executions accepted at 23:42 UTC, an unhandled rejection killed the gateway at
 * 23:43:59 after a 77-second event-loop freeze, the gateway was back at 00:03:50
 * — and both rows were still `accepted` half an hour later, `updated_at` frozen
 * at the acknowledgement, `error_code` NULL. Their gateway sessions existed with
 * no status and zero tokens, while a healthy session alongside them showed
 * `status: done` and a token count.
 *
 * Nothing in the reconcile had a path for that row. `reconcileUnknownExecutions`
 * only looks at `unknown`; `recoverExpiredExecutions` only flips `sending` rows
 * past their lease — an `accepted` row has no lease left to expire. So the
 * execution held its task, its worker slot and its provider pool slot forever,
 * and the card sat in_progress until the 180-minute stuck sweep blocked it.
 *
 * This pass asks the gateway the same three-way question the `unknown` path
 * asks, against the evidence an ACCEPTED run leaves:
 *
 *   • agent activity in `chat.history` (an assistant message or a tool event) →
 *     the run is alive. Promote `accepted` → `running`, stamp `updated_at` so
 *     the stall clock restarts, and leave it for the ordinary TASK_COMPLETE
 *     reconcile below.
 *   • no activity, but `sessions.list` reports that session `done` → the run
 *     FINISHED and only its report went missing. Hand it to the same
 *     advanceToReview() the marker path uses, which still demands completion
 *     evidence before it moves anything.
 *   • no activity, session present with some other live status → the gateway
 *     says it is still holding the run. Wait.
 *   • nothing at all past ACCEPTED_STALL_AFTER_MS → the run is lost. Fail as
 *     `execution_gateway_run_lost`, which releases the task slot, the worker
 *     slot and the provider pool slot in one write (all three are COUNTS over
 *     ACTIVE_EXECUTION_STATES_SQL), and hand the card back to the same worker
 *     under the assignment_version CAS so the dispatch sweep re-sends it.
 *
 * GATEWAY UNREACHABLE RESOLVES NOTHING, exactly as in the `unknown` path: a down
 * gateway returns an empty history for every session, and concluding absence
 * from an instrument that could not be reached would fail every live run at once.
 */

/** How long an `accepted`/`running` row may sit with no gateway progress before
 *  it is treated as orphaned (ms). Env-overridable per box. */
export function acceptedStallAfterMs(): number {
  const raw = Number.parseInt(process.env.ACCEPTED_STALL_AFTER_MS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60_000;
}

/** One `sessions.list` entry, as much of it as this pass reads. */
export interface RawSessionEntry { key?: string; id?: string; status?: string }

/** Injectable `sessions.list` reader. Never throws; a gateway that cannot be
 *  asked yields no entries, which this pass treats as "no evidence either way"
 *  only AFTER the connected check has already passed. */
export type SessionListReader = () => Promise<RawSessionEntry[]>;

export async function readSessionEntries(): Promise<RawSessionEntry[]> {
  try {
    const client = getOpenClawClient();
    if (!client.isConnected()) return [];
    // listSessions() already unwraps the gateway's {sessions: [...]} envelope.
    return (await client.listSessions()) as unknown as RawSessionEntry[];
  } catch (err) {
    console.warn('[execution-watcher] sessions.list read failed:', (err as Error).message);
    return [];
  }
}

/** An assistant message or a tool event — either proves the run is producing. */
function isAgentActivity(m: RawHistoryMessage): boolean {
  const role = String(m.role ?? '').toLowerCase();
  if (role === 'assistant' || role.startsWith('tool')) return true;
  return String(m.type ?? '').toLowerCase().startsWith('tool');
}

interface StalledExecutionRow extends UnknownExecutionRow {
  session_id: string;
  state: string;
  agent_name: string | null;
}

export interface StalledReconcileResult {
  /** Rows the gateway proved are still producing — promoted to `running`. */
  alive: number;
  /** Rows whose session the gateway reports finished — advanced to review. */
  completed: number;
  /** Rows the gateway has no record of — failed, all three slots released. */
  failed: number;
  /** Rows left alone (too young, gateway unreachable, or another writer won). */
  waiting: number;
}

export async function reconcileStalledExecutions(
  opts: {
    reader?: SessionHistoryReader;
    sessions?: SessionListReader;
    gatewayConnected?: boolean;
    now?: number;
  } = {},
): Promise<StalledReconcileResult> {
  const result: StalledReconcileResult = { alive: 0, completed: 0, failed: 0, waiting: 0 };
  const rows = queryAll<StalledExecutionRow>(
    `SELECT x.id, x.task_id, x.agent_id, x.session_key, x.session_id, x.state, x.updated_at,
            a.name AS agent_name
       FROM task_executions x
       LEFT JOIN agents a ON a.id = x.agent_id
      WHERE x.state IN ('accepted','running')
      ORDER BY x.updated_at ASC LIMIT ?`,
    [UNKNOWN_RECONCILE_BATCH],
  );
  if (rows.length === 0) return result;

  // Never conclude absence from an instrument we could not reach.
  const connected = opts.gatewayConnected ?? getOpenClawClient().isConnected();
  if (!connected) {
    result.waiting = rows.length;
    return result;
  }

  const reader = opts.reader ?? readSessionHistory;
  const now = opts.now ?? Date.now();
  const cutoff = now - acceptedStallAfterMs();
  // One sessions.list per TICK, not per row, and only if some row needs it.
  let sessions: RawSessionEntry[] | null = null;

  for (const row of rows) {
    throwIfJobLeaseLost();
    const updatedMs = parseDbTime(row.updated_at);
    if (Number.isNaN(updatedMs) || updatedMs > cutoff) {
      result.waiting++; // Still inside the stall window — a quiet run is normal.
      continue;
    }

    let messages: RawHistoryMessage[] = [];
    try {
      messages = await withTimeout(reader(row.session_key), UNKNOWN_HISTORY_TIMEOUT_MS, []);
    } catch (err) {
      console.warn(`[execution-watcher] stall-reconcile history read failed (${row.session_key}):`, (err as Error).message);
    }

    // Alive means activity NEWER than the stall cut-off. When the gateway gives
    // no timestamps at all we cannot tell, and keep the old benefit of the doubt.
    const activity = messages.filter(isAgentActivity);
    const stamped = activity.map(extractMessageTimeMs).filter((ms): ms is number => ms !== null);
    const alive = activity.length > 0 && (stamped.length === 0 || stamped.some((ms) => ms > cutoff));
    if (alive) {
      // Alive. Promoting from its own state also stamps updated_at, so the stall
      // clock restarts and a long, productive run is never re-probed every tick.
      if (recordExecutionEvidence(row.id, 'running', row.state)) {
        result.alive++;
        if (row.state !== 'running') {
          console.log(`[execution-watcher] stall-reconcile: gateway history shows activity on execution ${row.id} → running`);
          recordReconcileActivity(row, 'Gateway session history shows agent activity; execution resolved from accepted to running.');
        }
      } else {
        result.waiting++; // Another writer moved it first — leave it to them.
      }
      continue;
    }

    sessions ??= await withTimeout(opts.sessions ? opts.sessions() : readSessionEntries(), UNKNOWN_HISTORY_TIMEOUT_MS, []);
    const entry = sessions.find((s) => s.key === row.session_key || s.id === row.session_id || s.id === row.session_key);
    const status = String(entry?.status ?? '').toLowerCase();

    if (status === 'done') {
      // CORE-16: prefer the agent's own four-line report. The stall path sees the
      // same finished session and its history still holds the report; closing on
      // a canned line here is what left 0 of 4 completions carrying one.
      let doneSummary = 'gateway session reported done (stall reconcile)';
      let doneNeedsOwner: string | null = null;
      if (messages.length > 0) {
        const report = completionReportIn(messages);
        if (report) { doneSummary = report.text; doneNeedsOwner = report.needsOwner; }
      }
      const advanced = await advanceToReview(
        row.task_id,
        row.agent_id,
        row.agent_name,
        doneSummary,
        row.id,
      ).catch((err: unknown) => {
        console.warn(`[execution-watcher] stall-reconcile advance failed for ${row.task_id}:`, (err as Error).message);
        return false;
      });
      if (advanced) {
        result.completed++;
        if (doneNeedsOwner) {
          const t = queryOne<{ title: string }>('SELECT title FROM tasks WHERE id = ?', [row.task_id]);
          openNeedsOwnerQuestion(row.task_id, t?.title ?? '', doneNeedsOwner);
        }
        recordReconcileActivity(row, 'Gateway reports this session finished; the execution was completed and the card moved to review.');
        runQCOnReview(row.task_id).catch((err) => console.error('[execution-watcher] QC error:', err));
      } else {
        // The gateway says the run finished but the card carries no completion
        // evidence. That is not a lost run, so it is not ours to fail — the
        // stuck-in-progress sweep owns a finished card with nothing to show.
        result.waiting++;
      }
      continue;
    }

    if (entry && status) {
      result.waiting++; // The gateway still reports this session live.
      continue;
    }

    const outcome = failExecutionWithoutEvidence(row.id, {
      fromState: row.state,
      errorCode: 'execution_gateway_run_lost',
      reason: 'Gateway has no record of this run (no session activity, session not reported finished)',
    });
    if (!outcome.failed) {
      result.waiting++;
      continue;
    }
    result.failed++;
    console.warn(
      `[execution-watcher] stall-reconcile: gateway has no record of execution ${row.id} (task ${row.task_id}) ` +
        `after ${Math.round((now - updatedMs) / 60_000)} min in ${row.state} — failed as execution_gateway_run_lost, slots released` +
        (outcome.taskReset ? ', task returned to assigned' : ''),
    );
    recordReconcileActivity(
      row,
      'The gateway has no session activity for this run and does not report it finished — the run was lost (the gateway process ' +
        'restarted mid-run). The execution failed as execution_gateway_run_lost and its task, worker and provider slots were released' +
        (outcome.taskReset ? '. The task is back in assigned for re-dispatch.' : '.'),
    );
  }
  return result;
}

/**
 * B3: probe an agent's OpenClaw session for genuine forward-progress BEFORE the
 * stuck-sweep force-blocks it. The `events` table has NO mid-turn agent-activity
 * type, so a legitimately long-running turn leaves no `events` row and is falsely
 * blocked at the threshold (agents were observed finishing 6h+ after such a
 * block). The session IS the real liveness channel: a chat.history message newer
 * than the cutoff proves the turn is alive.
 *
 * MR-07 (SESSION-LIVENESS-TOO-BROAD): the original probe returned `alive` for ANY
 * recent message in the session, regardless of which task the agent was working
 * on. An agent chatting about task #B while task #A quietly rotted would evade the
 * sweep forever — the agent kept the session "alive" without touching the stuck
 * card. We now require at least one recent message that references the probed
 * TASK ID (or, when no messages carry content, we fall through to the broad
 * check as a conservative backstop — a gateway that omits content never
 * incorrectly returns `idle`).
 *
 * Returns:
 *   • 'alive'   — a timestamped, task-scoped message newer than the cutoff was found → SKIP.
 *   • 'idle'    — the session responded but showed no message newer than cutoff.
 *   • 'unknown' — no session id / gateway not connected / no timestamps available.
 *
 * The caller SKIPS only on 'alive'; 'idle'/'unknown' fall through to the existing
 * block path so the silent-death safety net is fully preserved. Best-effort and
 * never-throw (a down gateway must not crash the sweep).
 */
export async function probeSessionLiveness(
  task: {
    id: string;
    assigned_agent_id: string | null;
    assigned_agent_name: string | null;
    assigned_agent_role: string | null;
    workspace_id: string | null;
    openclaw_session_id: string | null;
  },
  cutoffMs: number,
  reader: SessionHistoryReader = readSessionHistory,
): Promise<SessionLiveness> {
  const sessionId = sessionIdForTask(task);
  if (!sessionId) return 'unknown';

  const probeRow: InProgressRow = {
    id: task.id,
    title: '',
    status: 'in_progress',
    assigned_agent_id: task.assigned_agent_id,
    assigned_agent_name: task.assigned_agent_name,
    assigned_agent_role: task.assigned_agent_role,
    workspace_id: task.workspace_id,
    openclaw_session_id: sessionId,
  };

  let sawResponse = false;
  let sawAnyRecent = false; // broad fallback: at least one message crossed the cutoff
  let sawContentWithTimestamp = false; // at least one message had BOTH content + timestamp

  for (const sessionKey of candidateSessionKeys(probeRow)) {
    let messages: RawHistoryMessage[];
    try {
      messages = await reader(sessionKey);
    } catch {
      continue; // bad/absent key — try the next candidate.
    }
    if (messages.length > 0) sawResponse = true;
    for (const m of messages) {
      const ms = extractMessageTimeMs(m);
      const recent = ms !== null && ms > cutoffMs;
      if (recent) sawAnyRecent = true;
      // MR-07: scope liveness to task-specific messages. The agent must reference
      // the task id in its message content — unrelated chatter is not liveness for
      // this particular task. The task id appears in dispatch prompts, tool args,
      // and the assigned-task context block, so a genuine work turn ALWAYS names it.
      const hasContent = typeof m.content === 'string' && m.content.length > 0;
      if (hasContent && ms !== null) sawContentWithTimestamp = true;
      if (recent && hasContent && m.content!.includes(task.id)) {
        return 'alive'; // task-scoped liveness confirmed
      }
    }
  }

  // MR-07 conservative fallback: if every recent message lacks content (gateway
  // omits it), fall through to the broad check — a "false idle" on a live task
  // is worse than a "false alive" on a stuck one, so we err on the side of
  // letting a genuinely live task keep running. A content-omitting gateway is rare
  // and the HARD CEILING in the sweep caller still catches the truly stuck.
  if (!sawContentWithTimestamp && sawAnyRecent) {
    return 'alive'; // no task-scoping possible, give the benefit of the doubt
  }

  return sawResponse ? 'idle' : 'unknown';
}

/**
 * Advance one task to `review` and broadcast. Mirrors
 * /api/webhooks/agent-completion so behavior is identical regardless of which
 * path (instant webhook vs reconcile) detected the completion.
 *
 * MR-04: converted from raw status write to transition() so the legal-transition
 * guard, precondition checks, and CAS all run. The previous raw write had no CAS
 * guard beyond only selecting in_progress tasks; transition() closes the TOCTOU.
 */
async function advanceToReview(taskId: string, agentId: string | null, agentName: string | null, summary: string, executionId?: string): Promise<boolean> {
  throwIfJobLeaseLost();
  if (validateExecutionCompletion(taskId,{executionId})) return false;
  // MR-16: migrated from raw UPDATE + recordStatusEvent to transition() for
  // DISP-09 atomicity — the status flip, task_events insert, and events insert
  // now commit as ONE transaction. No separate run() / recordStatusEvent() gap.
  // The caller only ever selects in_progress tasks so no CAS guard is needed
  // beyond transition()'s own from-status guard.
  //
  // MR-16 (events-feed regression fix): the raw writer this replaced emitted a
  // LEGACY events row of `type='task_completed'`, `agent_id=agentId`,
  // `message="<agentName> completed: <summary>"`. Routing through transition()
  // without overrides downgraded that to `task_status_changed` (to='review'),
  // dropped agent_id (the feed's agent pill disappeared), and lost the agent's
  // completion summary. Restore the exact row via the legacy-events overrides —
  // still inside transition()'s single atomic transaction, so the summary is
  // back in the audit trail and downstream `WHERE type='task_completed'`
  // consumers (e.g. the agent-completion webhook) see reconcile completions.
  try {
    await transition(taskId, 'review', {
      actor: agentId ?? 'execution-watcher',
      reason: 'agent reported TASK_COMPLETE (reconcile)',
      expectedExecutionId:executionId,
      // MR-12: exempt from the review-column WIP limit — reconciled completed
      // work must reach QC even when the column is full.
      operatorOverride: true,
      eventType: 'task_completed',
      eventAgentId: agentId,
      eventMessage: `${agentName ?? 'Agent'} completed: ${summary}`,
    });
  } catch (err) {
    if (err instanceof TransitionError) {
      if (err.code === 'PRECONDITION_EVIDENCE') {
        // FIX 25: the chat-marker string pointed at a task with zero/unreachable
        // registered deliverables — the gate REFUSED the move. Nothing to free,
        // nothing to broadcast, and the caller must not fire QC. The refusal was
        // already recorded by transition(); log the actionable remedy.
        console.warn(
          `[execution-watcher] advanceToReview REFUSED for ${taskId} (no completion evidence): ` +
          `${err.message}`,
        );
        return false;
      }
      // CAS_CONFLICT: another writer already moved the task. Don't double-move
      // the agent to standby — just log and report "not advanced by us".
      console.warn(`[execution-watcher] advanceToReview transition failed for ${taskId}: ${err.code} ${err.message}`);
      return false;
    }
    throw err;
  }

  completeExecution(taskId,executionId);
  // Post-commit: free the agent (transition() already handled broadcast +
  // events + task_events).
  if (agentId) {
    run('UPDATE agents SET status = ?, updated_at = ? WHERE id = ?', ['standby', new Date().toISOString(), agentId]);
  }

  const updated = queryOne<Task>(
    `SELECT t.*, aa.name as assigned_agent_name, aa.avatar_emoji as assigned_agent_emoji
     FROM tasks t LEFT JOIN agents aa ON t.assigned_agent_id = aa.id WHERE t.id = ?`,
    [taskId]
  );
  if (updated) broadcast({ type: 'task_updated', payload: updated });
  return true;
}

/**
 * Reconcile sweep: scan all in_progress tasks with an active session for a
 * `TASK_COMPLETE:` marker in the agent's recent assistant messages.
 */
export async function runExecutionCompletionReconcile(): Promise<{ skippedReason?: string }> {
  if (process.env.EXECUTION_WATCHER_ENABLED === '0') {
    return { skippedReason: 'EXECUTION_WATCHER_ENABLED=0' }; // Safety net explicitly disabled.
  }

  recoverExpiredExecutions();
  // POOL RECOVERY: a provider pool that lowered its own limit after a 429 grows
  // back one step per tick once that provider has been quiet for
  // PROVIDER_RECOVERY_MS. This rides the existing tick deliberately — the quiet
  // window is enforced by the recorded `last_429_at`, not by the cron cadence,
  // so hosting it here costs one indexed read and needs no second job or lease.
  try {
    const raised = growProviderPools();
    if (raised) console.log(`[execution-watcher] grew ${raised} provider pool limit(s) back toward configured`);
  } catch (err) {
    // Capacity bookkeeping must never take down the completion reconcile.
    console.warn('[execution-watcher] provider pool recovery non-fatal:', (err as Error).message);
  }
  // EVIDENCE PASS: ask the gateway what actually happened to every quarantined
  // `unknown` row before the 24 h age-out would have to guess. Runs first so a
  // row this tick resolves frees its worker for the very next dispatch sweep.
  await reconcileUnknownExecutions();
  // ORPHANED ACCEPTS: an `accepted`/`running` row the gateway lost holds its
  // task, worker and provider slots forever — no lease left to expire and no
  // state the passes above look at. Runs here so a row it frees is available to
  // the very next dispatch sweep.
  await reconcileStalledExecutions();
  // B5: include in_progress tasks that have NO active openclaw_sessions row (the
  // purge wiped 64 rows). The completion id is deterministic, so we derive it in
  // the loop instead of dropping the task — previously the `s.openclaw_session_id
  // IS NOT NULL` filter made a finished-but-session-less task un-reconcilable, so
  // it got swept to blocked.
  const rows = queryAll<InProgressRow>(
    `SELECT t.id, t.title, t.status, t.assigned_agent_id, t.workspace_id,
            a.name as assigned_agent_name,
            a.role as assigned_agent_role,
            s.openclaw_session_id
     FROM tasks t
     LEFT JOIN agents a ON t.assigned_agent_id = a.id
     LEFT JOIN openclaw_sessions s ON s.id = (SELECT ss.id FROM openclaw_sessions ss WHERE ss.task_id=t.id AND ss.agent_id=t.assigned_agent_id AND ss.status='active' AND ss.deleted_at IS NULL ORDER BY ss.created_at DESC LIMIT 1)
     WHERE t.status = 'in_progress'
       AND t.assigned_agent_id IS NOT NULL`
  );

  if (rows.length === 0) return {};

  // MR-15: track whether we could reach the gateway at all this tick. If the
  // gateway is unreachable for EVERY task, the reconcile cannot find a
  // TASK_COMPLETE marker via chat.history — completed-but-unreported tasks stay
  // in_progress forever. The deliverable-based fallback (same canonical recovery
  // both sweeps share) runs only once the gateway is confirmed down — i.e.
  // isConnected() is false AND EVERY task probed so far this tick returned
  // empty (the every-task-empty guard). That guard is what keeps a transient
  // blip from false-recovering a genuinely in-progress task whose session
  // simply has no messages yet; a finished task is never left stranded when the
  // gateway goes down.
  let gatewayConfirmedDown = false;
  let everyTaskEmptySoFar = true;
  const ENABLE_GATEWAY_DOWN_RECOVERY =
    process.env.EXECUTION_WATCHER_GATEWAY_DOWN_RECOVERY !== '0';

  for (const task of rows) {
    throwIfJobLeaseLost();
    const execution=latestExecution(task.id);
    if(execution) task.openclaw_session_id=execution.session_id;
    // B5: derive the deterministic session id when the DB row is missing.
    if (!task.openclaw_session_id) {
      task.openclaw_session_id = sessionIdForTask(task);
    }
    if (!task.openclaw_session_id) continue;
    try {
      // NAMESPACE FIX: probe the resolved dept session key first, then the legacy
      // agent:main: key — so a dept agent's late TASK_COMPLETE is actually found.
      let match: string | null = null;
      let matchNeedsOwner: string | null = null;
      let anySessionResponded = false;
      for (const sessionKey of candidateSessionKeys(task)) {
        let messages: Array<{ role: string; content: string }> = [];
        try {
          messages = await getMessagesFromOpenClaw(sessionKey);
          if (messages.length > 0) anySessionResponded = true;
        } catch (err) {
          console.warn(`[execution-watcher] history read failed for ${task.id} (${sessionKey}):`, (err as Error).message);
          continue; // bad/absent key — try the next candidate.
        }
        // Scan most-recent messages for the completion marker. CORE-16: keep the
        // WHOLE four-line report, not just the first line — the webhook and this
        // path must store the same text for the same reply.
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i];
          if (m.role !== 'assistant') continue;
          const found = m.content.match(TASK_COMPLETE_RE);
          if (found) {
            const report = parseCompletionReport(m.content);
            match = report ? renderCompletionReport(report) : found[1].trim();
            matchNeedsOwner = report?.needsOwner ?? null;
            break;
          }
        }
        if (match) break; // found in this namespace — stop probing.
      }
      if (match) {
        console.log(`[execution-watcher] Reconcile detected TASK_COMPLETE for task ${task.id} ("${task.title}")`);
        // B5: persist the (possibly derived) session so the webhook / next
        // reconcile resolve it directly rather than re-deriving.
        upsertActiveSession(task.assigned_agent_id, task.openclaw_session_id, task.id);
        // FIX 25: the advance is awaited so QC fires ONLY when the move actually
        // committed. A PRECONDITION_EVIDENCE refusal (zero/unreachable
        // deliverables behind the TASK_COMPLETE marker) leaves the task in place
        // — the string alone is no longer completion.
        const advanced = await advanceToReview(task.id, task.assigned_agent_id, task.assigned_agent_name, match, execution?.id)
          .catch((err: unknown) => {
            console.warn(`[execution-watcher] advanceToReview transition failed for task ${task.id}:`, (err as Error).message);
            return false;
          });
        if (advanced) {
          if (matchNeedsOwner) openNeedsOwnerQuestion(task.id, task.title, matchNeedsOwner);
          runQCOnReview(task.id).catch(err => console.error('[execution-watcher] QC error:', err));
          continue; // task advanced — don't fall back to deliverable check.
        }
        // Refused/CAS-lost: fall through to the deliverable fallback below so a
        // task whose marker outran its artifacts is handled by the same recovery
        // logic as a gateway-down task (recoverFinishedTaskToReview re-reads
        // registered deliverables), instead of being silently dropped this tick.
      }

      // MR-15: GATEWAY-DOWN DELIVERABLE FALLBACK — when every session probe
      // returned empty AND the gateway is confirmed unreachable (isConnected()
      // returns false with no active ws), the agent's TASK_COMPLETE might be
      // already-finalized but unreachable via chat.history. Fall back to checking
      // registered deliverables and on-disk output — the SAME canonical recovery
      // both sweeps share. This closes the gap where the reconcile returns []
      // (empty messages) and never advances a completed task.
      //
      // The gateway check is lazily computed and cached for the rest of the tick
      // (a single tick's gateway state is stable). When the gateway IS reachable
      // but a session simply has no messages, we skip the fallback — an empty
      // history with a live gateway is a genuinely in-progress task, not a
      // completed-but-unreportable one.
      //
      // EVERY-TASK-EMPTY GUARD (fix2): confirm-down requires isConnected() false
      // AND every task probed so far this tick to have returned empty. An empty
      // probe on the FIRST task while isConnected() is false is ambiguous — the
      // ws may be mid-reconnect, or that one session may simply be new — and
      // recovering it on a transient blip would false-recover a genuinely
      // in-progress task. Once a later task's session DOES respond, the gateway
      // is proven reachable and the guard trips off for the rest of the tick, so
      // a single dead session can never drag a live gateway into recovery.
      const client = getOpenClawClient();
      if (ENABLE_GATEWAY_DOWN_RECOVERY && !anySessionResponded) {
        if (!gatewayConfirmedDown && !client.isConnected() && everyTaskEmptySoFar) {
          gatewayConfirmedDown = true;
          console.warn(
            '[execution-watcher] Gateway unreachable — falling back to deliverable-based completion checks for remaining in_progress tasks.',
          );
        }
        if (gatewayConfirmedDown) {
          try {
            const recovered = await recoverFinishedTaskToReview(task, 'execution-watcher');
            if (recovered) {
              console.log(
                `[execution-watcher] Gateway-down recovery: task ${task.id} ("${task.title}") recovered to review (finished work found).`,
              );
              runQCOnReview(task.id).catch(err => console.error('[execution-watcher] QC error:', err));
              continue;
            }
          } catch (recoveryErr) {
            console.warn(
              `[execution-watcher] Gateway-down recovery check failed for ${task.id}:`,
              (recoveryErr as Error).message,
            );
          }
        }
      } else {
        // This task's session responded (or recovery is disabled): the gateway
        // is reachable. Trip the every-task-empty guard so a later empty task
        // cannot confirm-down on a live gateway.
        everyTaskEmptySoFar = false;
      }
    } catch (err) {
      console.warn(`[execution-watcher] Reconcile failed for task ${task.id}:`, (err as Error).message);
    }
  }
  return {};
}
