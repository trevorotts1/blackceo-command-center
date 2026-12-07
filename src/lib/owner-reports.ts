/**
 * owner-reports.ts — the OWNER NOTIFICATION funnel (spec §5, build-plan W5).
 *
 * ════════════════════════════════════════════════════════════════════════════
 * WHAT THIS IS
 * ────────────────────────────────────────────────────────────────────────────
 * ONE thin funnel for the owner messages the Zero-Human spec §5 requires, so
 * that no status-write code path can ship silent. CORE-17 (decision C6): a task
 * sends exactly TWO owner messages from start to finish, both plain:
 *
 *   1. notifyOwnerAssigned(taskId)  — "Got it. <Department> is on it."
 *   2. notifyOwnerStarted(taskId)   — NO send: the assignment line already
 *                                     says the work has begun (one line, not two)
 *   3. notifyOwnerDone(taskId)      — what was done and where, in plain words
 *                                     (no SOP, persona or role names)
 *
 * Both sends go through E1's plain-message builder and its checker. Nothing a
 * client reads here may carry a SOP name, a persona name, a role, a file path
 * or a web request (E1's hard limits).
 *
 * (Bonus, for the held-task edge case in W5: notifyOwnerHeld(taskId, reason) —
 * unchanged by CORE-17, as is notifyOwnerSchemaError.)
 *
 * Every helper SELF-RESOLVES all of its fields from the live DB given only a
 * taskId, joining tasks → agents → sops and reading the latest deliverable. The
 * caller may pass already-resolved values (most are in scope at dispatch time)
 * via the optional `overrides` arg to skip the redundant reads — but the helper
 * never *requires* them, so a raw `UPDATE status` path can funnel through here
 * with nothing but the task id.
 *
 * DESIGN CONTRACT (mirrors notify.ts, do not break):
 *   - BEST-EFFORT: a failed resolve or send NEVER throws. Returns boolean.
 *     Callers wrap in try/catch anyway (matching the existing DONE blocks) but
 *     this module guarantees it on its own.
 *   - NEVER blocks/rolls back DB state. Notification is downstream of the write.
 *   - Gateway-routed only: delegates to notify.ts notifyOwner() →
 *     `openclaw message send` (spec §8 / MEMORY: never a direct Bot API call).
 *   - D14 (requester-origin routing): each report FIRST resolves the task's
 *     canonical origin record and delivers to that recorded conversation
 *     (notifyOrigin: Telegram chat/thread, or the OpenClaw-app gateway
 *     session). The global owner destination is only the fallback for a task
 *     with no origin record — see deliverTaskReport below.
 *   - Test/CI gate: OWNER_NOTIFY_TELEGRAM_DISABLED=1 suppresses sends (honored
 *     inside notify.ts). Must NOT be inherited by a live box (W5 edge case).
 *
 * ════════════════════════════════════════════════════════════════════════════
 * INTEGRATION POINTS — where each export gets wired in (build-plan §6 item 4/5,
 * W5.1–W5.4). This file is PURE NET-NEW; the call sites below are edited at
 * integration time, NOT by this file.
 * ────────────────────────────────────────────────────────────────────────────
 *   notifyOwnerAssigned():
 *     • src/app/api/webhooks/auto-route/route.ts:89
 *         (after the `assigned_agent_id` UPDATE — the auto-route assignment)
 *     • src/app/api/tasks/ingest/route.ts:~330
 *         (symmetric call in the ingest assignment path)
 *
 *   notifyOwnerStarted():
 *     • src/app/api/tasks/[id]/dispatch/route.ts:436
 *         (after the `status='in_progress'` UPDATE — kept as a call site, but
 *          CORE-17 makes it a NO-OP: the assignment line already says the work
 *          has begun, so a second "started" message would be message three of
 *          the two a task is allowed to send)
 *     • src/lib/task-dispatcher.ts  (autoDispatchTask, after its in_progress flip)
 *
 *   notifyOwnerDone():  [single funnel for ALL ~20+ raw done paths]
 *     • src/lib/task-lifecycle.ts:250-253
 *         (the transition() 'done' case — THE central funnel point)
 *     • src/app/api/tasks/[id]/route.ts:434-436
 *         (manual / QC-agent approval PATCH — replaces the bare 2-field string)
 *     • src/lib/qc-scorer.ts:3484-3486
 *         (QC auto-approve — replaces the bare 2-field string)
 *
 *   notifyOwnerHeld():  (optional, W5 held-task edge case)
 *     • any path that sets `routed_but_not_dispatched` / holds a task so the
 *       owner isn't left with an assignment and no follow-up.
 * ════════════════════════════════════════════════════════════════════════════
 */

import path from 'path';
import { createHash } from 'crypto';
import { queryOne } from '@/lib/db';
import { notifyOwner, notifyOrigin, type DeliveryTarget } from '@/lib/notify';
import { resolveRequesterRoute, type RequesterRoute } from '@/lib/jobs/trust-engine';
import { getMissionControlUrl } from '@/lib/config';
import { buildPlainMessage, checkPlainMessage, type PlainMessageParts } from '@/lib/plain-message';
import { DEPARTMENTS, screenDepartmentOf } from '@/lib/routing/department-groups';
import type { Task, Agent } from '@/lib/types';
import type { SOP } from '@/lib/sops';

// ---------------------------------------------------------------------------
// D14 — requester-origin routing (status/report-back)
// ---------------------------------------------------------------------------
//
// These reports used to ALWAYS go to the global owner Telegram destination.
// For a task that came from a real requester conversation that is the wrong
// audience: "Global-owner Telegram text is not proof of media delivery to the
// requesting conversation." Each report now resolves the task's CANONICAL
// ORIGIN RECORD (tasks.requester_channel / requester_chat_id /
// requester_session_key — the same record the trust engine's report-back loop
// reads) and delivers THERE: the requester's Telegram chat/thread, or their
// OpenClaw-app gateway session. The owner destination remains the fallback for
// a task with NO origin record (operator-created work), byte-for-byte the
// pre-D14 behavior.
//
// TENANT/ACCOUNT BOUNDARY: the destination is resolved ONLY from the task's
// own row — never a global target, never another task's conversation, never a
// guessed chat id (same precedence rule as trust-engine.resolveRequesterRoute,
// reused so the two lanes can never disagree). A route that exists but names no
// addressable destination REFUSES rather than downgrading to the owner.

export interface ReportDestination {
  lane: 'chat' | 'session' | 'hq-chat' | 'owner';
  address: string | null;
  channel: string;
}

export function resolveReportDestination(task: {
  requester_channel: string | null;
  requester_chat_id: string | null;
  requester_session_key?: string | null;
}): ReportDestination {
  const route: RequesterRoute | null = resolveRequesterRoute({
    requester_channel: task.requester_channel ?? null,
    requester_chat_id: task.requester_chat_id ?? null,
    requester_session_key: task.requester_session_key ?? null,
  });
  if (!route) return { lane: 'owner', address: null, channel: 'owner' };
  return { lane: route.route, address: route.address, channel: route.channel };
}

export interface ReportDelivery {
  delivered: boolean;
  destination: ReportDestination;
  /** Set when the send was deliberately skipped (never a lost report). */
  skipped?: string;
}

/**
 * Deliver one report for a task to its recorded requester origin, falling back
 * to the owner destination ONLY when the task has no origin record at all.
 *
 * `kind: 'done'` additionally honors the trust engine's completion stamp
 * read-only: when `completion_sent_at` is already stamped the requester has
 * already received the canonical done report, so this funnel must not double
 * send into the same conversation. It never writes the stamp — the trust
 * engine remains the single writer of its own claim columns.
 */
export function deliverTaskReport(
  taskId: string,
  message: string,
  opts: { kind?: 'assigned' | 'started' | 'done' | 'held' } = {},
): ReportDelivery {
  let row: {
    requester_channel: string | null;
    requester_chat_id: string | null;
    requester_session_key?: string | null;
    completion_sent_at?: string | null;
  } | undefined;
  try {
    row = queryOne(
      `SELECT requester_channel, requester_chat_id, requester_session_key, completion_sent_at
         FROM tasks WHERE id = ?`,
      [taskId],
    );
  } catch {
    // Pre-migration DB without requester_session_key (column added by migration
    // 127) — degrade to the columns that exist, never to a guessed destination.
    try {
      row = queryOne(
        `SELECT requester_channel, requester_chat_id, NULL AS requester_session_key, completion_sent_at
           FROM tasks WHERE id = ?`,
        [taskId],
      );
    } catch {
      row = undefined;
    }
  }

  const destination = resolveReportDestination({
    requester_channel: row?.requester_channel ?? null,
    requester_chat_id: row?.requester_chat_id ?? null,
    requester_session_key: row?.requester_session_key ?? null,
  });

  if (destination.lane === 'owner') {
    // No origin record: the pre-D14 owner-funnel behavior, preserved exactly
    // (including notifyOwner's MSG-07 undeliverable escalation).
    return { delivered: notifyOwner(message), destination };
  }

  // Single sender (CC-050). For a task that has a requester address, the trust
  // engine (src/lib/jobs/trust-engine.ts) sends the acknowledgement, the
  // "in progress" message and the "done" message, each guarded by a stamp. This
  // funnel was sending the same reports a second time. It stands down for those
  // three kinds unless the trust engine is switched off on this box.
  const trustEngineOff =
    process.env.DISABLE_TRUST_ENGINE === '1' || process.env.DISABLE_TRUST_ENGINE === 'true';
  if (!trustEngineOff && (opts.kind === 'assigned' || opts.kind === 'started' || opts.kind === 'done')) {
    return {
      delivered: false,
      destination,
      skipped: 'the trust engine is the single sender of this report to the requester',
    };
  }

  if (opts.kind === 'done' && row?.completion_sent_at) {
    return {
      delivered: false,
      destination,
      skipped:
        'requester already received the completion report (completion_sent_at stamped) — no duplicate send',
    };
  }

  const target: DeliveryTarget = {
    address: destination.address ?? '',
    channel: destination.channel,
    route: destination.lane,
  };
  return { delivered: notifyOrigin(target, message), destination };
}

// ---------------------------------------------------------------------------
// Field resolution
// ---------------------------------------------------------------------------

/**
 * The five spec-§5 fields, plus the deliverable location for DONE. Every value
 * is optional/nullable so a partially-provisioned task still produces a report
 * with sensible fallbacks rather than throwing.
 */
export interface OwnerReportFields {
  /** task.title */
  title: string;
  /** task.department (canonical slug or label) */
  department: string | null;
  /** active persona guiding the work — task.persona_name */
  persona: string | null;
  /** the AI specialist handling it — assigned agent name */
  specialist: string | null;
  /** the specialist's role — assigned agent role */
  role: string | null;
  /** the SOP driving the work — sops.name resolved via task.sop_id */
  sop: string | null;
  /**
   * CLIENT-SAFE "where to find it" (MSG-02): the board URL, optionally with a
   * deliverable's BASENAME as a hint. NEVER a raw operator filesystem path.
   */
  location: string | null;
}

/** Caller-supplied overrides; any field omitted is resolved from the DB. */
export type OwnerReportOverrides = Partial<OwnerReportFields>;

/**
 * Resolve the report fields for a task. Single set of joins; best-effort.
 * Returns null ONLY if the task row itself cannot be found (nothing to report).
 */
export function resolveReportFields(
  taskId: string,
  overrides: OwnerReportOverrides = {},
): OwnerReportFields | null {
  let task: Task | undefined;
  try {
    task = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
  } catch (err) {
    console.error(
      '[owner-reports] resolveReportFields: task lookup failed (%s): %s',
      taskId,
      (err as Error).message,
    );
    return null;
  }
  if (!task) {
    console.warn('[owner-reports] resolveReportFields: no task row for %s', taskId);
    return null;
  }

  // Assigned agent → specialist name + role.
  let agent: Agent | undefined;
  if (
    (overrides.specialist === undefined || overrides.role === undefined) &&
    task.assigned_agent_id
  ) {
    try {
      agent = queryOne<Agent>(
        'SELECT id, name, role FROM agents WHERE id = ?',
        [task.assigned_agent_id],
      );
    } catch {
      /* best-effort: leave undefined */
    }
  }

  // SOP name via task.sop_id (only if not overridden).
  let sop: SOP | undefined;
  if (overrides.sop === undefined && task.sop_id) {
    try {
      sop = queryOne<SOP>(
        'SELECT id, name FROM sops WHERE id = ? AND deleted_at IS NULL',
        [task.sop_id],
      );
    } catch {
      /* best-effort */
    }
  }

  return {
    title: overrides.title ?? task.title,
    department: overrides.department ?? task.department ?? null,
    persona: overrides.persona ?? task.persona_name ?? null,
    specialist: overrides.specialist ?? agent?.name ?? null,
    role: overrides.role ?? agent?.role ?? null,
    sop: overrides.sop ?? sop?.name ?? null,
    location: clientSafeLocation(taskId, overrides.location),
  };
}

/**
 * MSG-02 — the client-safe "where to find it" value.
 *
 * NEVER surface a raw absolute operator filesystem path to the client
 * (MOVE-IN-SILENCE). The Command Center board URL is the canonical,
 * client-safe location. Resolution:
 *   • A caller override or deliverable value that is ALREADY a public URL
 *     (http/https) is safe → pass it through.
 *   • Anything else is treated as a filesystem path: strip to its BASENAME
 *     (the filename only — never the operator's directory tree) and anchor the
 *     owner at the board URL where they can actually retrieve it.
 *   • No deliverable at all → the board URL alone.
 */
function clientSafeLocation(taskId: string, override?: string | null): string {
  const board = boardUrl(taskId);
  const raw = (override ?? resolveLocation(taskId) ?? '').trim();
  if (!raw) return board;
  if (/^https?:\/\//i.test(raw)) return raw;
  const name = path.basename(raw);
  return name ? `${name} — ${board}` : board;
}

/**
 * Where-to-find-it: the latest registered deliverable path for the task.
 * Returns null when there is no deliverable yet (caller falls back to the board).
 */
function resolveLocation(taskId: string): string | null {
  try {
    const row = queryOne<{ path: string | null }>(
      `SELECT path FROM task_deliverables
       WHERE task_id = ? AND path IS NOT NULL AND path <> ''
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
      [taskId],
    );
    return row?.path ?? null;
  } catch {
    return null;
  }
}

/** The Command Center board link for a task — the universal fallback location. */
function boardUrl(taskId: string): string {
  try {
    return `${getMissionControlUrl()}/tasks/${taskId}`;
  } catch {
    return `/tasks/${taskId}`;
  }
}

/**
 * E1's builder ends every message with a "Code: <code>" line the reply is
 * matched on. The code is derived from the task id so it is stable across
 * processes and restarts (a random one per send would never match a reply).
 */
function taskCode(taskId: string): string {
  return `T-${createHash('sha1').update(taskId).digest('hex').slice(0, 6).toUpperCase()}`;
}

/**
 * Human-readable department label with a safe fallback.
 *
 * CORE-17: the owner line must read "Marketing & Growth", never the raw slug
 * the router stores (`marketing`, `dept-marketing`). One resolver, the same
 * one the board uses, so the two can never disagree.
 */
function deptLabel(department: string | null): string {
  const raw = (department ?? '').trim();
  if (!raw) return 'your team';
  const byLabel = DEPARTMENTS.find((d) => d.label.toLowerCase() === raw.toLowerCase());
  if (byLabel) return byLabel.label;
  const byId = DEPARTMENTS.find((d) => d.id === screenDepartmentOf(raw));
  return byId ? byId.label : raw;
}

/**
 * Keep the title inside one short plain sentence: E1's checker fails any
 * sentence over 15 words, and a card title is owner-written free text.
 * `ponytail:` first six words with an ellipsis; widen only if owners complain.
 */
function plainTitle(title: string): string {
  const words = (title ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'Your task';
  const short = words.slice(0, 6).join(' ');
  return words.length > 6 ? `${short}…` : short;
}

/**
 * CORE-17 / decision C6 — the SOURCE OF TRUTH for "exactly one assigned line".
 *
 * The two notices below used to repeat the start of the work in a second
 * message, so a single task sent THREE owner messages (assigned, started,
 * done). The card requires exactly two, so START now sends nothing and this
 * line carries the whole promise: the work was received AND is under way.
 *
 * Same destination rule (D14) and same best-effort contract as every other
 * report in this file.
 */
function sendPlainOwnerMessage(
  taskId: string,
  parts: PlainMessageParts,
  kind: 'assigned' | 'started' | 'done' | 'held',
): boolean {
  const message = buildPlainMessage(parts);
  return deliverTaskReport(taskId, message, { kind }).delivered;
}

// ---------------------------------------------------------------------------
// The three (+1) owner notifications
// ---------------------------------------------------------------------------

/**
 * ASSIGNMENT + START (CORE-17 / C6): ONE plain line for the pair.
 *
 * "Got it. <Department> is on it." — the work was received AND is being worked
 * on, said once. Fire after the `assigned_agent_id` UPDATE. Resolves the
 * department from the task unless provided.
 *
 * E1's checker is the hard limit on what a client reads; if a client-created
 * department name or a card title carries a word it refuses, the same line is
 * rebuilt with the generic wording rather than shipping a failing message.
 *
 * @returns true if a send was attempted+dispatched, false otherwise.
 */
export function notifyOwnerAssigned(
  taskId: string,
  overrides: OwnerReportOverrides = {},
): boolean {
  try {
    const f = resolveReportFields(taskId, overrides);
    if (!f) return false;
    const code = taskCode(taskId);
    const dept = deptLabel(f.department);
    const parts: PlainMessageParts = {
      happened: `Got it. ${dept} is on it.`,
      why: 'Your work is saved. We will tell you when it is done.',
      code,
      nothingNeeded: true,
    };
    // D14: to the recorded requester origin (owner fallback only when the task
    // carries no origin record).
    if (checkPlainMessage(buildPlainMessage(parts)).ok) {
      return sendPlainOwnerMessage(taskId, parts, 'assigned');
    }
    return sendPlainOwnerMessage(
      taskId,
      { ...parts, happened: 'Got it. Your team is on it.' },
      'assigned',
    );
  } catch (err) {
    console.error(
      '[owner-reports] notifyOwnerAssigned error (non-fatal): %s',
      (err as Error).message,
    );
    return false;
  }
}

/**
 * START (CORE-17 / C6): deliberately sends NOTHING.
 *
 * The assignment line above already tells the owner the work is under way, so
 * a second "your task has started" message would be the third message of the
 * two a task is allowed to send from start to finish. The call sites stay (the
 * surface is unchanged); the send is gone.
 *
 * @returns false — nothing was sent.
 */
export function notifyOwnerStarted(
  _taskId: string,
  _overrides: OwnerReportOverrides = {},
): boolean {
  return false;
}

/**
 * DONE (spec §5, CORE-17 / C6): what was done and where, in plain words.
 *
 * "\\"<title>\\" is done." + where to see it, then "Nothing for you to do."
 * No SOP, persona or role name ever reaches the owner (C6), and no file path or
 * web request (E1's hard limits) — "on your board under Done" IS the location.
 * This is the SINGLE funnel the ~20+ raw done paths route through (via
 * task-lifecycle.transition()'s done case), so a new status-write path cannot
 * ship a silent or bare-2-field done.
 *
 * @returns true if a send was attempted+dispatched, false otherwise.
 */
export function notifyOwnerDone(
  taskId: string,
  overrides: OwnerReportOverrides = {},
): boolean {
  try {
    const f = resolveReportFields(taskId, overrides);
    if (!f) return false;
    const code = taskCode(taskId);
    const parts: PlainMessageParts = {
      happened: `"${plainTitle(f.title)}" is done.`,
      why: 'You can see it on your board under Done.',
      code,
      nothingNeeded: true,
    };
    // D14: the completion report goes to the recorded requester conversation
    // (Telegram chat/thread or OpenClaw-app session) — the global owner
    // Telegram destination is NOT proof of media delivery to the requester.
    // Owner fallback only when the task carries no origin record at all.
    if (checkPlainMessage(buildPlainMessage(parts)).ok) {
      return sendPlainOwnerMessage(taskId, parts, 'done');
    }
    return sendPlainOwnerMessage(
      taskId,
      { ...parts, happened: 'Your task is done.' },
      'done',
    );
  } catch (err) {
    console.error(
      '[owner-reports] notifyOwnerDone error (non-fatal): %s',
      (err as Error).message,
    );
    return false;
  }
}

/**
 * SCHEMA-ERROR NOTICE (A17, moved to E5's lane): an ingest write failed because
 * this box's schema is behind. The owner is told in plain words that nothing on
 * their side is lost and what to do next — never the raw error, a command, a
 * file path or a migration instruction. The machine detail is logged here for
 * diagnosis and is deliberately absent from the message.
 *
 * Same gateway-routed, fail-soft contract as notifyOwnerAssigned — never throws
 * into the request path.
 *
 * @returns true if a Telegram send was attempted+succeeded, false otherwise.
 */
export function notifyOwnerSchemaError(detail: string): boolean {
  try {
    console.warn('[owner-reports] ingest schema error (operator detail): %s', detail);
    const msg = buildPlainMessage({
      happened: 'Your request could not be saved. The fault is on our side.',
      why: 'Nothing is lost from your side. Our system here needs a small fix.',
      best: { text: 'Send the same request again in a few minutes' },
      others: [{ text: 'Ask support to fix it for you', button: 'Tell support' }],
      code: 'B-SAVE',
    });
    return notifyOwner(msg);
  } catch (err) {
    console.error(
      '[owner-reports] notifyOwnerSchemaError error (non-fatal): %s',
      (err as Error).message,
    );
    return false;
  }
}

/**
 * HELD (W5 edge case): when a routed task is held (e.g. `routed_but_not_dispatched`)
 * and START will NOT fire, tell the owner so they aren't left with an assignment
 * and no follow-up. Optional; not one of the three required §5 messages.
 *
 * @returns true if a Telegram send was attempted+succeeded, false otherwise.
 */
export function notifyOwnerHeld(
  taskId: string,
  reason?: string,
  overrides: OwnerReportOverrides = {},
): boolean {
  try {
    const f = resolveReportFields(taskId, overrides);
    if (!f) return false;
    const lines = [
      `⏸️ *Your task is queued and waiting.*`,
      ``,
      `*Task:* ${f.title}`,
      `*Department:* ${deptLabel(f.department)}`,
      reason ? `*Why:* ${reason}` : null,
      `I'll report again as soon as it starts.`,
    ].filter((l): l is string => l !== null);
    // D14: to the recorded requester origin (owner fallback only when the task
    // carries no origin record).
    return deliverTaskReport(taskId, lines.join('\n'), { kind: 'held' }).delivered;
  } catch (err) {
    console.error(
      '[owner-reports] notifyOwnerHeld error (non-fatal): %s',
      (err as Error).message,
    );
    return false;
  }
}
