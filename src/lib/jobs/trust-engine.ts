/**
 * P1-04 — THE TRUST ENGINE / REPORT-BACK LOOP (#1 client complaint).
 *
 * A client asks their AI CEO for something, it is routed to a department, and
 * then SILENCE — no "it was assigned", no progress/ETA, no completion notice.
 * Clients don't trust the system because it never reports back. This engine
 * closes that loop with the three-message contract from the directive:
 *
 *   1. ACK       — "Got it — '<title>' was assigned to the <dept> department."
 *   2. PROGRESS  — "'<title>' is in progress with <role>. Estimated: <eta>."
 *                  (and, on a blocked-on-OWNER task, "here's what I need from you")
 *   3. DONE      — "Done: '<title>'. <summary>. Find it here: <location>."
 *
 * DESIGN — a single crash-safe SWEEP is the authority for all three messages.
 * Rather than firing sends inline from every status-transition path (which loses
 * a message if the process dies mid-transition), the engine is a self-contained
 * planner + executor driven every 2 minutes off LIVE DB state. This is exactly
 * what the crash-safety contract (P1-04 step 7) requires: "the 2-min sweep
 * re-attempts unstamped sends; duplicate-send guard is the stamp itself." A thin
 * best-effort hook on the status route also invokes runTrustEngineForTask() so a
 * transition reports back IMMEDIATELY; the sweep is the guaranteed backstop.
 * Both paths share this one code path, so they can never double-send (the stamp
 * is the single guard).
 *
 * CRASH-SAFETY — we CLAIM-then-send (transactional-outbox ordering), not
 * send-then-stamp. Each planned send first writes its `*_sent_at` stamp with an
 * `UPDATE ... WHERE <stamp> IS NULL` claim (0 rows affected => another worker
 * already took it => skip). ONLY after the claim commits do we dispatch the
 * fire-and-forget gateway send. This is the only ordering under which a crash
 * BETWEEN the two operations cannot produce a duplicate on the next sweep: the
 * durable stamp is the idempotency guard, precisely as step 7 mandates. The
 * cost — a status ping lost if the process dies in the microscopic window after
 * the stamp commits and before the async dispatch — is acceptable and self-heals
 * on the next state change. A row whose claim never committed (stamp still NULL)
 * is always re-attempted by the next 2-minute sweep.
 *
 * CLIENT-FACING BY DESIGN — this is the one deliberately client-facing feature
 * (the directive sanctions it; MOVE-IN-SILENCE governs operator internals). All
 * sends go through the box's OWN OpenClaw gateway (notify.ts notifyTelegram —
 * `openclaw message send`), NEVER a direct api.telegram.org call. A trust message
 * is only ever sent to a task's own CAPTURED REQUESTER ADDRESS; it is never routed
 * to a SYSTEM/operator audience. The done-without-deliverable QC smell is the one
 * thing that goes to the OPERATOR lane (notifySystem) — never to the client.
 *
 * WEBCHAT-REQUESTER-ROUTE (2026-08-27) — there are now TWO requester addresses,
 * resolved in ONE place (resolveRequesterRoute) with one precedence rule:
 *
 *   1. `requester_chat_id`      -> notifyTelegram (or the ceo-chat transcript)
 *   2. `requester_session_key`  -> notifySession, the gateway `sessions.send`
 *                                  lane, for a requester who came in over
 *                                  WEBCHAT and therefore has NO chat id at all
 *
 * The chat id always wins, so no task that reports today changes lane. This is
 * NOT a new direct-to-client send path in the sense the U95 invariant guards
 * against: it is the same engine, the same claim-then-dispatch outbox, the same
 * doctrine — only the address differs. Every telemetry event names the route
 * that carried it (`trust_ack(chat)` / `trust_ack(session)`).
 */

import path from 'path';
import { parseDbTime, queryAll, queryOne, run, transaction, timeNow } from '@/lib/db';
import {
  notifyTelegram,
  notifySession,
  notifySessionNotice,
  notifySystem,
  recordUndeliverable,
  resolveOperatorChatId,
  resolveOwnerChatId,
  ownerSendsSuppressed,
  ownerSendsHeld,
} from '@/lib/notify';
import { REQUESTER_SESSION_CHANNEL } from '@/lib/requester-session';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { BACKLOG_COLUMN_SUBTITLE } from '@/lib/board-labels';
import { AD_TO_TEXT_BOARD_SOURCE } from '@/lib/board-sources';
import { CEO_CHAT_CHANNEL } from '@/lib/ceo-chat/config';
import { appendTrustMessage } from '@/lib/ceo-chat/store';
import { broadcast } from '@/lib/events';
import { requiresRegisteredCertificate, requiresRegisteredProof } from '@/lib/presentations-cert-gate';
import { runOwnerQuestionBackstop } from '@/lib/owner-questions';
import { explainBlock } from '@/lib/block-explanations';
import { checkPlainMessage, buildPlainMessage } from '@/lib/plain-message';
import {
  composeApprovalExpired,
  composeApprovalReminder,
  MIRROR_REQUESTED_BY,
  planAnswersLines,
  shortCodeOf,
  MAX_APPROVAL_REMINDERS,
  APPROVAL_REMINDER_AFTER_MS,
} from '@/lib/approval-requests';
import { parseStoredPlanAnswers } from '@/lib/launch-approvals';

// ── Tunables ──────────────────────────────────────────────────────────────
/** After ingest, wait up to this long for the triad to advance a task past
 *  `backlog` before we send the ACK anyway (honesty over silence). */
export const ACK_BACKLOG_GRACE_MS = 10 * 60 * 1000; // 10 minutes
/**
 * FIX 24: at most one progress message per task per this interval, EXCEPT
 * state changes (blocked/done are never throttled against it). Shipped default
 * 1h (was 12h) so a multi-hour render reports hourly without per-slide spam.
 * Env-overridable via TRUST_ENGINE_PROGRESS_MIN_INTERVAL_HOURS; a non-positive
 * or non-finite override is REJECTED (warned about) and the 1h default ships.
 */
export function resolveProgressMinIntervalHours(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const t = raw.trim();
  if (t === '') return 1;
  const parsed = Number(t);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[trust-engine] TRUST_ENGINE_PROGRESS_MIN_INTERVAL_HOURS="${raw}" is invalid (must be a positive number of hours) — using default 1h`,
    );
    return 1;
  }
  return parsed;
}
export const PROGRESS_MIN_INTERVAL_MS =
  resolveProgressMinIntervalHours(process.env.TRUST_ENGINE_PROGRESS_MIN_INTERVAL_HOURS) * 60 * 60 * 1000;
/** A blocked job re-asks at most this often. Distinct from PROGRESS_MIN_INTERVAL_MS: the
 *  point of a blocked notice is that the requester is the blocker, so a reminder is
 *  useful, not nagging. Twelve hours was the accidental inherited value; six is a
 *  deliberate one. */
export const BLOCKED_RENOTIFY_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
/** Coalesce into ONE digest when a single chat has MORE than this many queued sends. */
export const DIGEST_THRESHOLD = 3;
/** Quiet hours (box-local): no messages 22:00–07:00 (DONE included — default hold till morning). */
export const NIGHT_START_HOUR = 22;
export const NIGHT_END_HOUR = 7;

/**
 * Coarse, conservative ETA table per department/task-type, seeded in config. An
 * honest coarse ETA beats a fabricated precise one (P1-04 step 4). Keys are
 * lower-cased department slugs/names; the DEFAULT applies to anything unlisted.
 * Refine later — the point is to never invent a precise time we can't honour.
 * A box may override any entry via TRUST_ENGINE_ETA_JSON (a JSON object).
 */
export const DEFAULT_ETA = 'within 24 hours';
const BASE_DEPARTMENT_ETA: Record<string, string> = {
  'general-task': 'within 24 hours',
  research: 'within 24 hours',
  sales: 'within 1 business day',
  'social-media': 'within 1 business day',
  marketing: 'within 2 business days',
  'web-development': 'within 2–3 business days',
  presentations: 'within 2–3 business days',
  video: 'within 3–5 business days',
};

function departmentEtaTable(): Record<string, string> {
  const raw = process.env.TRUST_ENGINE_ETA_JSON;
  if (!raw) return BASE_DEPARTMENT_ETA;
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    const merged: Record<string, string> = { ...BASE_DEPARTMENT_ETA };
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) merged[k.toLowerCase()] = v.trim();
    }
    return merged;
  } catch {
    return BASE_DEPARTMENT_ETA;
  }
}

export function etaForDepartment(department: string | null | undefined): string {
  if (!department) return DEFAULT_ETA;
  const table = departmentEtaTable();
  return table[department.toLowerCase()] ?? DEFAULT_ETA;
}

/**
 * Result of the one-off, client-safe audience confirmation ask. The caller
 * (`holdForAudienceConfirm`) writes this string VERBATIM as the
 * `audience_confirm_ask_sent` event message, so the value is the durable
 * record of WHICH ROUTE delivered the ask — 'telegram' vs 'session'.
 *
 * `'none (no requester_chat_id)'` keeps its exact historical spelling: it is
 * already written into events rows on live boxes, and rewording it would make
 * the old rows and the new ones look like different outcomes. It now means
 * "no requester address of EITHER kind".
 */
export type RequesterAudienceAskDelivery =
  | 'telegram'
  | 'session'
  | 'none (no requester_chat_id)'
  | 'send_failed';

/** Injectable only to keep the audience-confirm caller hermetic in unit tests. */
export type RequesterAudienceAskNotifier = typeof notifyTelegram;
/** The session-lane counterpart, injectable for the same reason. */
export type RequesterAudienceAskSessionNotifier = typeof notifySession;

/**
 * Send the first audience-confirmation question through the sole sanctioned
 * requester-reporting lane. This is intentionally separate from the sweep's
 * claim-and-send status messages: an audience question is a one-time prompt,
 * while the caller owns its first-hold idempotency event.
 *
 * WEBCHAT-REQUESTER-ROUTE: the chat id still WINS when present (no existing
 * task changes lane). Only when there is no chat id does this fall through to
 * the gateway session key — the case that previously returned 'none' and left
 * a webchat requester waiting on a question that was never asked.
 */
export function sendRequesterAudienceAsk(
  taskId: string,
  question: string,
  notifier: RequesterAudienceAskNotifier = notifyTelegram,
  sessionNotifier: RequesterAudienceAskSessionNotifier = notifySession,
): RequesterAudienceAskDelivery {
  try {
    // Old installs may not yet have P1-04's requester identity columns.
    const columns = queryAll<{ name: string }>('PRAGMA table_info(tasks)', []);
    const columnNames = new Set(columns.map((column) => column.name));
    if (!columnNames.has('requester_chat_id')) {
      return 'none (no requester_chat_id)';
    }
    // A box that has not yet run migration 127 has no session column to read;
    // selecting it would throw and cost the ask its (still working) chat lane.
    const hasSessionColumn = columnNames.has('requester_session_key');

    const requester = queryOne<{
      requester_chat_id: string | null;
      requester_session_key: string | null;
    }>(
      hasSessionColumn
        ? 'SELECT requester_chat_id, requester_session_key FROM tasks WHERE id = ?'
        : 'SELECT requester_chat_id, NULL AS requester_session_key FROM tasks WHERE id = ?',
      [taskId],
    );

    if (requester?.requester_chat_id) {
      return notifier({ chatId: requester.requester_chat_id, message: question })
        ? 'telegram'
        : 'send_failed';
    }

    if (requester?.requester_session_key) {
      return sessionNotifier({ sessionKey: requester.requester_session_key, message: question })
        ? 'session'
        : 'send_failed';
    }

    return 'none (no requester_chat_id)';
  } catch {
    // The caller still writes its durable first-hold event; it must accurately
    // record that a real requester send was attempted but did not complete.
    return 'send_failed';
  }
}

/**
 * Ask the OWNER a capacity question about one card.
 *
 * Deliberately a DIFFERENT recipient from `sendRequesterAudienceAsk` above. An
 * audience question belongs to whoever requested the work; a question about
 * money and subscriptions belongs to the person who PAYS for them, which is the
 * box's owner — and on a card an internal producer created there is no
 * requester to ask at all.
 *
 * Returns the same delivery labels the audience ask uses, so both are readable
 * the same way in an events row: a question nobody could receive is recorded as
 * such rather than silently looking asked.
 */
export function sendProviderChoiceAsk(
  taskId: string,
  question: string,
  notifier: RequesterAudienceAskNotifier = notifyTelegram,
  resolveOwner: () => string | null = resolveOwnerChatId,
): RequesterAudienceAskDelivery {
  try {
    const chatId = resolveOwner();
    if (!chatId) return 'none (no requester_chat_id)';
    return notifier({ chatId, message: question }) ? 'telegram' : 'send_failed';
  } catch {
    return 'send_failed';
  }
}

/**
 * SPEC S9 — the explicit private Headquarters requester channel. Deliberately
 * NOT the legacy `ceo-chat` channel: an HQ private message must never ride the
 * channel whose report-back text is broadcast company-wide.
 */
export const HQ_CHAT_CHANNEL = 'hq-chat';

/**
 * SPEC S9 — the server-owned per-turn HQ gateway key
 * `agent:<verifiedRuntimeId>:hq-<opaqueTurnId>`.
 *
 * Only this form names a Headquarters private session (the server mints it; the
 * client never supplies a gateway key). Any other gateway key — a webchat key,
 * a legacy key, a bare producer run id — is a FOREIGN session and is refused,
 * never accepted as an hq-chat binding.
 */
const HQ_CHAT_SESSION_KEY = /^agent:[^\s:]+:hq-[^\s:]+$/;

/**
 * Why an hq-chat report-back was refused. Every member is a reason
 * `validateHqChatReport` can actually return — recorded durably, never
 * downgraded to a public path.
 *
 * NOTE ON COMPANY: the bound session is the task's OWN `requester_session_key`
 * column, so the session's company and the task's company are the same row's
 * company by construction — there is no second source to disagree with, and no
 * `company_mismatch` reason exists to fabricate. The task's company IS resolved
 * (SPEC S9 "resolve bound HQ session and task company") and carried on the
 * binding / recorded in the report's metadata.
 */
export type HqChatRefusalReason =
  | 'no_task'
  | 'unknown_task'
  | 'foreign_channel'
  | 'no_bound_session'
  | 'foreign_session'
  | 'session_not_bound';

export interface HqChatBinding {
  taskId: string;
  /** The bound server-owned HQ gateway session key (the per-turn key). */
  sessionId: string;
  /**
   * The company the bound task's workspace resolves to. Null when the box's
   * fixture has no resolvable company — recorded as null, never invented.
   */
  companyId: string | null;
}

export type HqChatBindingResult =
  | { ok: true; binding: HqChatBinding }
  | { ok: false; reason: HqChatRefusalReason };

/** The opaque server-minted per-turn id inside an hq-chat gateway key. */
function hqTurnId(sessionKey: string): string | null {
  const m = sessionKey.match(/^agent:[^\s:]+:(hq-[^\s:]+)$/);
  return m ? m[1] : null;
}

/**
 * The company this task belongs to, read from its own workspace. Null when the
 * task has no workspace or the box's fixture has no workspaces table — an
 * unresolvable company is recorded as null, never guessed.
 */
function taskCompanyId(workspaceId: string | null): string | null {
  if (!workspaceId) return null;
  try {
    const row = queryOne<{ company_id: string | null }>(
      'SELECT company_id FROM workspaces WHERE id = ?',
      [workspaceId],
    );
    return row?.company_id ?? null;
  } catch {
    return null; // minimal fixture without the workspaces table
  }
}

/**
 * SPEC S9 — validate an hq-chat report-back against its BOUND task and session
 * BEFORE anything is written.
 *
 * The bound task is the row the plan's own stamp names; the bound session is the
 * `requester_session_key` that row already carries. Every failure mode is a
 * REFUSAL (`ok:false`) — never a downgrade: a foreign channel, an absent binding,
 * a bound key that is not a server-minted `hq-` per-turn key, or a planned
 * address that is some other session. There is no "close enough" branch, because
 * the one thing this lane must never do is deliver a private report somewhere
 * else.
 */
export function validateHqChatReport(input: {
  taskId: string | null | undefined;
  sessionId: string | null | undefined;
}): HqChatBindingResult {
  const taskId = (input.taskId ?? '').trim();
  if (!taskId) return { ok: false, reason: 'no_task' };

  let row: {
    id: string;
    requester_channel: string | null;
    requester_session_key: string | null;
    workspace_id: string | null;
  } | undefined;
  try {
    row = queryOne(
      'SELECT id, requester_channel, requester_session_key, workspace_id FROM tasks WHERE id = ?',
      [taskId],
    );
  } catch {
    return { ok: false, reason: 'unknown_task' };
  }
  if (!row) return { ok: false, reason: 'unknown_task' };

  // The task itself must be bound to THIS branch. A task on telegram/ceo-chat/
  // session can never be reported through the private HQ lane.
  if (row.requester_channel !== HQ_CHAT_CHANNEL) return { ok: false, reason: 'foreign_channel' };

  const bound = (row.requester_session_key ?? '').trim();
  if (!bound) return { ok: false, reason: 'no_bound_session' };
  // Only the server-minted per-turn form names an HQ private session. A webchat
  // key or a bare producer run id stored here is foreign, not a fallback target.
  if (!HQ_CHAT_SESSION_KEY.test(bound)) return { ok: false, reason: 'foreign_session' };

  const sessionId = (input.sessionId ?? '').trim();
  if (sessionId !== bound) return { ok: false, reason: 'session_not_bound' };

  return {
    ok: true,
    binding: { taskId, sessionId: bound, companyId: taskCompanyId(row.workspace_id) },
  };
}

/**
 * Persist the validated private report as a task-scoped status reference and
 * return the durable-send outcome. This is the ONLY write the hq-chat lane makes
 * — no chat transcript row, no SSE broadcast, no Telegram. Never throws: a
 * failure returns false so the caller's claim is released rather than reported
 * as delivered.
 */
export function recordHqChatReport(
  binding: HqChatBinding,
  kind: 'trust_ack' | 'trust_progress' | 'trust_done',
  message: string,
): boolean {
  try {
    run(
      `INSERT INTO task_activities (id, task_id, activity_type, message, metadata, created_at)
       VALUES (?, ?, 'hq_chat_report', ?, ?, ?)`,
      [
        uuidv4(),
        binding.taskId,
        message,
        JSON.stringify({
          route: HQ_CHAT_CHANNEL,
          kind,
          // The opaque server-minted per-turn reference — NEVER the gateway key
          // (which would put the private address into the task's activity feed).
          turnRef: hqTurnId(binding.sessionId),
          companyId: binding.companyId,
        }),
        timeNow(),
      ],
    );
    return true;
  } catch (err) {
    console.warn('[trust-engine] hq-chat report write failed:', (err as Error).message);
    return false;
  }
}

/**
 * Record a REFUSED hq-chat report honestly (SPEC S9 `report_back_uncorrelated`).
 * The refusal is durable and diagnosable; the report is not delivered anywhere.
 * Best-effort — a missing `events` table must not turn a refusal into a crash.
 */
function recordHqChatRefusal(taskId: string | null, reason: HqChatRefusalReason): void {
  try {
    run(`INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`, [
      uuidv4(),
      'report_back_uncorrelated',
      taskId,
      `report_back_uncorrelated: hq-chat report refused (${reason}) — no Telegram fallback, no broadcast`,
      new Date().toISOString(),
    ]);
  } catch {
    /* best-effort telemetry */
  }
}

/**
 * How many hq-chat refusals are already on record for a task. Three is the
 * ceiling: past that the claim is kept so the task is not planned again.
 * Never throws — an unreadable events table just means the ceiling is not hit.
 */
function hqRefusalCount(taskId: string | undefined): number {
  if (!taskId) return 0;
  try {
    return queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'report_back_uncorrelated'`,
      [taskId],
    )?.n ?? 0;
  } catch {
    return 0;
  }
}

/**
 * The resolved address for one task's requester, and the lane that reaches it.
 *
 * ONE precedence rule, applied in ONE place, so the planner, the audience ask
 * and the candidate query can never disagree about where a client is being
 * reported to: `requester_chat_id` wins whenever it is set; otherwise the
 * gateway session key. Null when neither exists — that task is genuinely
 * unreachable and is never reported on, exactly as before.
 */
export interface RequesterRoute {
  /** The address to deliver to (a chat id, or a gateway session key). */
  address: string;
  /** How to reach it: the stored channel, or REQUESTER_SESSION_CHANNEL. */
  channel: string;
  /** Short lane name recorded in the telemetry event so the route is durable. */
  route: 'chat' | 'session' | 'hq-chat';
}

export function resolveRequesterRoute(task: {
  requester_channel: string | null;
  requester_chat_id: string | null;
  requester_session_key?: string | null;
}): RequesterRoute | null {
  // SPEC S9 — the private Headquarters lane is resolved BEFORE the chat-id
  // branch, and that ordering is the whole point: a task carrying BOTH an
  // `hq-chat` channel and a stale/other chat id would otherwise be reported to
  // Telegram. An hq-chat task always takes this lane. When the bound session key
  // is missing the route is still an hq-chat route with an empty address, so
  // delivery REFUSES at the bound-session check below instead of quietly
  // downgrading to a public transport.
  if (task.requester_channel === HQ_CHAT_CHANNEL) {
    return {
      address: (task.requester_session_key ?? '').trim(),
      channel: HQ_CHAT_CHANNEL,
      route: 'hq-chat',
    };
  }
  if (task.requester_chat_id) {
    return {
      address: task.requester_chat_id,
      channel: task.requester_channel || 'telegram',
      route: 'chat',
    };
  }
  if (task.requester_session_key) {
    // The stored requester_channel is deliberately ignored here: a webchat task
    // carries no channel (ingest only stamps one alongside a chat id), and the
    // session key names its own transport.
    return {
      address: task.requester_session_key,
      channel: REQUESTER_SESSION_CHANNEL,
      route: 'session',
    };
  }
  return null;
}

// ── Types ───────────────────────────────────────────────────────────────────

/** The task shape the planner reasons over (a subset of the tasks row). */
export interface TrustTaskRow {
  id: string;
  title: string;
  status: string;
  department: string | null;
  assigned_agent_name: string | null;
  created_at: string;
  requester_channel: string | null;
  requester_chat_id: string | null;
  /** WEBCHAT-REQUESTER-ROUTE: the fallback address when there is no chat id. */
  requester_session_key: string | null;
  ack_sent_at: string | null;
  progress_last_sent_at: string | null;
  completion_sent_at: string | null;
  block_audience: string | null;
  block_needs: string | null;
  blocked_notice_sent_at: string | null;
  phase_progress_sent_at: string | null;
  last_reported_phase_label: string | null;
  /** TICKET 3 (L-13): gates the DONE message for presentations/book-writer tasks. */
  process_certificate_sha: string | null;
  source: string | null;
}

/** A deliverable pointer for a completed task (from the deliverables registry). */
export interface DeliverableInfo {
  location: string;
  summary: string;
}

/** One database stamp to apply atomically as part of claiming a send. The
 *  `guardColumn` must be NULL for the claim to succeed (the idempotency guard). */
export interface StampOp {
  taskId: string;
  guardColumn: 'ack_sent_at' | 'progress_last_sent_at' | 'completion_sent_at'
             | 'blocked_notice_sent_at' | 'phase_progress_sent_at';
  /** Additional columns to set in the same claim UPDATE (eta/result columns). */
  extraSets: Record<string, string | null>;
  eventType: 'trust_ack' | 'trust_progress' | 'trust_done' | 'trust_phase_progress';
  eventMessage: string;
  /** Present on a REPEATABLE stamp: the claim succeeds only while the column
   *  still holds this exact value (null = empty). Absent = first-send claim (IS NULL). */
  expectedPrior?: string | null;
  /** True for a stamp claimed only to mark an earlier message as covered: no events row. */
  silent?: boolean;
}

/** A planned client-facing send. `stamps` are claimed atomically before dispatch. */
export interface PlannedSend {
  chatId: string;
  channel: string;
  message: string;
  stamps: StampOp[];
  /** done-without-deliverable QC smells to escalate to the OPERATOR lane (never the client). */
  doneWithoutDeliverable: { taskId: string; title: string }[];
  /**
   * TICKET 3 (L-13 capstone fix). A DONE completion message is the exact
   * client-facing claim the L-13 shortcut deck proved can fire with no
   * mechanical check that the SOP pipeline's own postflight gate actually
   * passed. For presentations/book-writer tasks this reuses the SAME
   * process_certificate_sha invariant qc-scorer.ts already enforces on the
   * review->done DB transition (requiresRegisteredCertificate,
   * presentations-cert-gate.ts) as a SEPARATE, independent precondition on
   * the notification itself — so a task that somehow reaches status='done'
   * without a registered certificate (a future bug, a bypass, a race) still
   * cannot have its completion announced to the client. When populated, the
   * carrying PlannedSend has `stamps: []` (see executeSends: an empty
   * `stamps` array claims nothing and dispatches nothing — a structural
   * no-send, not a suppressed message body) and must be escalated to the
   * OPERATOR lane only, never retried as a client send.
   */
  heldForMissingPostflight: { taskId: string; title: string; detail: string }[];
}

export interface PlanContext {
  now: Date;
  /** Lookup a completed task's registered deliverable (null when none registered). */
  deliverableFor: (taskId: string) => DeliverableInfo | null;
  /** Chat ids that are OPERATOR/owner-internal — a trust message must NEVER target these. */
  blockedChatIds?: Set<string>;
  /** Override night-hold detection (defaults to box-local clock on `now`). */
  isNight?: boolean;
  /**
   * E4: true when the question store is already asking the client about this
   * card. The BLOCKED-on-OWNER sender stands down then — the store's coded
   * message is the one notice for that item. Defaults to "nothing is asking",
   * so every existing caller/test keeps its behaviour; the sweep wires the DB.
   */
  storeIsAsking?: (taskId: string) => boolean;
  /** Resolves a task's current phase for per-phase progress. Returns null when the task
   *  has no phase activity -- a non-pipeline task must produce NO phase messages. */
  phaseFor?: (taskId: string) => {
    label: string;        // human words, never an internal phase id
    budgetMs: number;     // this phase's budget; the silence ceiling
    doneCount: number;
    totalCount: number;
  } | null;
}

// ── Message builders ──────────────────────────────────────────────────────────

/** A department code in plain words: "web-development" -> "the web development team". */
function deptWords(department: string | null): string {
  if (!department) return 'the right team';
  const words = department.replace(/^dept-/i, '').replace(/[-_]+/g, ' ').trim().toLowerCase();
  if (!words || words === 'general task') return 'our general team';
  return `the ${words} team`;
}

function ackMessage(task: TrustTaskRow, queuedForGrooming: boolean): string {
  if (queuedForGrooming) {
    // P2-01 step 3: same honest language the board uses for a backlog-parked
    // (now "Being Prepared") card — BACKLOG_COLUMN_SUBTITLE — so the client
    // hears the identical explanation here and on the board.
    return (
      `✅ Got it — "${task.title}" is on your board and being prepared. ` +
      `${BACKLOG_COLUMN_SUBTITLE}. I'll hand it to the right team shortly and keep you posted.`
    );
  }
  const who = task.assigned_agent_name ? ` (${task.assigned_agent_name})` : '';
  return `✅ Got it — "${task.title}" was handed to ${deptWords(task.department)}${who}. I'll update you as it moves.`;
}

function progressMessage(task: TrustTaskRow, eta: string): string {
  const who = task.assigned_agent_name ?? deptWords(task.department);
  return `🔄 "${task.title}" is in progress with ${who}. Estimated completion: ${eta}.`;
}

/** WS22-f: true when an operator-supplied ask is itself plain client words. */
function isPlainClientAsk(text: string): boolean {
  // Judge the ask inside E1's own template, so its limits are the ones applied.
  const probe = buildPlainMessage({
    happened: 'One card is paused.',
    why: 'It waits for your answer.',
    best: { text },
    code: 'T-000000',
  });
  return checkPlainMessage(probe).ok;
}

function blockedMessage(task: TrustTaskRow): string {
  // WS22-f: `block_needs` is an OPERATOR instruction, never client text (see the
  // header of block-explanations.ts: "Wire ~/.openclaw/agents/<dept-slug>/ ...").
  // The notice that shipped the raw column read as machine text on the client's
  // phone. A needs value that is itself plain (an owner's own words) is kept; a
  // machine one is dropped for one fixed plain ask.
  //
  // ROW-G2 (G2, "fifth-grade words every time, recommended action first"): this
  // notice was the last client-visible path that never called the checker — the
  // text ended with no action and no code, so a reply had nothing to match. It is
  // now built through E1's builder and judged before it is sent, exactly like the
  // fan-out: a text that fails is replaced by the fixed plain message.
  const code = `T-${task.id.slice(0, 6).toUpperCase()}`;
  const needs = (task.block_needs ?? '').trim();
  const composed = buildPlainMessage({
    happened: `"${clientTitle(task.title)}" is paused waiting on you.`,
    why: needs && isPlainClientAsk(needs)
      ? `I need this from you to continue: ${needs}.`
      : 'I need a decision or some input from you before I can continue.',
    best: { text: 'go ahead and the work picks up again', reply: 'YES' },
    others: [{ text: 'say what you want instead, in your own words' }],
    code,
  });
  const checked = checkPlainMessage(composed);
  if (checked.ok) return composed;
  logPlainFanoutFailure(task.id, code, checked.problems, `blocked:${task.id}`);
  return fixedPlainFanoutMessage(code);
}

/** Per-phase progress. Names the phase in the requester's words and says what is next.
 *  Deliberately NOT the tool trace: the operator has already received
 *  "Exec run # Check -> run python3 inline script -> print text running" from an agent
 *  asked for status, which is why this unit exists. Never emit an internal phase
 *  identifier -- pass the human label. */
function phaseProgressMessage(
  task: TrustTaskRow,
  phaseLabel: string,
  doneCount: number,
  totalCount: number,
): string {
  const of = totalCount > 0 ? ` (step ${doneCount} of ${totalCount})` : '';
  return `🔄 "${task.title}" — ${phaseLabel}${of}. I'll tell you when the next step finishes.`;
}

function doneMessage(task: TrustTaskRow, deliverable: DeliverableInfo | null): string {
  if (deliverable) {
    const isLink = /^https?:\/\//i.test(deliverable.location);
    return isLink
      ? `✅ Done: "${task.title}". ${deliverable.summary} Find it here: ${deliverable.location}`
      : `✅ Done: "${task.title}". ${deliverable.summary} The file is called "${path.basename(deliverable.location)}". Open this task on your board to get it.`;
  }
  // NEVER fabricate a location. Honest completion + ask-for-details.
  return `✅ Done: "${task.title}". It's completed — ask me for details and I'll pull them up.`;
}

// ── The pure planner ─────────────────────────────────────────────────────────

/** The hour (0-23) in the box's configured client time zone. */
export function quietClockHour(now: Date): number {
  const read = (zone: string): number =>
    Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(now));
  const zone = (process.env.TRUST_ENGINE_TIMEZONE || 'America/New_York').trim();
  try {
    const h = read(zone);
    if (Number.isFinite(h)) return h;
  } catch {
    /* unknown zone name — fall through to the default */
  }
  return read('America/New_York');
}

export function isQuietHour(now: Date): boolean {
  const h = quietClockHour(now);
  return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR;
}

/**
 * Message types that are NOT held by quiet hours.
 *
 * A client waiting on a deck wants "it's ready" and "it's stuck" the moment they are
 * true; those two are the entire reason the report-back loop exists. ACK and PROGRESS
 * are courtesy updates and stay held until 07:00, because a 02:00 "it's in progress"
 * is a notification with no action behind it.
 *
 * Keyed off the task STATUS, not the message text, so the rule cannot drift from the
 * planner's own branches: 'done' -> the DONE message (planSends, the `status === 'done'`
 * branch); 'blocked' + block_audience 'OWNER' -> the BLOCKED-on-owner ask.
 *
 * COST, stated plainly: NIGHT_START_HOUR/NIGHT_END_HOUR are evaluated with
 * quietClockHour(), which reads the hour in TRUST_ENGINE_TIMEZONE (default Eastern),
 * NOT the box clock. A client elsewhere can now receive a DONE or BLOCKED message
 * during THEIR night. That is a deliberate trade: a nine-hour delay on "your deck is
 * ready" was judged worse than an off-hours ping on the two messages a client is
 * actually waiting for.
 */
export function bypassesQuietHours(task: TrustTaskRow): boolean {
  if (task.status === 'done') return true;
  if (task.status === 'blocked' && task.block_audience === 'OWNER') return true;
  return false;
}

function ageMs(now: Date, iso: string): number {
  const t = parseDbTime(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : now.getTime() - t;
}

/**
 * E4: is the question store already asking the client about this card?
 *
 * `planSends` is the PURE planner (no IO), so the lookup is injected through
 * `PlanContext.storeIsAsking` and defaults to "nothing is asking" — every
 * existing test and caller keeps its exact behaviour, and the sweep wires the
 * real DB lookup in. Best-effort on the real lookup: an un-migrated box reports
 * false, which keeps the old notice rather than silencing it.
 */
function storeAskingFor(taskId: string): boolean {
  try {
    return !!queryOne<{ x: number }>(
      'SELECT 1 AS x FROM owner_questions WHERE task_id = ? AND answered_at IS NULL LIMIT 1',
      [taskId],
    );
  } catch {
    return false;
  }
}

/** Earlier-stage stamps a later message makes pointless. Claimed with the
 *  later message so the earlier one is never sent after it. */
function covers(task: TrustTaskRow, cols: Array<'ack_sent_at' | 'progress_last_sent_at'>): StampOp[] {
  return cols
    .filter((c) => !task[c])
    .map((c) => ({
      taskId: task.id,
      guardColumn: c,
      extraSets: {},
      eventType: c === 'ack_sent_at' ? ('trust_ack' as const) : ('trust_progress' as const),
      eventMessage: '',
      silent: true,
    }));
}

/**
 * Given the candidate tasks and context, produce the list of client-facing sends
 * to make right now. Pure: no IO, no clock reads beyond `ctx.now`. This is the
 * unit under test — every P1-04 QC break-it probe exercises it directly.
 */
export function planSends(tasks: TrustTaskRow[], ctx: PlanContext): PlannedSend[] {
  const night = ctx.isNight ?? isQuietHour(ctx.now);
  // Quiet hours: hold the COURTESY messages (ACK, PROGRESS) — nothing is stamped for
  // them, so every held send is re-attempted after 07:00 by the next sweep. DONE and
  // BLOCKED-on-owner are carved out (bypassesQuietHours) because a client is waiting
  // on those two and a nine-hour hold on "your deck is ready" is the complaint this
  // engine exists to answer.
  const candidates = night ? tasks.filter(bypassesQuietHours) : tasks;
  if (candidates.length === 0) return [];

  // One send per task per sweep (whichever message is due). Grouped by chat at
  // the end so >DIGEST_THRESHOLD sends to one chat coalesce into a digest.
  const perTask: PlannedSend[] = [];

  for (const task of candidates) {
    // WEBCHAT-REQUESTER-ROUTE: one resolver decides the address AND the lane.
    // `chatId` keeps its name because it is still PlannedSend.chatId — the
    // address field — it is simply no longer always a chat id.
    const route = resolveRequesterRoute(task);
    if (!route) continue; // no address of either kind => never reported on
    const chatId = route.address;
    // NEVER target a SYSTEM/operator-internal audience with a client trust message.
    if (ctx.blockedChatIds?.has(chatId)) continue;
    const channel = route.channel;
    // Stamped into every telemetry event this task produces, so the operator
    // trail says WHICH route carried the message, not just that one went. The
    // parenthesized slot is the existing convention (`trust_progress(blocked)`)
    // and `extractClientMessage` already strips it, so nothing leaks to the UI.
    const via = route.route;

    // ── Message 3 — DONE (highest priority: a finished task's client is waiting) ──
    if (task.status === 'done' && !task.completion_sent_at) {
      // TICKET 3 (L-13): mechanical postflight gate on the notification itself,
      // independent of how the task reached status='done'. currentStatus is
      // passed as a value OTHER than 'done' deliberately — the underlying
      // helper short-circuits to { applies: false } when currentStatus ===
      // targetStatus (it's built for gating a live transition, not a
      // post-hoc check), so this call asks "would THIS task, department, and
      // cert state be allowed to become done right now" rather than relying
      // on a transition that has, by definition, already happened.
      const certGate = requiresRegisteredProof({
        taskId: task.id,
        department: task.department,
        currentStatus: 'review',
        targetStatus: 'done',
        storedCert: task.process_certificate_sha,
        sopAuthoringForTaskId: null,
        source: task.source,
      });
      if (certGate.applies && !certGate.ok) {
        perTask.push({
          chatId,
          channel,
          message: '',
          stamps: [], // structural no-send — see PlannedSend.heldForMissingPostflight doc
          doneWithoutDeliverable: [],
          heldForMissingPostflight: [{
            taskId: task.id,
            title: task.title,
            detail:
              `task ${task.id} ("${task.title}") reached status='done' with NO registered ` +
              `process_certificate_sha — the completion message was HELD, not sent. ${certGate.error ?? ''} ` +
              `${certGate.remediation ?? ''}`.trim(),
          }],
        });
        continue;
      }
      const deliverable = ctx.deliverableFor(task.id);
      const message = doneMessage(task, deliverable);
      const extraSets: Record<string, string | null> = {
        result_summary: deliverable ? deliverable.summary : 'Completed (no deliverable registered).',
        result_location: deliverable ? deliverable.location : null,
      };
      perTask.push({
        chatId,
        channel,
        message,
        stamps: [
          {
            taskId: task.id,
            guardColumn: 'completion_sent_at',
            extraSets,
            eventType: 'trust_done',
            eventMessage: `trust_done(${via}) -> ${chatId}: ${message}`,
          },
          ...covers(task, ['ack_sent_at', 'progress_last_sent_at']),
        ],
        doneWithoutDeliverable: deliverable ? [] : [{ taskId: task.id, title: task.title }],
        heldForMissingPostflight: [],
      });
      continue;
    }

    // ── Message 2 — BLOCKED on OWNER (the phantom-spec finding: the ask never reached anyone) ──
    if (task.status === 'blocked' && task.block_audience === 'OWNER') {
      // E4: ONE answerable notice per item. When the question store is already
      // asking the client about this card (the stop chokepoint or the QC stop
      // opened a question), THIS sender stands down: its "paused waiting on you"
      // carries no code, and a second wording for the same item is the defect
      // (section 2.2 item 6, up to four messages). The store's own reminder is
      // the client's reminder.
      const storeIsAsking = (ctx.storeIsAsking ?? (() => false))(task.id);
      // U065: blocked-with-reason has its OWN stamp. Until 2026-07-26 it shared
      // progress_last_sent_at, which produced two wrong behaviours: a task that blocked
      // before its first progress message never received a progress message at all, and a
      // task that blocked within PROGRESS_MIN_INTERVAL_MS of a progress message stayed
      // silent about being blocked for up to twelve hours. "Paused waiting on you" is a
      // STATE CHANGE and is never throttled against an unrelated message.
      const throttled =
        task.blocked_notice_sent_at !== null &&
        ageMs(ctx.now, task.blocked_notice_sent_at) < BLOCKED_RENOTIFY_INTERVAL_MS;
      if (!storeIsAsking && !throttled && !(night && task.blocked_notice_sent_at !== null)) {
        const message = blockedMessage(task);
        perTask.push({
          chatId,
          channel,
          message,
          stamps: [
            {
              taskId: task.id,
              guardColumn: 'blocked_notice_sent_at',
              extraSets: {},
              eventType: 'trust_progress',
              eventMessage: `trust_progress(blocked,${via}) -> ${chatId}: ${message}`,
              expectedPrior: task.blocked_notice_sent_at,
            },
            ...covers(task, ['ack_sent_at']),
          ],
          doneWithoutDeliverable: [],
          heldForMissingPostflight: [],
        });
        continue;
      }
    }

    // ── Message 3 — PER-PHASE PROGRESS (U065) ──
    // Below BLOCKED on purpose: a blocked job must ask for what it needs, not report a
    // phase. Above ACK on purpose: a moving job has already been acknowledged.
    // Held during quiet hours (see isQuietHour) -- unlike done and blocked, a phase
    // report is never urgent enough to wake anyone. U044 must NOT carve this out.
    if (task.status === 'in_progress' && task.progress_last_sent_at && !night) {
      const phase = ctx.phaseFor?.(task.id);
      if (phase && phase.label) {
        // FIX 24: the send is gated on BOTH the phase's own budget (silence
        // ceiling — the old behavior) and the global PROGRESS_MIN_INTERVAL_MS
        // floor (1h shipped). A phase that advanced 30 minutes after the last
        // report is HELD until the 1h floor elapses — at most one progress
        // message per task per hour, phase budget or not.
        const stale =
          task.phase_progress_sent_at === null ||
          (ageMs(ctx.now, task.phase_progress_sent_at) >= phase.budgetMs &&
            ageMs(ctx.now, task.phase_progress_sent_at) >= PROGRESS_MIN_INTERVAL_MS);
        const advanced = phase.label !== task.last_reported_phase_label;
        if (advanced && stale) {
          const message = phaseProgressMessage(task, phase.label, phase.doneCount, phase.totalCount);
          perTask.push({
            chatId,
            channel,
            message,
            stamps: [
              {
                taskId: task.id,
                guardColumn: 'phase_progress_sent_at',
                extraSets: { last_reported_phase_label: phase.label },
                eventType: 'trust_phase_progress',
                eventMessage: `trust_phase_progress(${via}) -> ${chatId}: ${message}`,
                expectedPrior: task.phase_progress_sent_at,
              },
            ],
            doneWithoutDeliverable: [],
            heldForMissingPostflight: [],
          });
          continue;
        }
      }
    }

    // ── Message 2 — IN-PROGRESS + ETA (first in-progress touch only) ──
    if (task.status === 'in_progress' && !task.progress_last_sent_at) {
      const eta = etaForDepartment(task.department);
      const message = progressMessage(task, eta);
      perTask.push({
        chatId,
        channel,
        message,
        stamps: [
          {
            taskId: task.id,
            guardColumn: 'progress_last_sent_at',
            extraSets: { eta_estimate: eta },
            eventType: 'trust_progress',
            eventMessage: `trust_progress(${via}) -> ${chatId}: ${message}`,
          },
          ...covers(task, ['ack_sent_at']),
        ],
        doneWithoutDeliverable: [],
        heldForMissingPostflight: [],
      });
      continue;
    }

    // ── Message 1 — ACK (past backlog, or 10 min after ingest, whichever first) ──
    if (!task.ack_sent_at && task.status !== 'done' && !night) {
      const pastBacklog = task.status !== 'backlog' && task.status !== 'inbox';
      const graceElapsed = ageMs(ctx.now, task.created_at) >= ACK_BACKLOG_GRACE_MS;
      if (pastBacklog || graceElapsed) {
        // Still in backlog after the grace window => honest "queued for grooming".
        const queuedForGrooming = !pastBacklog && graceElapsed;
        const message = ackMessage(task, queuedForGrooming);
        perTask.push({
          chatId,
          channel,
          message,
          stamps: [
            {
              taskId: task.id,
              guardColumn: 'ack_sent_at',
              extraSets: {},
              eventType: 'trust_ack',
              eventMessage: `trust_ack(${via}) -> ${chatId}: ${message}`,
            },
          ],
          doneWithoutDeliverable: [],
          heldForMissingPostflight: [],
        });
        continue;
      }
    }
  }

  // ── Digest coalescing: >DIGEST_THRESHOLD sends to a single chat => ONE message ──
  const byChat = new Map<string, PlannedSend[]>();
  for (const s of perTask) {
    const arr = byChat.get(s.chatId) ?? [];
    arr.push(s);
    byChat.set(s.chatId, arr);
  }

  const out: PlannedSend[] = [];
  for (const chatId of Array.from(byChat.keys())) {
    const allSends: PlannedSend[] = byChat.get(chatId) ?? [];
    // TICKET 3: a held (certificate-missing) entry carries stamps: [] and an
    // empty message — it is a structural no-send, never a real client update.
    // Keep it OUT of digest coalescing entirely (no blank bullet line in a
    // client-facing digest) — it always passes through untouched below, and
    // executeSends still treats it as a no-op regardless of bucketing.
    const held = allSends.filter((s) => s.heldForMissingPostflight.length > 0);
    const sends = allSends.filter((s) => s.heldForMissingPostflight.length === 0);
    out.push(...held);
    if (sends.length === 0) continue;
    if (sends.length <= DIGEST_THRESHOLD) {
      out.push(...sends);
      continue;
    }
    // Coalesce: one digest message, ALL stamps claimed together, all smells merged.
    const lines = sends.map((s: PlannedSend) => `• ${s.message}`);
    const digest: PlannedSend = {
      chatId,
      channel: sends[0].channel,
      message: `Here are ${sends.length} quick updates:\n${lines.join('\n')}`,
      stamps: sends.flatMap((s: PlannedSend) => s.stamps),
      doneWithoutDeliverable: sends.flatMap((s: PlannedSend) => s.doneWithoutDeliverable),
      heldForMissingPostflight: [],
    };
    out.push(digest);
  }
  return out;
}

// ── The executor (IO) ─────────────────────────────────────────────────────────

export interface ExecuteContext {
  now: Date;
  /**
   * Injected sender. When omitted, the DEFAULT dispatcher routes BY CHANNEL
   * (P5-01 step 2 — one trust engine, two channels): a `ceo-chat` plan is written
   * into the "My AI CEO" chat transcript so the report-back renders as a chat
   * event in that UI; every other channel goes to Telegram via notify.ts. Tests
   * may override to capture sends. Returns true when a send was DISPATCHED.
   */
  send?: (chatId: string, message: string, channel?: string) => boolean;
  /** Injected operator-lane escalation for the done-without-deliverable QC smell. */
  escalate?: (message: string) => void;
}

/** Map a plan's stamps to the ceo-chat trust `kind` used for UI styling. */
function trustKindFor(plan: PlannedSend): 'trust_ack' | 'trust_progress' | 'trust_done' {
  const t = plan.stamps[0]?.eventType;
  if (t === 'trust_ack') return 'trust_ack';
  if (t === 'trust_done') return 'trust_done';
  return 'trust_progress';
}

/**
 * The channel-aware DEFAULT sender (P5-01 step 2). `ceo-chat` report-backs are
 * written into `ceo_chat_messages` (the My AI CEO transcript) instead of
 * Telegram; every other channel uses notifyTelegram. Never throws — a write
 * failure returns false so the durable stamp is preserved and the row simply
 * isn't counted as sent (no duplicate risk).
 *
 * U60/JM-U63c (J.0.7 threading fix): `plan.stamps[0].taskId` is passed through
 * to `appendTrustMessage` so the written row can be joined back to the
 * Operations Rail card that spawned it (previously dropped here). A broadcast
 * on the existing SSE bus follows the write so a connected rail updates within
 * ~2s without waiting on its 15s poll fallback; the broadcast is fire-and-forget
 * and never affects the send's success/failure outcome.
 */
function defaultTrustSend(plan: PlannedSend): boolean {
  // ── SPEC S9 — THE PRIVATE HQ-CHAT BRANCH, FIRST AND FAIL-CLOSED ─────────────
  // This branch is deliberately ahead of the ceo-chat and Telegram branches and
  // has exactly ONE exit per path: validate the bound session/task, then write
  // the private task-scoped report. A plan whose binding does not validate is
  // REFUSED (`false` → claim released → recorded `report_back_uncorrelated`).
  // It never reaches `appendTrustMessage`, `broadcast` or `notifyTelegram`: the
  // 2026-10-04 defect this closes was the inspected engine broadcasting
  // ceo-chat report-back text company-wide and falling back to Telegram for
  // unknown channels.
  if (plan.channel === HQ_CHAT_CHANNEL) {
    // EVERY task this plan carries is validated against the plan's session — a
    // coalesced digest names more than one task, and one unbound member is enough
    // to make the whole send refuse rather than deliver a private report to a
    // recipient the plan cannot justify.
    const taskIds = plan.stamps.map((stamp) => stamp.taskId);
    let refusingTaskId: string | null = taskIds[0] ?? null;
    const bindings: HqChatBinding[] = [];
    let failure: HqChatRefusalReason | null = taskIds.length === 0 ? 'no_task' : null;
    for (const candidateId of taskIds) {
      const validation = validateHqChatReport({ taskId: candidateId, sessionId: plan.chatId });
      if (!validation.ok) {
        failure = validation.reason;
        refusingTaskId = candidateId;
        break;
      }
      bindings.push(validation.binding);
    }
    if (failure) {
      recordHqChatRefusal(refusingTaskId, failure);
      recordUndeliverable(
        'hq_chat_report_refused',
        `hq-chat report for task ${refusingTaskId ?? '(none)'} refused (${failure}); ` +
          `claim released — no Telegram fallback, no company-wide broadcast.`,
      );
      return false;
    }
    const kind = trustKindFor(plan);
    // A request is only DURABLY delivered when every task it carries got its
    // task-scoped reference; a partial write must not read as success.
    return bindings.every((b) => recordHqChatReport(b, kind, plan.message));
  }
  if (plan.channel === CEO_CHAT_CHANNEL) {
    const taskId = plan.stamps[0]?.taskId ?? null;
    const kind = trustKindFor(plan);
    try {
      appendTrustMessage(plan.chatId, plan.message, kind, taskId);
    } catch (err) {
      console.warn('[trust-engine] ceo-chat report-back write failed:', (err as Error).message);
      return false;
    }
    try {
      if (taskId) {
        broadcast({
          type: 'ceo_chat_task_status',
          payload: { taskId, sessionId: plan.chatId, kind, message: plan.message },
        });
      }
    } catch (err) {
      // Never let a broadcast failure undo an already-durable write.
      console.warn('[trust-engine] ceo-chat status broadcast failed (non-fatal):', (err as Error).message);
    }
    return true;
  }
  // WEBCHAT-REQUESTER-ROUTE: a requester with no chat id is addressed by the
  // gateway session key the planner resolved into plan.chatId. Same
  // fire-and-forget contract as the Telegram lane (true = dispatched), so
  // executeSends's claim/release logic needs no special case.
  if (plan.channel === REQUESTER_SESSION_CHANNEL) {
    return notifySession({ sessionKey: plan.chatId, message: plan.message });
  }
  return notifyTelegram({ chatId: plan.chatId, message: plan.message });
}

export interface ExecuteResult {
  sent: number;
  claimed: number;
  skipped: number;
  /** Claims this run wrote and then released because the transport proved the send
   *  did not happen. A non-zero value is a real alarm, not noise. */
  released: number;
  /** Plans skipped untouched because client sends are muted or on hold. */
  held: number;
}

/**
 * Release a claim this iteration wrote, when the transport PROVED the send did not
 * happen. Narrow by construction: the guard column must still hold the exact
 * timestamp this iteration wrote (`claimedAt`), so a concurrent sweep's fresher
 * claim is never clobbered. Every column the claim set — the guard plus any
 * `extraSets` — is reset together, so a released row carries no half-applied
 * result_summary/result_location.
 *
 * Returns the number of stamps actually released (0 when another worker moved on).
 * Never throws: this runs on a failure path and must not turn a non-send into a crash.
 */
function releaseUnsentClaims(stamps: StampOp[], claimedAt: string): number {
  let released = 0;
  for (const stamp of stamps) {
    try {
      const sets: string[] = [`${stamp.guardColumn} = ?`, 'updated_at = ?'];
      const params: (string | null)[] = [stamp.expectedPrior ?? null, claimedAt];
      for (const col of Object.keys(stamp.extraSets)) {
        sets.push(`${col} = NULL`);
      }
      params.push(stamp.taskId, claimedAt);
      const res = run(
        `UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND ${stamp.guardColumn} = ?`,
        params,
      );
      released += res.changes;
    } catch (err) {
      console.warn(
        '[trust-engine] claim release failed for task %s (%s); the stamp stays and the row will not be re-planned:',
        stamp.taskId,
        stamp.guardColumn,
        (err as Error).message,
      );
    }
  }
  return released;
}

/**
 * Execute planned sends CLAIM-then-dispatch. For each plan: within a single
 * transaction, claim every stamp (`UPDATE ... WHERE <guard> IS NULL`) and write
 * its events row; if EVERY stamp claim affected 0 rows the send was already made
 * by another worker => skip (no duplicate). Only after the claim commits do we
 * dispatch the fire-and-forget gateway send. The durable stamp is the sole
 * idempotency guard (P1-04 step 7).
 */
export function executeSends(plans: PlannedSend[], ctx: ExecuteContext): ExecuteResult {
  // Channel-aware dispatch: an injected ctx.send wins (tests / custom routers);
  // otherwise the DEFAULT routes ceo-chat → chat transcript, else → Telegram.
  const dispatch = (plan: PlannedSend): boolean =>
    ctx.send ? ctx.send(plan.chatId, plan.message, plan.channel) : defaultTrustSend(plan);
  const escalate =
    ctx.escalate ??
    ((message: string) => notifySystem(message, { agent: 'trust-engine', action: 'escalate' }));
  const nowIso = ctx.now.toISOString();

  let released = 0;
  let sent = 0;
  let claimed = 0;
  let skipped = 0;
  let held = 0;

  // CC-053: when no sender is injected and the box's owner sends are muted or on
  // hold, a Telegram/session send cannot go out at all this run.
  const gatewayOff = !ctx.send && (ownerSendsSuppressed() || ownerSendsHeld());

  for (const plan of plans) {
    // TICKET 3 (L-13): a held (certificate-missing) plan has stamps: [] by
    // construction (see PlannedSend.heldForMissingPostflight) — it would
    // otherwise fall into the generic `!anyClaimed => skipped, continue` path
    // below and its smell would NEVER reach the operator lane. Handle it
    // first, unconditionally: escalate, count as skipped (nothing was ever
    // going to be claimed or sent), and move on — never attempt dispatch.
    const heldForMissingPostflight = plan.heldForMissingPostflight ?? [];
    if (heldForMissingPostflight.length > 0) {
      for (const holding of heldForMissingPostflight) {
        escalate(`[trust-engine] completion_notification_held: ${holding.detail}`);
      }
      skipped += 1;
      continue;
    }

    // CC-053: a Telegram or session send cannot go out right now. Do not claim,
    // do not write an event, do not release: leave the row exactly as it is so it
    // is planned again when the hold lifts. (The two in-app channels still write.)
    if (gatewayOff && plan.channel !== CEO_CHAT_CHANNEL && plan.channel !== HQ_CHAT_CHANNEL) {
      held += 1;
      continue;
    }

    // ── Claim: durable stamp BEFORE dispatch (transactional outbox). ──
    // A plan's stamp-claims AND their events rows commit together inside ONE
    // explicit transaction, so a crash mid-claim can never leave a half-applied
    // plan (some stamps taken, others not) — the whole claim is all-or-nothing,
    // exactly as the executeSends contract above promises.
    const anyClaimed = transaction(() => {
      let claimedInTx = false;
      for (const stamp of plan.stamps) {
        const sets: string[] = [`${stamp.guardColumn} = ?`, 'updated_at = ?'];
        const params: (string | null)[] = [nowIso, nowIso];
        for (const [col, val] of Object.entries(stamp.extraSets)) {
          sets.push(`${col} = ?`);
          params.push(val);
        }
        params.push(stamp.taskId);
        const repeatable = Object.prototype.hasOwnProperty.call(stamp, 'expectedPrior');
        if (repeatable) params.push(stamp.expectedPrior ?? null);
        const res = run(
          `UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND ${stamp.guardColumn} IS ${repeatable ? '?' : 'NULL'}`,
          params,
        );
        if (res.changes > 0) {
          claimedInTx = true;
          // Operator-visibility events row so the board Activity tab shows the
          // client-communication trail (P1-04 step 8, feeds P2-02). Best-effort:
          // a missing events table on a very old box must never roll back the
          // durable stamp, so the insert is swallowed but stays inside the tx.
          if (!stamp.silent) {
            try {
              run(
                `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
                [uuidv4(), stamp.eventType, stamp.taskId, stamp.eventMessage, nowIso],
              );
            } catch {
              // events row is best-effort telemetry — never block the send on it.
            }
          }
        }
      }
      return claimedInTx;
    });

    if (!anyClaimed) {
      // Every stamp was already claimed by a prior sweep/worker => no duplicate.
      skipped += 1;
      continue;
    }
    claimed += 1;

    // ── Dispatch AFTER the claim is durable. Fire-and-forget. ──
    // A throw here simulates a crash in the send step: the claim is already
    // committed (durable stamp), so the row is NOT re-planned on the next sweep
    // and NO duplicate can be produced. The throw is swallowed so one bad send
    // never aborts the rest of the batch.
    let dispatched = false;
    let threw = false;
    try {
      dispatched = dispatch(plan);
    } catch (err) {
      threw = true;
      console.warn('[trust-engine] send threw before the transport spawned:', (err as Error).message);
      dispatched = false;
    }
    if (dispatched) {
      sent += 1;
    } else if (plan.channel === HQ_CHAT_CHANNEL && hqRefusalCount(plan.stamps[0]?.taskId) >= 3) {
      // Three refusals are on record for this task. Keep the claim so it is not
      // planned again; the refusal events are the durable account.
      skipped += 1;
    } else {
      // PROVABLE NON-SEND. The transport returns false in exactly two cases, both
      // of which mean nothing was queued: the suppression short-circuit
      // (notify.ts:617, before execFile) and a synchronous throw. The ceo-chat
      // branch's false (notify/appendTrustMessage write failure, trust-engine
      // defaultTrustSend) is likewise a real non-write. In all of them the claim
      // this iteration wrote is a lie, so release it and record it.
      //
      // NOT COVERED: a gateway that accepts and later fails. `notifyTelegram` is
      // async execFile and returns true before the child runs, so that outcome is
      // indistinguishable from success here. See U043 Part B (senior).
      const releasedCount = releaseUnsentClaims(plan.stamps, nowIso);
      released += releasedCount;
      if (releasedCount > 0) {
        recordUndeliverable(
          'trust_send_not_dispatched',
          `trust-engine released ${releasedCount} claim(s) for task(s) ` +
            `${plan.stamps.map((s) => `${s.taskId}:${s.guardColumn}`).join(', ')} ` +
            `— the transport reported a provable non-send (${threw ? 'threw' : 'returned false'}); ` +
            `the row will be re-planned on the next sweep.`,
        );
      }
    }

    // ── done-without-deliverable QC smell -> OPERATOR lane ONLY (never the client). ──
    for (const smell of plan.doneWithoutDeliverable) {
      escalate(
        `[trust-engine] done_without_deliverable: task ${smell.taskId} ("${smell.title}") ` +
          `completed with ZERO registered deliverables — client was told "ask me for details" ` +
          `(no location fabricated). This is a QC smell worth checking.`,
      );
    }
  }

  return { sent, claimed, skipped, released, held };
}

// ── DB glue: load candidates + deliverable lookup ─────────────────────────────

/**
 * Columns the sweep needs, joined to the assigned agent's display name.
 *
 * WEBCHAT-REQUESTER-ROUTE: the WHERE now ORs over BOTH requester addresses —
 * a task addressable only by gateway session key was previously filtered out
 * here, which is why nothing downstream could ever reach a webchat requester
 * no matter what the planner did.
 *
 * `sessionExpr` is 't.requester_session_key' once migration 127 has run and the
 * literal NULL before that. A box mid-upgrade (the schema self-heal defers some
 * migrations) would otherwise throw "no such column" out of the 2-minute sweep
 * and take the WHOLE report-back loop down — including the Telegram lane, which
 * has nothing to do with this change. Degrading to the old behaviour is the
 * only acceptable failure here.
 */
function candidateSql(): string {
  let sessionExpr = 'NULL';
  try {
    const columns = queryAll<{ name: string }>('PRAGMA table_info(tasks)', []);
    if (columns.some((column) => column.name === 'requester_session_key')) {
      sessionExpr = 't.requester_session_key';
    }
  } catch {
    // Unreadable schema — keep the pre-127 shape rather than risk the sweep.
  }
  return `
  SELECT t.id, t.title, t.status, t.department, a.name AS assigned_agent_name,
         t.created_at, t.requester_channel, t.requester_chat_id,
         ${sessionExpr} AS requester_session_key,
         t.ack_sent_at, t.progress_last_sent_at, t.completion_sent_at,
         t.block_audience, t.block_needs, t.blocked_notice_sent_at, t.phase_progress_sent_at, t.last_reported_phase_label,
         t.process_certificate_sha, t.source
    FROM tasks t
    LEFT JOIN agents a ON t.assigned_agent_id = a.id
   WHERE (t.requester_chat_id IS NOT NULL
          OR ${sessionExpr} IS NOT NULL
          -- SPEC S9: an hq-chat task is a candidate even when its bound session
          -- is missing, so the private lane REFUSES it on the record instead of
          -- making it invisible. The value is new to this release, so no
          -- pre-existing row changes lane.
          OR t.requester_channel = '${HQ_CHAT_CHANNEL}')
     AND t.archived_at IS NULL
     -- Ad to Text projections have their own private handoff ledger.
     AND COALESCE(t.source, '') <> '${AD_TO_TEXT_BOARD_SOURCE}'
     AND (
       (t.ack_sent_at IS NULL AND t.status != 'done')
       OR (t.status = 'in_progress' AND t.progress_last_sent_at IS NULL)
       OR (t.status = 'blocked' AND t.block_audience = 'OWNER'
           AND (t.blocked_notice_sent_at IS NULL
                OR t.blocked_notice_sent_at < ?))
       OR (t.status = 'done' AND t.completion_sent_at IS NULL)
       OR (t.status = 'in_progress' AND t.progress_last_sent_at IS NOT NULL)
     )
`;
}

export function loadCandidateTasks(taskId?: string): TrustTaskRow[] {
  const blockedCutoff = new Date(Date.now() - BLOCKED_RENOTIFY_INTERVAL_MS).toISOString();
  const CANDIDATE_SQL = candidateSql();
  if (taskId) {
    const row = queryOne<TrustTaskRow>(`${CANDIDATE_SQL} AND t.id = ?`, [blockedCutoff, taskId]);
    return row ? [row] : [];
  }
  // Cap per sweep so a large backlog can never fan out an unbounded burst; the
  // next 2-minute sweep drains the rest. Ordered oldest-first (fairness).
  return queryAll<TrustTaskRow>(`${CANDIDATE_SQL} ORDER BY t.created_at ASC LIMIT 200`, [blockedCutoff]);
}

/** Resolve a completed task's newest registered deliverable into a client-safe
 *  summary + location. Returns null when the task has no deliverable row. */
export function loadDeliverable(taskId: string): DeliverableInfo | null {
  try {
    const row = queryOne<{ title: string | null; path: string | null; deliverable_type: string | null }>(
      `SELECT title, path, deliverable_type FROM task_deliverables
        WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`,
      [taskId],
    );
    if (!row || !row.path) return null;
    const label = row.title?.trim() || row.deliverable_type?.trim() || 'the result';
    return { location: row.path, summary: `Here's ${label}.` };
  } catch {
    // task_deliverables absent on a very old box — treat as no deliverable.
    return null;
  }
}

/** The set of OPERATOR/owner-internal chat ids a trust message must never target. */
function internalChatIds(): Set<string> {
  const ids = new Set<string>();
  try {
    const op = resolveOperatorChatId();
    if (op) ids.add(op);
  } catch { /* best-effort */ }
  // NOTE: the OWNER chat id is intentionally NOT excluded — on a single-owner
  // client box the owner IS the client the trust engine reports to. Only the
  // OPERATOR-internal audience is excluded. resolveOwnerChatId is imported to keep
  // the contract explicit and available to future multi-tenant refinements.
  void resolveOwnerChatId;
  return ids;
}

export interface SweepResult extends ExecuteResult {
  scanned: number;
  skippedReason?: string;
}

// ── E3: the fan-out — one item reaches EVERY channel the client has ──────────
//
// Any block, error, hold or approval the Command Center shows must also go, at
// the same moment, to every address the client has: the task's requester chat
// (task chat), the registered owner chat, and the task's OpenClaw session. One
// record per item; the item's code rides in every message so a reply anywhere
// lands on the right record. Dedup is one send per item per channel, keyed on
// the record: an `events` row `fanout_sent` whose metadata holds
// `{ item_id, channel, address_hash }`, claimed by an insert-before-send so a
// restart or a second sweep can never double-message. No new table.
//
// E11 owns reminders; this fires only when an item is created or becomes
// pending (the trust sweep calls it once per sweep over the open items).

export const FANOUT_SENT_EVENT_TYPE = 'fanout_sent';

/** One delivery address the client has, and how to reach it. */
export interface FanoutChannel {
  /** Stable channel label; also the dedup key half. */
  channel: 'task_chat' | 'owner_chat' | 'task_session';
  address: string;
}

export interface FanoutItem {
  /** The record's own id — the item code carries a readable short code. */
  item_id: string;
  code: string;
  kind: 'blocked_task' | 'approval_request' | 'question';
  title: string;
  /** The four parts, already written in plain words. */
  what_happened: string;
  why_it_matters: string;
  best_next_step: string;
  other_choices: string;
  task_id: string | null;
  /** The exact address the first-ask lane already used (never re-sent here). */
  already_sent_address?: string | null;
  /** F53FU1: the stored PLAN MODE answers in plain words, kept even when the fixed message replaces the text. */
  plan_lines?: string[];
}

/** The four-part text, in order, the code above the last line, so every message
 *  ENDS with something the client can do (PLAIN_STOP_MESSAGE_V1's last-line rule). */
export function composeFanoutMessage(item: FanoutItem): string {
  // WS22-f: the last two lines are the action line then E1's "Code:" line, so
  // `checkPlainMessage` can judge the whole text (G2, G14). "Other choices"
  // values are written without a leading "Or", which the label supplies.
  const rawOther = item.other_choices.trim().replace(/^or\s+/i, '');
  const other = rawOther ? rawOther[0].toUpperCase() + rawOther.slice(1) : rawOther;
  return [
    `What happened: ${item.what_happened}`,
    `Why it matters: ${item.why_it_matters}`,
    `Best next step: ${item.best_next_step}`,
    `Or: ${other}`,
    `Code: ${item.code}`,
  ].join('\n\n');
}

/** WS22-f: the one fixed step a client can act on when nothing else is safe to say. */
export const FANOUT_FIXED_STEP = 'Reply YES and the work picks up again.';

/**
 * WS22-f: a card title made safe for client text — links, paths, machine tokens
 * and markdown punctuation removed, eight words at most. Same rule as
 * attention.ts's `plainTitle`; kept local because attention imports
 * owner-questions, which imports this file, and a shared import would cycle.
 */
export function clientTitle(raw: string): string {
  const cleaned = String(raw ?? '')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?:^|\s)~?\/[^\s]+|\b[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|py|sh|sql|db|ya?ml|env|log|pdf|png|jpe?g|csv)\b/gi, ' ')
    .replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, ' ')
    .replace(/[`$<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Eight words, not ten: the sentence `"<title>" is paused waiting on you.`
  // must stay at 15 words or fewer for the checker (E1's own limit).
  const words = cleaned.split(' ').slice(0, 8).join(' ').replace(/[.\s]+$/, '');
  return words || 'One of your cards';
}

/**
 * WS22-f: the one fixed message a fan-out falls back to when the composed text
 * fails E1's checker (G2, G14: the live notice shipped machine text 7 ways).
 * Built through E1's own builder in E1's own order, so it cannot regress.
 */
export function fixedPlainFanoutMessage(code: string, planLines: string[] = []): string {
  return buildPlainMessage({
    happened: ['This work is paused and needs your answer.', ...planLines].join('\n'),
    why: 'Nothing is lost. It waits for you.',
    best: { text: 'Go ahead', reply: 'YES' },
    others: [{ text: 'Say what you want instead' }],
    code,
  });
}

/** WS22-f: log one replaced message so the miss is visible on the box's record. */
function logPlainFanoutFailure(taskId: string | null, code: string, problems: string[], itemId: string): void {
  console.warn('[trust-engine] fan-out message failed the plain check; fixed sentence sent:', code, problems.join('; '));
  try {
    run(
      `INSERT INTO events (id, type, task_id, message, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidv4(), 'fanout_plain_failed', taskId, `${code}: ${problems.join('; ').slice(0, 400)}`,
        JSON.stringify({ item_id: itemId, code, problems }), new Date().toISOString()],
    );
  } catch { /* events table absent on an old box: the console line still records it */ }
}

/**
 * WS22-f: the check every fan-out send goes through. A message that passes is
 * returned unchanged; one that fails is replaced by the fixed message and the
 * failure is logged. Never throws.
 */
export function guardedFanoutMessage(item: FanoutItem, composed: string): string {
  const checked = checkPlainMessage(composed);
  if (checked.ok) return composed;
  logPlainFanoutFailure(item.task_id, item.code, checked.problems, item.item_id);
  return fixedPlainFanoutMessage(item.code, item.plan_lines);
}

/** The addresses one task's client actually has. Never invents one. */
export function resolveFanoutChannels(task: {
  requester_chat_id: string | null;
  requester_session_key: string | null;
}): FanoutChannel[] {
  const out: FanoutChannel[] = [];
  const seen = new Set<string>();
  const push = (channel: FanoutChannel['channel'], raw: string | null | undefined) => {
    const address = (raw ?? '').trim();
    if (!address) return;
    // Dedup on the ADDRESS, not the label: a box whose task chat IS the owner
    // chat has one address, and messaging it twice is the defect this prevents.
    if (seen.has(address)) return;
    seen.add(address);
    out.push({ channel, address });
  };
  push('task_chat', task.requester_chat_id);
  let owner: string | null = null;
  try { owner = resolveOwnerChatId(); } catch { owner = null; }
  // The owner chat is a SEPARATE address from the task chat only when they differ.
  push('owner_chat', owner);
  push('task_session', task.requester_session_key);
  return out;
}

/** True when this item has already been sent to this address (the insert won). */
function claimFanoutSend(item: FanoutItem, target: FanoutChannel, nowIso: string): boolean {
  const addressHash = createHash('sha256').update(target.address).digest('hex').slice(0, 16);
  try {
    const res = run(
      `INSERT INTO events (id, type, agent_id, task_id, message, metadata, created_at)
       SELECT ?, ?, NULL, ?, ?, ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM events
           WHERE type = ? AND json_extract(metadata, '$.item_id') = ?
             AND json_extract(metadata, '$.channel') = ? AND json_extract(metadata, '$.address_hash') = ?)`,
      [uuidv4(), FANOUT_SENT_EVENT_TYPE, item.task_id, `${item.code} → ${target.channel}`,
        JSON.stringify({ item_id: item.item_id, code: item.code, kind: item.kind, channel: target.channel, address_hash: addressHash }),
        nowIso, FANOUT_SENT_EVENT_TYPE, item.item_id, target.channel, addressHash],
    );
    return (res.changes ?? 0) > 0;
  } catch {
    return false; // no claim: never send unkeyed
  }
}

/** Release a claim whose transport refused, so the next sweep retries it. */
function releaseFanoutClaim(item: FanoutItem, target: FanoutChannel): void {
  const addressHash = createHash('sha256').update(target.address).digest('hex').slice(0, 16);
  try {
    run(
      `DELETE FROM events WHERE type = ? AND json_extract(metadata, '$.item_id') = ?
        AND json_extract(metadata, '$.channel') = ? AND json_extract(metadata, '$.address_hash') = ?`,
      [FANOUT_SENT_EVENT_TYPE, item.item_id, target.channel, addressHash],
    );
  } catch { /* best-effort: the next sweep re-tries anyway */ }
}

function sendFanout(target: FanoutChannel, message: string): boolean {
  // G25: a fan-out line is a NOTICE about a board item, not something the owner
  // typed. It rides the notice lane so the OpenClaw app renders it as a notice
  // (internal_system provenance) instead of as a user bubble the agent answers.
  // Dispatch-only, exactly like the Telegram lane: `true` means attempted; the
  // receipt (delivered / refused) is written durably by notifySessionNotice.
  if (target.channel === 'task_session') {
    void notifySessionNotice({ sessionKey: target.address, message });
    return true;
  }
  return notifyTelegram({ chatId: target.address, message });
}

/**
 * The owner chat and the session key are per box, not per tenant: approval
 * items carry no task, so their fan-out addresses are the owner chat (and the
 * session the owner talks through) alone. Declared here so a later multi-tenant
 * board has one seam to widen.
 */
function tenantFanoutTargets(): FanoutChannel[] {
  const out: FanoutChannel[] = [];
  const seen = new Set<string>();
  const push = (channel: FanoutChannel['channel'], raw: string | null | undefined) => {
    const address = (raw ?? '').trim();
    if (!address || seen.has(address)) return;   // one message per ADDRESS, never twice
    seen.add(address);
    out.push({ channel, address });
  };
  // WS15 item 4: an approval carries no task, but the client still has every
  // address their cards use. The most recent card's task chat and app session
  // are that client's own addresses (same box, same client); the owner chat is
  // the third. This board is single-client per tenant today -- the same seam
  // note above -- so the newest task with a requester is the right source.
  let owner: string | null = null;
  try { owner = resolveOwnerChatId(); } catch { owner = null; }
  let recent: { requester_chat_id: string | null; requester_session_key: string | null } | null = null;
  try {
    recent = queryOne<{ requester_chat_id: string | null; requester_session_key: string | null }>(
      `SELECT requester_chat_id, requester_session_key FROM tasks
        WHERE (requester_chat_id IS NOT NULL AND TRIM(requester_chat_id) <> '')
           OR (requester_session_key IS NOT NULL AND TRIM(requester_session_key) <> '')
        ORDER BY updated_at DESC LIMIT 1`,
    ) ?? null;
  } catch { recent = null; }
  push('task_chat', recent?.requester_chat_id);
  push('owner_chat', owner);
  push('task_session', recent?.requester_session_key);
  return out;
}

export interface FanoutResult { items: number; sent: number; duplicate: number; failed: number }

/**
 * WS15 item 4 (one record, cleared everywhere): an item answered in ONE address
 * clears the shared record and sends ONE short "handled" line to every OTHER
 * address that had it -- never back to the address that answered. The line is
 * plain, says nothing is needed, and carries the item's code.
 *
 * The other addresses are re-derived from the same resolvers the fan-out used
 * (never guessed, never a stored hash). Returns how many lines went out.
 * Never throws.
 */
export function announceHandledElsewhere(
  itemId: string,
  code: string,
  taskId: string | null,
  answeredAddress: string | null,
  opts: { send?: (target: FanoutChannel, message: string) => boolean } = {},
): number {
  const dispatch = opts.send ?? sendFanout;
  // The shared record clears first: the item is gone from every list at once.
  try {
    run(`DELETE FROM events WHERE type = ? AND json_extract(metadata, '$.item_id') = ?`,
      [FANOUT_SENT_EVENT_TYPE, itemId]);
  } catch { /* best-effort: the stores decide liveness on the next read */ }
  let targets: FanoutChannel[] = [];
  if (!taskId) {
    targets = tenantFanoutTargets();   // the client's other addresses, re-derived
  } else {
    try {
      const task = queryOne<{ requester_chat_id: string | null; requester_session_key: string | null }>(
        `SELECT requester_chat_id, requester_session_key FROM tasks
          WHERE id = ? AND COALESCE(source, '') <> '${AD_TO_TEXT_BOARD_SOURCE}'`, [taskId],
      );
      if (task) targets = resolveFanoutChannels(task);
    } catch { targets = []; }
  }
  // Two lines so the LAST one is the plain "nothing needed" line the checker wants.
  const line = `This one is handled: ${code}.\nNothing for you to do.`;
  let sent = 0;
  for (const t of targets) {
    if (answeredAddress && t.address === answeredAddress) continue;
    try { if (dispatch(t, line)) sent++; } catch { /* best-effort */ }
  }
  return sent;
}

/**
 * Send every open item's four-part message once to every channel its client has.
 * Never throws; a channel whose send is refused keeps its claim released so the
 * next run retries. Returns counts only.
 */
export function fanOutOpenItems(
  items: FanoutItem[],
  opts: { now?: Date; send?: (target: FanoutChannel, message: string) => boolean } = {},
): FanoutResult {
  const out: FanoutResult = { items: items.length, sent: 0, duplicate: 0, failed: 0 };
  const nowIso = (opts.now ?? new Date()).toISOString();
  const dispatch = opts.send ?? sendFanout;
  for (const item of items) {
    let channels: FanoutChannel[] = [];
    if (!item.task_id) {
      channels = tenantFanoutTargets();
    } else {
      try {
        const task = queryOne<{ requester_chat_id: string | null; requester_session_key: string | null }>(
          `SELECT requester_chat_id, requester_session_key FROM tasks
            WHERE id = ? AND COALESCE(source, '') <> '${AD_TO_TEXT_BOARD_SOURCE}'`, [item.task_id],
        );
        if (task) channels = resolveFanoutChannels(task);
      } catch { channels = []; }
    }
    if (channels.length === 0) continue;
    // WS22-f: EVERY send passes E1's checker. A message that fails is replaced
    // by the fixed plain sentence and the failure is logged — never sent raw.
    const message = guardedFanoutMessage(item, composeFanoutMessage(item));
    for (const target of channels) {
      if (item.already_sent_address && target.address === item.already_sent_address) { out.duplicate++; continue; }
      if (!claimFanoutSend(item, target, nowIso)) { out.duplicate++; continue; }
      let delivered = false;
      try { delivered = dispatch(target, message); } catch { delivered = false; }
      if (delivered) out.sent++;
      else { out.failed++; releaseFanoutClaim(item, target); }
    }
  }
  return out;
}

/** The two existing stores, read as fan-out items. Only items still open. */
export function loadOpenFanoutItems(): FanoutItem[] {
  const items: FanoutItem[] = [];
  // 1) Command-Center-raised questions (owner_questions).
  try {
    const rows = queryAll<{
      id: string; task_id: string; kind: string; short_code: string; question: string;
      recommendation: string; title: string; pushed_at: string | null; push_delivery: string | null;
      requester_chat_id: string | null; requester_session_key: string | null;
    }>(
      `SELECT q.id, q.task_id, q.kind, q.short_code, q.question, q.recommendation, t.title,
              q.pushed_at, q.push_delivery, t.requester_chat_id, t.requester_session_key
         FROM owner_questions q JOIN tasks t ON t.id = q.task_id
        WHERE q.answered_at IS NULL AND t.archived_at IS NULL
          AND COALESCE(t.source, '') <> '${AD_TO_TEXT_BOARD_SOURCE}'
          AND COALESCE(t.blocked_on_human, '') != 'operator'
          AND COALESCE(t.block_audience, '') != 'SYSTEM'
        ORDER BY q.asked_at ASC LIMIT 50`,
    );
    for (const r of rows) {
      // The first-ask lane (pushOwnerQuestion) already used exactly ONE address
      // when it delivered: the requester chat, else the owner chat, else the
      // session. That address is never re-sent; the fan-out fills the rest.
      let already: string | null = null;
      if (r.pushed_at && r.push_delivery === 'telegram') {
        already = ((r.requester_chat_id ?? '').trim() || (resolveOwnerChatId() ?? '')) || null;
      } else if (r.pushed_at && r.push_delivery === 'session') {
        already = (r.requester_session_key ?? '').trim() || null;
      }
      items.push({
        item_id: r.id, code: r.short_code, kind: 'question', title: r.title, task_id: r.task_id,
        already_sent_address: already,
        what_happened: r.question.trim(),
        why_it_matters: r.kind === 'audience'
          ? 'The work waits until someone says who it is for.'
          : 'The work waits until you decide how to go on.',
        best_next_step: r.recommendation.trim().replace(/^i recommend:\s*/i, 'Reply YES to go with this: '),
        other_choices: 'Or reply in your own words with what you want instead.',
      });
    }
  } catch { /* table absent on an un-migrated box */ }
  // 2) Blocked cards that never raised a question of their own (block store).
  try {
    const rows = queryAll<{
      id: string; title: string; block_needs: string | null; block_reason: string | null;
    }>(
      `SELECT t.id, t.title, t.block_needs, t.block_reason
         FROM tasks t
        WHERE t.status = 'blocked' AND t.archived_at IS NULL
          AND COALESCE(t.source, '') <> '${AD_TO_TEXT_BOARD_SOURCE}'
          AND t.block_audience = 'OWNER'
          -- K01: funnel campaign cards have their own board writer and never message the owner from here.
          AND COALESCE(t.source, '') <> 'funnel-campaign'
          AND NOT EXISTS (SELECT 1 FROM owner_questions q WHERE q.task_id = t.id AND q.answered_at IS NULL)
        ORDER BY t.updated_at ASC LIMIT 50`,
    );
    for (const r of rows) {
      // WS22-f (G2, G14): `block_needs` is an operator instruction and must
      // never reach client text. The reason is translated through
      // block-explanations.ts when it is a known machine reason; when it is
      // already a plain sentence it is left out entirely, because it is the
      // card's own internal text, not the client's. The best next step is
      // always one plain sentence the client can act on.
      const explained = explainBlock(r.block_reason);
      items.push({
        item_id: `blocked:${r.id}`, code: `T-${r.id.slice(0, 6).toUpperCase()}`, kind: 'blocked_task', title: r.title, task_id: r.id,
        what_happened: explained
          ? explained.happened
          : `"${clientTitle(r.title)}" is paused waiting on you.`,
        why_it_matters: explained ? explained.why : 'The work stays paused until you answer.',
        best_next_step: explained?.best ?? FANOUT_FIXED_STEP,
        other_choices: explained?.others?.[0] ?? 'Say what you want instead, in your own words.',
      });
    }
  } catch { /* tasks absent */ }
  // 3) Agent-raised approval requests still pending (approval_requests).
  try {
    const rows = queryAll<{
      request_id: string; title: string; summary: string; status: string; expires_at: string; tenant_id: string;
      plan_answers: string | null; requested_by: string;
    }>(
      `SELECT request_id, title, summary, status, expires_at, tenant_id, plan_answers, requested_by
         FROM approval_requests WHERE status = 'pending' AND expires_at > ?
        ORDER BY created_at ASC LIMIT 50`,
      [new Date().toISOString()],
    );
    for (const r of rows) {
      const code = shortCodeOf(r.request_id);
      const planLines = planAnswersLines(parseStoredPlanAnswers(r.plan_answers));
      const mirrored = r.requested_by === MIRROR_REQUESTED_BY; // answered on the page, never by a chat reply
      items.push({
        item_id: r.request_id, code, kind: 'approval_request', title: r.title, task_id: null,
        plan_lines: planLines,
        what_happened: [mirrored ? 'A plan is waiting for your yes.' : r.summary.trim() || `An approval is waiting: ${r.title}.`, ...planLines].join('\n'),
        // WS22-f: eight words, so the labelled sentence stays inside E1's 15.
        why_it_matters: 'The agent waits for your yes.',
        best_next_step: mirrored ? 'Open Approvals and read it all.' : `Reply YES with code ${code} to approve.`,
        other_choices: mirrored ? 'Answer it in Funnel Studio.' : `Or reply with code ${code} and say what to change.`,
      });
    }
  } catch { /* table absent */ }
  return items;
}


/**
 * E11 — approvals get the same reminder and the same goodbye.
 *
 * A pending approval older than 24 hours is reminded once a day, three times at
 * most, through E3's fan-out transport (owner chat), built from the request's
 * own title, summary and code. On expiry the client is told ONCE in plain words;
 * the E7 list already drops it because `toRequest` reports a lapsed pending row
 * as `expired`, so nothing here writes E7's data.
 *
 * A question closed after its three reminders gets one goodbye, sent here (the
 * close itself lives in owner-questions.ts, which E11 may not touch). Dedup is
 * the event row itself — claim-then-send, the same outbox rule as every other
 * message in this engine, so a restart or a second sweep tick cannot repeat a
 * notice. Reading the list never counts as a reminder (CORE-18 note).
 */
export const APPROVAL_NOTICE_EVENT = 'approval_notice';
export const QUESTION_GOODBYE_EVENT = 'question_put_away';

export interface ApprovalNoticeResult { reminded: number; expired: number; goodbyes: number }

/** True when this exact notice has not been sent before (the insert won). */
function claimNotice(type: string, itemId: string, message: string, extra: Record<string, unknown>, nowIso: string): boolean {
  try {
    const res = run(
      `INSERT INTO events (id, type, agent_id, task_id, message, metadata, created_at)
       SELECT ?, ?, NULL, NULL, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM events WHERE type = ? AND json_extract(metadata, '$.item_id') = ?)`,
      [uuidv4(), type, message, JSON.stringify({ item_id: itemId, ...extra }), nowIso, type, itemId],
    );
    return (res.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

function releaseNotice(type: string, itemId: string): void {
  try {
    run(`DELETE FROM events WHERE type = ? AND json_extract(metadata, '$.item_id') = ?`, [type, itemId]);
  } catch { /* best-effort */ }
}

function sendToOwner(message: string, send?: (target: FanoutChannel, message: string) => boolean): boolean {
  const targets = tenantFanoutTargets();
  if (targets.length === 0) return false;
  const dispatch = send ?? sendFanout;
  let delivered = false;
  for (const target of targets) {
    try { if (dispatch(target, message)) delivered = true; } catch { /* keep trying the rest */ }
  }
  return delivered;
}

export function sweepApprovalNotices(opts: {
  now?: Date;
  send?: (target: FanoutChannel, message: string) => boolean;
} = {}): ApprovalNoticeResult {
  const out: ApprovalNoticeResult = { reminded: 0, expired: 0, goodbyes: 0 };
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();

  // 1) Pending approvals: daily reminder after the first 24 hours, three at most.
  try {
    const rows = queryAll<{
      request_id: string; title: string; summary: string; created_at: string; expires_at: string; status: string;
      plan_answers: string | null; requested_by: string;
    }>(
      `SELECT request_id, title, summary, created_at, expires_at, status, plan_answers, requested_by FROM approval_requests
        WHERE status = 'pending' ORDER BY created_at ASC LIMIT 100`,
    );
    for (const r of rows) {
      const shortCode = shortCodeOf(r.request_id);
      const expired = Date.parse(r.expires_at) <= now.getTime();
      if (expired) {
        const message = composeApprovalExpired({ title: r.title, short_code: shortCode });
        if (!claimNotice(APPROVAL_NOTICE_EVENT, `expired:${r.request_id}`, message, { kind: 'expired' }, nowIso)) continue;
        if (sendToOwner(message, opts.send)) out.expired++;
        else releaseNotice(APPROVAL_NOTICE_EVENT, `expired:${r.request_id}`);
        continue;
      }
      if (now.getTime() - Date.parse(r.created_at) < APPROVAL_REMINDER_AFTER_MS) continue;
      const sent = queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM events WHERE type = ? AND json_extract(metadata, '$.request_id') = ?
          AND json_extract(metadata, '$.kind') = 'reminder'`,
        [APPROVAL_NOTICE_EVENT, r.request_id],
      )?.n ?? 0;
      if (sent >= MAX_APPROVAL_REMINDERS) continue;
      const last = queryOne<{ at: string | null }>(
        `SELECT MAX(created_at) AS at FROM events WHERE type = ? AND json_extract(metadata, '$.request_id') = ?
          AND json_extract(metadata, '$.kind') = 'reminder'`,
        [APPROVAL_NOTICE_EVENT, r.request_id],
      )?.at ?? null;
      if (last && now.getTime() - Date.parse(last) < APPROVAL_REMINDER_AFTER_MS) continue;
      const message = composeApprovalReminder({
        title: r.title, summary: r.summary, short_code: shortCode, requested_by: r.requested_by,
        plan_answers: parseStoredPlanAnswers(r.plan_answers),
      });
      const key = `reminder:${r.request_id}:${sent + 1}`;
      if (!claimNotice(APPROVAL_NOTICE_EVENT, key, message, { request_id: r.request_id, kind: 'reminder', n: sent + 1 }, nowIso)) continue;
      if (sendToOwner(message, opts.send)) out.reminded++;
      else releaseNotice(APPROVAL_NOTICE_EVENT, key);
    }
  } catch { /* table absent on an un-migrated box */ }

  // 2) Questions closed after their three reminders get one goodbye.
  try {
    const rows = queryAll<{ id: string; title: string | null }>(
      `SELECT q.id, t.title FROM owner_questions q LEFT JOIN tasks t ON t.id = q.task_id
        WHERE q.answered_at IS NOT NULL AND q.answer LIKE '(expired%'
          AND COALESCE(t.source, '') <> '${AD_TO_TEXT_BOARD_SOURCE}'
        ORDER BY q.answered_at ASC LIMIT 100`,
    );
    for (const r of rows) {
      const title = (r.title ?? '').trim() || 'that question';
      const message = `I put this away. Say 'bring back ${title}' if you still want it.`;
      if (!claimNotice(QUESTION_GOODBYE_EVENT, r.id, message, {}, nowIso)) continue;
      if (sendToOwner(message, opts.send)) out.goodbyes++;
      else releaseNotice(QUESTION_GOODBYE_EVENT, r.id);
    }
  } catch { /* table absent */ }

  return out;
}

/**
 * The 2-minute sweep entry point (registered in scheduler.ts). Loads candidate
 * tasks, plans the due sends, and executes them CLAIM-then-dispatch. Optional
 * overrides exist purely for tests; production calls it with no arguments.
 */
export function runTrustEngineSweep(opts?: {
  taskId?: string;
  now?: Date;
  send?: (chatId: string, message: string) => boolean;
  escalate?: (message: string) => void;
}): SweepResult {
  if (process.env.DISABLE_TRUST_ENGINE === '1' || process.env.DISABLE_TRUST_ENGINE === 'true') {
    return { scanned: 0, sent: 0, claimed: 0, skipped: 0, released: 0, held: 0, skippedReason: 'DISABLE_TRUST_ENGINE set' };
  }
  const now = opts?.now ?? new Date();
  // Owner-question backstop: push anything still unpushed and send at most one
  // reminder per 24h. Skipped on the per-task trigger so a status change never
  // re-walks every open question.
  if (!opts?.taskId) {
    try { runOwnerQuestionBackstop({ now }); } catch { /* never block the report-back sweep */ }
    // E3 fan-out: every open block/question/approval goes to EVERY channel the
    // client has, once per item per channel. Never waits on the client opening
    // the board. Best-effort: a fan-out failure never blocks report-backs.
    try { fanOutOpenItems(loadOpenFanoutItems(), { now }); } catch { /* never block */ }
    // E11: approvals get the same reminder and the same goodbye. Reading E7's
    // list never counts; only these notices write the approval notice events.
    try { sweepApprovalNotices({ now }); } catch { /* never block */ }
  }
  const tasks = loadCandidateTasks(opts?.taskId);
  if (tasks.length === 0) {
    return { scanned: 0, sent: 0, claimed: 0, skipped: 0, released: 0, held: 0 };
  }
  const plans = planSends(tasks, {
    now,
    deliverableFor: loadDeliverable,
    blockedChatIds: internalChatIds(),
    storeIsAsking: storeAskingFor,
  });
  const result = executeSends(plans, { now, send: opts?.send, escalate: opts?.escalate });
  return { scanned: tasks.length, ...result };
}

/**
 * Best-effort per-task trigger for the status route to invoke on a transition,
 * so a report-back goes out IMMEDIATELY without waiting up to 2 minutes for the
 * sweep. Shares the exact same claim-then-send path, so it can never double-send
 * with the sweep. Never throws.
 */
export function runTrustEngineForTask(taskId: string): void {
  try {
    runTrustEngineSweep({ taskId });
  } catch (err) {
    console.warn('[trust-engine] per-task trigger failed (non-fatal):', (err as Error).message);
  }
}
