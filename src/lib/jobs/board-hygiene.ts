/**
 * Board Hygiene Job (P1-06 — "nothing stuck on the board").
 *
 * Codifies the lane SLAs the spec names so tasks never rot silently in
 * Blocked, Review/QC, Done, or a stale Backlog/Inbox column:
 *
 *   1. blocked > 48h with block_audience='OWNER' → re-ping the requester,
 *      max once/48h.
 *   2. blocked > 7d (any audience) → escalate to the operator lane via
 *      notifySystem() with the block reason. A blocked task with a human
 *      dependency is NEVER auto-archived, at any age — rule 2 only ever
 *      notifies + logs; the archive paths (rules 4/5) query `status = 'done'`
 *      and `status IN ('backlog','inbox')` respectively, which structurally
 *      excludes 'blocked' from ever being archived by this job.
 *   3. review with no qc_review event in 24h → force one judge scoring
 *      attempt (runQCOnReview). If the judge is unprovisioned (heuristic
 *      fallback, reason 'no-key'), surface `qc_starved` to the operator lane
 *      — visible, not silent (P1-05).
 *   4. done > 30d → auto-archive (soft — archived_at stamp; NEVER DELETE).
 *   5. stale backlog/inbox > 21d with no activity → message the requester
 *      "still want this?"; no reply in 7d → archive with an
 *      `auto_archived_stale` event. Tasks WITHOUT a requester id → operator
 *      digest instead (batched into ONE message per run, never a per-task
 *      drip — MOVE-IN-SILENCE / 2.5 batching doctrine).
 *   6. (skill6-v2 U33 / C-02) backlog card with an incomplete Triad
 *      (checkTriad, src/lib/sops.ts:432 — missing description / SOP /
 *      persona) sitting untouched > 48h → ONE operator-lane alert naming the
 *      missing field(s) in the SAME vocabulary the card pill uses
 *      (board-labels.ts). Closes the day-0→day-21 dead zone BEFORE rule 5's
 *      21-day stale nudge above ever fires — a Triad-incomplete card
 *      currently has no escalation between creation and day 21. Anchored on
 *      `created_at` (day 0), not `last_progress_at`/`updated_at`, since an
 *      ungroomed card that has never been touched has no progress timestamp
 *      to anchor on.
 *
 * ── TRUST-ENGINE INTEGRATION SEAM (P1-04) ───────────────────────────────────
 * The spec's part (c).1 says the owner-facing re-ping and the stale-backlog
 * "still want this?" nudge go out "via the trust engine (P1-04 message
 * path)". P1-04 (the report-back engine: `requester_chat_id` on tasks, a
 * dedicated `trust-engine.ts` sender) had not yet merged into this repo at
 * the time this job was built (repos are merged serially — Section 2.6). Per
 * the 2.5 "decide autonomously" protocol this job makes the following call,
 * recorded here rather than left unbuilt:
 *
 *   DECISION: use the existing `notify.ts` owner/system channels (the only
 *   REAL delivery mechanism this repo has today) as the concrete
 *   implementation, isolated behind the single `sendOwnerMessage()` helper
 *   below (used by both rule 1's re-ping and rule 5's nudge). When P1-04
 *   merges and adds a per-task `requester_chat_id` + a dedicated trust-engine
 *   sender, swap that one function's body to call it — no other change in
 *   this file is required. This ships REAL client-facing delivery now instead
 *   of a stub that only writes an activity-feed row (the class of
 *   half-finished feature 2.8 exists to stop), while keeping the swap-in
 *   point single and obvious.
 *
 * All state (last-reping time, last-escalation time, nudge time) is tracked
 * via the `events` table — no new columns, no new migration — so this job
 * merges cleanly regardless of migration-numbering races with parallel units.
 *
 * Runs hourly (scheduler-registered — see scheduler.ts). Disable entirely
 * with DISABLE_BOARD_HYGIENE=1. Each of the five sub-checks can also be
 * disabled independently for staged rollout / debugging.
 *
 * ── U101: PER-DEPARTMENT SLA OVERRIDES ──────────────────────────────────────
 * Every threshold below is a GLOBAL default, tunable via env var. `config/
 * board-slas.json` (src/lib/board-slas.ts) additionally lets the operator
 * TIGHTEN or LOOSEN any of these on a per-department basis without touching
 * the global env var (which every department would otherwise inherit). Precedence:
 * explicit env var (global emergency override) > this task's department entry in
 * board-slas.json > the hardcoded default below. An absent/malformed config file
 * is fail-closed to the unchanged, byte-identical global-default behavior — see
 * board-slas.ts's module header for the full fail-closed contract.
 */

import { queryAll, queryOne, run, sqlTime, parseDbTime, timeNow } from '@/lib/db';
import { notifyOwner, notifySystem, notifyTelegram } from '@/lib/notify';
import { runQCOnReview } from '@/lib/qc-scorer';
import { shouldUsePersonaBlend } from '@/lib/tasks';
import { resolveSlaThreshold, minPossibleSlaThreshold } from '@/lib/board-slas';
import { checkTriad } from '@/lib/sops';
import { triadMissingPillText, type TriadMissingKey } from '@/lib/board-labels';
import { boardSourceLabel, engineOwnedWaitingLabel } from '@/lib/board-sources';
import { v4 as uuidv4 } from 'uuid';
import { isSeededStarterTask } from '@/lib/starter-task';
import { listPendingHarvestCards, resolveHarvestClientId, resolveWorkspaceBase } from '@/lib/winner-harvest';

export const BOARD_HYGIENE_CRON = '0 * * * *'; // hourly, on the hour

// ── Thresholds (env-overridable for tests / tuning) ─────────────────────────

const BLOCKED_OWNER_REPING_HOURS = numEnv('BOARD_HYGIENE_BLOCKED_OWNER_REPING_HOURS', 48);
const BLOCKED_OPERATOR_ESCALATE_HOURS = numEnv('BOARD_HYGIENE_BLOCKED_ESCALATE_HOURS', 24 * 7); // 7d
const REVIEW_UNSCORED_HOURS = numEnv('BOARD_HYGIENE_REVIEW_UNSCORED_HOURS', 24);
const DONE_ARCHIVE_DAYS = numEnv('BOARD_HYGIENE_DONE_ARCHIVE_DAYS', 30);
const STALE_BACKLOG_NUDGE_DAYS = numEnv('BOARD_HYGIENE_STALE_BACKLOG_NUDGE_DAYS', 21);
const STALE_BACKLOG_ARCHIVE_AFTER_NUDGE_DAYS = numEnv('BOARD_HYGIENE_STALE_ARCHIVE_AFTER_NUDGE_DAYS', 7);
// skill6-v2 U33 / C-02 — Triad-stall alert threshold (day-0→day-21 dead zone).
const TRIAD_STALL_HOURS = numEnv('BOARD_HYGIENE_TRIAD_STALL_HOURS', 48);
// STRANDED-02 — how long an ENGINE-OWNED card may sit in a board waiting lane,
// refused by the advancers and untouched by its owning engine, before the
// operator is told once. Hours, not days: the board refuses these cards by
// design, so the ONLY signal that the owning engine has died is that its card
// stopped moving. Env-overridable like every other threshold in this file.
const ENGINE_OWNED_STALL_HOURS = numEnv('BOARD_HYGIENE_ENGINE_OWNED_STALL_HOURS', 4);

// Re-fire cooldowns — not individually specified by the spec beyond the
// explicit "max once/48h" on the owner re-ping (rule 1); the same cadence is
// reused for the other two dedup-guarded alerts (operator escalation,
// qc_starved) so an hourly job never spams a chat every tick for a task that
// has been stuck for weeks. Documented decision, not a silent default.
const OWNER_REPING_COOLDOWN_HOURS = numEnv('BOARD_HYGIENE_OWNER_REPING_COOLDOWN_HOURS', 48);
const OPERATOR_ESCALATE_COOLDOWN_HOURS = numEnv('BOARD_HYGIENE_ESCALATE_COOLDOWN_HOURS', 48);
const QC_STARVED_COOLDOWN_HOURS = numEnv('BOARD_HYGIENE_QC_STARVED_COOLDOWN_HOURS', 48);
// The judge-FAILED page (a judge IS configured but failed every call up to the
// scorer's bound). Same 48h cadence as its qc_starved sibling, on its OWN
// cooldown so a keyless page can never mask a broken-judge page or vice versa —
// they are different faults with different fixes.
const QC_JUDGE_FAILED_COOLDOWN_HOURS = numEnv('BOARD_HYGIENE_QC_JUDGE_FAILED_COOLDOWN_HOURS', 48);
const TRIAD_STALL_COOLDOWN_HOURS = numEnv('BOARD_HYGIENE_TRIAD_STALL_COOLDOWN_HOURS', 48);

function numEnv(name: string, fallback: number): number {
  const v = parseFloat(process.env[name] ?? '');
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** U101: this job's global-default thresholds, keyed to match BoardSlaOverrides
 *  (src/lib/board-slas.ts) — the settings-surface API reads this to render the
 *  "(default)" row of the effective SLA table. */
export const BOARD_HYGIENE_GLOBAL_DEFAULTS = {
  blockedOwnerRepingHours: BLOCKED_OWNER_REPING_HOURS,
  blockedOperatorEscalateHours: BLOCKED_OPERATOR_ESCALATE_HOURS,
  reviewUnscoredHours: REVIEW_UNSCORED_HOURS,
  doneArchiveDays: DONE_ARCHIVE_DAYS,
  staleBacklogNudgeDays: STALE_BACKLOG_NUDGE_DAYS,
  staleBacklogArchiveAfterNudgeDays: STALE_BACKLOG_ARCHIVE_AFTER_NUDGE_DAYS,
} as const;

// ── Event type constants (single source, avoid typo drift across queries) ──

const EVT_OWNER_REPINGED = 'board_hygiene_owner_repinged';
// CC-064: a re-ping that could NOT be sent. Recorded so the card is not silently
// treated as "reminded" — and so a broken send path surfaces instead of looking
// identical to a quiet cooldown.
const EVT_OWNER_REPING_FAILED = 'board_hygiene_owner_reping_failed';
const EVT_OPERATOR_ESCALATED = 'board_hygiene_operator_escalated';
const EVT_QC_STARVED = 'qc_starved';
// The judge-FAILED alert. Distinct from qc_starved: 'starved' means NO judge is
// provisioned; this means one IS provisioned and is broken (unreachable, or
// answering empty/unparseable because its completion budget is starved).
const EVT_QC_JUDGE_FAILED = 'qc_judge_failed';
const EVT_DONE_ARCHIVED = 'board_hygiene_auto_archived_done';
const EVT_STALE_NUDGED = 'board_hygiene_stale_nudged';
// CC-064 / CC-051: a stale card whose requester was NEVER asked (no address, or
// the send did not go out). Distinct from EVT_STALE_NUDGED precisely because only
// a real nudge may ever lead to the auto-archive.
const EVT_STALE_UNASKED = 'board_hygiene_stale_unasked';
const EVT_STALE_ARCHIVED = 'auto_archived_stale';
// skill6-v2 U33 / C-02 — Triad-stall alert.
const EVT_TRIAD_STALLED = 'board_hygiene_triad_stalled';
// STRANDED-02 — the engine-owned stall alert. Deduped per STALL EPISODE rather
// than on a clock: an alert row suppresses further alerts only while it is
// NEWER than the card's own updated_at, so the moment the owning engine touches
// the card the suppression lifts by itself and a later stall can be reported
// again. Persisted in `events`, so a restart can never re-send.
const EVT_ENGINE_OWNED_STALLED = 'board_hygiene_engine_owned_stalled';
// P4-02 step 6 — the board-level silent-blend-regression lock.
const EVT_BLEND_REGRESSION = 'persona_blend_regression';

// The trailing window the blend-regression check evaluates (spec: "any 7-day
// window with content tasks created but zero bundles written") + its re-alert
// cooldown (reuse the 48h cadence the other operator-lane alerts use).
const BLEND_REGRESSION_WINDOW_DAYS = numEnv('BOARD_HYGIENE_BLEND_REGRESSION_WINDOW_DAYS', 7);
const BLEND_REGRESSION_COOLDOWN_HOURS = numEnv('BOARD_HYGIENE_BLEND_REGRESSION_COOLDOWN_HOURS', 48);

// ── Result shape ─────────────────────────────────────────────────────────────

export interface BoardHygieneResult {
  ranAt: string;
  skippedReason?: string;
  ownerRepinged: number;
  ownerRepingedIds: string[];
  operatorEscalated: number;
  operatorEscalatedIds: string[];
  reviewForceScored: number;
  reviewForceScoredIds: string[];
  qcStarved: number;
  qcStarvedIds: string[];
  /** Review cards paged this run because their configured judge FAILED every
   *  attempt up to the scorer's bound ([QC-JUDGE-FAILED-FINAL]). Distinct from
   *  qcStarved, which means no judge is provisioned at all. */
  qcJudgeFailed: number;
  qcJudgeFailedIds: string[];
  doneArchived: number;
  doneArchivedIds: string[];
  staleNudged: number;
  staleNudgedIds: string[];
  staleArchived: number;
  staleArchivedIds: string[];
  /** skill6-v2 U33 / C-02 — backlog cards alerted for a stalled (>48h,
   *  Triad-incomplete) grooming state this run. */
  triadStalled: number;
  triadStalledIds: string[];
  /** STRANDED-02 — engine-owned cards whose visible "waiting on <engine>"
   *  reason was written on the card this run (first refusal seen here). */
  engineOwnedSurfaced: number;
  engineOwnedSurfacedIds: string[];
  /** STRANDED-02 — engine-owned cards the operator was alerted about this run
   *  for sitting past ENGINE_OWNED_STALL_HOURS with the engine not advancing
   *  them. Exactly one alert per stall episode. */
  engineOwnedStalled: number;
  engineOwnedStalledIds: string[];
  operatorDigestSent: boolean;
  /** P4-02 step 6 — true when the trailing window had content tasks created but
   *  ZERO persona bundles written (the D1 silent-regression signal fired). */
  blendRegressionFlagged: boolean;
  /** Content tasks created in the regression window (diagnostic). */
  blendWindowContentTasks: number;
  /** Persona bundles written in the regression window (diagnostic). */
  blendWindowBundles: number;
  /** A-U6 companion — true when a CONFIRMED content-task bundle in the
   *  trailing window still reports below-min on validate_blend_invariant
   *  (persona_blend.py's min-2/max-4 role-count invariant). */
  blendInvariantRegressionFlagged: boolean;
  /** CONFIRMED content-task bundles in the window reading below-min (diagnostic). */
  blendInvariantBelowMinCount: number;
  /** A-U11 CC-repo half — pending_approval winner-harvest cards NEWLY
   *  surfaced as an operator-approval board signal THIS run (idempotent:
   *  a card already surfaced on a prior run is never counted again). */
  winnerHarvestCardsSurfaced: number;
  winnerHarvestCardsSurfacedIds: string[];
}

function emptyResult(ranAt: string, skippedReason?: string): BoardHygieneResult {
  return {
    ranAt,
    skippedReason,
    ownerRepinged: 0,
    ownerRepingedIds: [],
    operatorEscalated: 0,
    operatorEscalatedIds: [],
    reviewForceScored: 0,
    reviewForceScoredIds: [],
    qcStarved: 0,
    qcStarvedIds: [],
    qcJudgeFailed: 0,
    qcJudgeFailedIds: [],
    doneArchived: 0,
    doneArchivedIds: [],
    staleNudged: 0,
    staleNudgedIds: [],
    staleArchived: 0,
    staleArchivedIds: [],
    triadStalled: 0,
    triadStalledIds: [],
    engineOwnedSurfaced: 0,
    engineOwnedSurfacedIds: [],
    engineOwnedStalled: 0,
    engineOwnedStalledIds: [],
    operatorDigestSent: false,
    blendRegressionFlagged: false,
    blendWindowContentTasks: 0,
    blendWindowBundles: 0,
    blendInvariantRegressionFlagged: false,
    blendInvariantBelowMinCount: 0,
    winnerHarvestCardsSurfaced: 0,
    winnerHarvestCardsSurfacedIds: [],
  };
}

// ── Shared helpers ───────────────────────────────────────────────────────────

/**
 * E4: is the question store already asking the client about this card?
 * One answerable notice per item: while a coded question is open, the owner
 * re-ping below stands down instead of writing a second, no-code reminder.
 * Best-effort — an un-migrated box reports false and keeps the old reminder.
 */
function storeIsAskingFor(taskId: string): boolean {
  try {
    return !!queryOne<{ x: number }>(
      'SELECT 1 AS x FROM owner_questions WHERE task_id = ? AND answered_at IS NULL LIMIT 1',
      [taskId],
    );
  } catch {
    return false;
  }
}

/** True when a task has had an event of `type` within the last `hours`. */
function hasRecentEvent(taskId: string, type: string, hours: number): boolean {
  const row = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events
      WHERE task_id = ? AND type = ?
        AND ${sqlTime('created_at')} >= datetime('now', ?)`,
    [taskId, type, `-${hours} hours`],
  );
  return (row?.n ?? 0) > 0;
}

/** Most recent event of `type` for a task, or null. */
function lastEvent(taskId: string, type: string): { created_at: string; message: string } | null {
  return (
    queryOne<{ created_at: string; message: string }>(
      `SELECT created_at, message FROM events
        WHERE task_id = ? AND type = ?
        ORDER BY ${sqlTime('created_at')} DESC LIMIT 1`,
      [taskId, type],
    ) ?? null
  );
}

function writeEvent(taskId: string, type: string, message: string): void {
  run(
    `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
    [uuidv4(), type, taskId, message, timeNow()],
  );
}

/** Plain-English age for a client-facing sentence: "2 days", "9 hours". */
function ageWords(h: number): string {
  return h >= 48 ? `${Math.round(h / 24)} days` : `${Math.round(h)} hours`;
}

/** Does the live `tasks` schema carry the P1-04 requester column yet? */
function hasRequesterColumn(): boolean {
  try {
    const cols = queryAll<{ name: string }>('PRAGMA table_info(tasks)', []);
    return cols.some((c) => c.name === 'requester_chat_id');
  } catch {
    return false;
  }
}

/**
 * Trust-engine integration seam (owner re-ping / stale nudge). See the file
 * header DECISION note: today this sends via the real notify.ts channel;
 * swap the body for the P1-04 trust-engine sender once it merges.
 */
function sendOwnerMessage(chatId: string | null, message: string): boolean {
  if (chatId) {
    return notifyTelegram({ chatId, message });
  }
  return notifyOwner(message);
}

// ── Rule 1 + 2: Blocked lane ────────────────────────────────────────────────

interface BlockedTaskRow {
  id: string;
  title: string;
  description: string | null;
  block_reason: string | null;
  block_needs: string | null;
  block_audience: string | null;
  ask: string | null;
  last_progress_at: string | null;
  updated_at: string;
  department: string | null;
}

async function processBlockedLane(result: BoardHygieneResult): Promise<void> {
  let rows: BlockedTaskRow[];
  try {
    rows = queryAll<BlockedTaskRow>(
      `SELECT id, title, description, block_reason, block_needs, block_audience,
              ask, last_progress_at, updated_at, department
         FROM tasks
        WHERE status = 'blocked' AND archived_at IS NULL
          AND COALESCE(source, '') NOT IN ('funnel-campaign', 'ad-to-text-system')`,
      [],
    );
  } catch (err) {
    console.warn('[board-hygiene] blocked-lane query failed:', (err as Error).message);
    return;
  }

  for (const task of rows) {
    try {
      const progressTs = task.last_progress_at ?? task.updated_at;
      const progressMs = parseDbTime(progressTs);
      if (Number.isNaN(progressMs)) continue;
      const ageHours = (Date.now() - progressMs) / (1000 * 60 * 60);

      // U101: per-department SLA override (falls back to the global default).
      const ownerRepingHours = resolveSlaThreshold(task.department, 'blockedOwnerRepingHours', BLOCKED_OWNER_REPING_HOURS);
      const operatorEscalateHours = resolveSlaThreshold(task.department, 'blockedOperatorEscalateHours', BLOCKED_OPERATOR_ESCALATE_HOURS);

      // Rule 1: blocked > 48h, audience=OWNER → re-ping the requester, max
      // once/48h. NEVER touches status — re-ping only.
      // CC-064: the message is written for the OWNER to read — plain English, no
      // internal tag, and `block_reason` is deliberately NOT used (this codebase's
      // own contract calls it machine wording: stop-card.ts:51-57).
      // E4: ONE answerable notice per item. While the question store is already
      // asking the client about this card, this job does not write its own
      // no-code reminder — that second wording is the defect being fixed (report
      // section 2.2 item 6). The store's own reminder keeps the 24-hour cadence.
      if (
        task.block_audience === 'OWNER' &&
        !isSeededStarterTask(task) &&
        !storeIsAskingFor(task.id) &&
        ageHours >= ownerRepingHours &&
        !hasRecentEvent(task.id, EVT_OWNER_REPINGED, OWNER_REPING_COOLDOWN_HOURS) &&
        !hasRecentEvent(task.id, EVT_OWNER_REPING_FAILED, 6)
      ) {
        const needs = (task.block_needs ?? task.ask ?? '').trim();
        const message =
          `Reminder: "${task.title}" has been waiting on you for ${ageWords(ageHours)}. ` +
          (needs || 'It needs a decision or some input from you before it can continue.');
        const sent = sendOwnerMessage(null, message);
        writeEvent(
          task.id,
          sent ? EVT_OWNER_REPINGED : EVT_OWNER_REPING_FAILED,
          `${sent ? 'Re-pinged' : 'Could NOT re-ping'} owner on blocked task (${Math.round(ageHours)}h). ${message}`,
        );
        if (sent) {
          result.ownerRepinged++;
          result.ownerRepingedIds.push(task.id);
        }
      }

      // Rule 2: blocked > 7d, ANY audience → escalate to the operator lane.
      // Structurally never archives — this branch only notifies + logs.
      if (
        ageHours >= operatorEscalateHours &&
        !hasRecentEvent(task.id, EVT_OPERATOR_ESCALATED, OPERATOR_ESCALATE_COOLDOWN_HOURS)
      ) {
        const message =
          `[BOARD-HYGIENE] Task "${task.title}" (id: ${task.id}) has been Blocked for ${Math.round(ageHours)}h ` +
          `(audience: ${task.block_audience ?? 'unset'}). Reason: ${task.block_reason ?? '(no reason recorded)'}. ` +
          `Needs: ${task.block_needs ?? task.ask ?? '(none recorded)'}. NOT auto-archived — human dependency.`;
        notifySystem(message, { agent: 'board-hygiene', action: 'escalate' });
        writeEvent(task.id, EVT_OPERATOR_ESCALATED, message);
        result.operatorEscalated++;
        result.operatorEscalatedIds.push(task.id);
      }
    } catch (err) {
      console.warn(`[board-hygiene] blocked-lane processing failed for ${task.id}:`, (err as Error).message);
    }
  }
}

// ── Rule 3: Review / QC lane ────────────────────────────────────────────────

async function processReviewLane(result: BoardHygieneResult): Promise<void> {
  // Candidates for a forced scoring attempt: in review, no qc_review event in
  // the SLA window, and not already permanently terminal
  // ([QC-HEURISTIC-FINAL] — QC-02; re-scoring a terminal task would corrupt
  // its no-key-pass counter and is explicitly forbidden by qc-scorer's own
  // invariant). [QC-JUDGE-FAILED-FINAL] is excluded for the SAME reason: it is
  // the escalated "the judge is broken" state, and force-rescoring it would both
  // corrupt the deferral counter and quietly restore the very retry loop the
  // scorer's bound exists to kill.
  // U101: the per-row effective threshold can only ever be TIGHTER than or
  // equal to the widest-possible one — query at the tightest possible value
  // across all departments (minPossibleSlaThreshold) so no department's
  // candidates are ever missed, then apply each row's own effective
  // threshold in JS below (mirrors hasRecentEvent's contract but with a
  // per-row hours window instead of a fixed one).
  const widestQueryHours = minPossibleSlaThreshold('reviewUnscoredHours', REVIEW_UNSCORED_HOURS);

  let unscoredCandidates: Array<{ id: string; title: string; department: string | null }>;
  try {
    unscoredCandidates = queryAll<{ id: string; title: string; department: string | null }>(
      `SELECT t.id, t.title, t.department
         FROM tasks t
        WHERE t.status = 'review'
          AND t.archived_at IS NULL
          AND COALESCE(t.source, '') <> 'ad-to-text-system'
          AND NOT EXISTS (
            SELECT 1 FROM events e
             WHERE e.task_id = t.id AND e.type = 'qc_review'
               AND e.message LIKE '%[QC-HEURISTIC-FINAL]%'
          )
          AND NOT EXISTS (
            SELECT 1 FROM events e
             WHERE e.task_id = t.id AND e.type = 'qc_review'
               AND e.message LIKE '%[QC-JUDGE-FAILED-FINAL]%'
          )
          AND NOT EXISTS (
            SELECT 1 FROM events e
             WHERE e.task_id = t.id AND e.type = 'qc_review'
               AND ${sqlTime('e.created_at')} >= datetime('now', ?)
          )`,
      [`-${widestQueryHours} hours`],
    );
  } catch (err) {
    console.warn('[board-hygiene] review-lane query failed:', (err as Error).message);
    unscoredCandidates = [];
  }

  // Narrow to each row's OWN effective threshold (per-department SLA).
  const unscored = unscoredCandidates.filter((task) => {
    const effectiveHours = resolveSlaThreshold(task.department, 'reviewUnscoredHours', REVIEW_UNSCORED_HOURS);
    return !hasRecentEvent(task.id, 'qc_review', effectiveHours);
  });

  for (const task of unscored) {
    try {
      const qcResult = await runQCOnReview(task.id);
      if (qcResult === null) continue; // task left review / scorer disabled — nothing to force
      result.reviewForceScored++;
      result.reviewForceScoredIds.push(task.id);

      if (qcResult.scoringPath === 'heuristic' && qcResult.heuristicReason === 'no-key') {
        if (!hasRecentEvent(task.id, EVT_QC_STARVED, QC_STARVED_COOLDOWN_HOURS)) {
          const message =
            `[BOARD-HYGIENE] QC judge unprovisioned for task "${task.title}" (id: ${task.id}) — ` +
            `no client Ollama Cloud judge model/key configured. Task held in review for human review/promote.`;
          notifySystem(message, { agent: 'board-hygiene', action: 'qc_starved' });
          writeEvent(task.id, EVT_QC_STARVED, message);
          result.qcStarved++;
          result.qcStarvedIds.push(task.id);
        }
      }
    } catch (err) {
      console.warn(`[board-hygiene] review-lane force-score failed for ${task.id}:`, (err as Error).message);
    }
  }

  // A task already permanently terminal ([QC-HEURISTIC-FINAL]) is a KNOWN
  // qc_starved condition that will never re-enter the scan above. Surface it
  // once (cooldown-guarded) so it is never silently starved forever.
  let terminal: Array<{ id: string; title: string }>;
  try {
    terminal = queryAll<{ id: string; title: string }>(
      `SELECT t.id, t.title
         FROM tasks t
        WHERE t.status = 'review'
          AND t.archived_at IS NULL
          AND COALESCE(t.source, '') <> 'ad-to-text-system'
          AND EXISTS (
            SELECT 1 FROM events e
             WHERE e.task_id = t.id AND e.type = 'qc_review'
               AND e.message LIKE '%[QC-HEURISTIC-FINAL]%'
          )`,
      [],
    );
  } catch (err) {
    console.warn('[board-hygiene] terminal-review query failed:', (err as Error).message);
    terminal = [];
  }

  for (const task of terminal) {
    if (hasRecentEvent(task.id, EVT_QC_STARVED, QC_STARVED_COOLDOWN_HOURS)) continue;
    const message =
      `[BOARD-HYGIENE] QC judge unprovisioned for task "${task.title}" (id: ${task.id}) — ` +
      `permanently terminal heuristic state ([QC-HEURISTIC-FINAL]); needs a human promote or a judge key.`;
    notifySystem(message, { agent: 'board-hygiene', action: 'qc_starved' });
    writeEvent(task.id, EVT_QC_STARVED, message);
    result.qcStarved++;
    result.qcStarvedIds.push(task.id);
  }

  // ── Terminal JUDGE-FAILED lane — the page that ends the silence ────────────
  // A task the scorer escalated to [QC-JUDGE-FAILED-FINAL]: a judge IS
  // configured and it failed every call up to the bound. Like its
  // [QC-HEURISTIC-FINAL] sibling above, such a task will NEVER re-enter the
  // force-score scan, so without this block it is silently starved forever.
  //
  // WHY THIS BLOCK IS THE POINT OF THE WHOLE FIX: the scorer's terminal marker
  // only writes an event and a console.warn. The OPERATOR PAGE lives here, in
  // board-hygiene — exactly as it does for the no-key hatch. A terminal state
  // that this scan does not match is a hatch into a soundproof room, which is
  // the six-day defect rebuilt one layer up.
  //
  // ONCE, NOT PER RETRY: the unbounded lane was originally left unbounded out of
  // fear of an alert storm (qc-review-sweep.ts). This is the answer to that
  // fear, not a repeat of it — the scorer retries ~12 times silently, escalates
  // exactly ONCE, and only THEN does this page fire, cooldown-guarded on its own
  // dedicated event type. Six days of silence is the disease; one page after
  // ~1 hour is not a storm. Uses the SAME notifySystem the no-key hatch uses —
  // no new alerting mechanism is introduced.
  let judgeFailed: Array<{ id: string; title: string }>;
  try {
    judgeFailed = queryAll<{ id: string; title: string }>(
      `SELECT t.id, t.title
         FROM tasks t
        WHERE t.status = 'review'
          AND t.archived_at IS NULL
          AND COALESCE(t.source, '') <> 'ad-to-text-system'
          AND EXISTS (
            SELECT 1 FROM events e
             WHERE e.task_id = t.id AND e.type = 'qc_review'
               AND e.message LIKE '%[QC-JUDGE-FAILED-FINAL]%'
          )`,
      [],
    );
  } catch (err) {
    console.warn('[board-hygiene] terminal judge-failed query failed:', (err as Error).message);
    judgeFailed = [];
  }

  for (const task of judgeFailed) {
    if (hasRecentEvent(task.id, EVT_QC_JUDGE_FAILED, QC_JUDGE_FAILED_COOLDOWN_HOURS)) continue;
    // Quote the scorer's own escalation verbatim rather than re-deriving a
    // diagnosis here. The scorer SAW the failure; this job did not. Re-deriving
    // would be exactly the borrowed-diagnosis habit that cost six days.
    const scorerEscalation = queryOne<{ message: string }>(
      `SELECT message FROM events
        WHERE task_id = ? AND type = 'qc_review'
          AND message LIKE '%[QC-JUDGE-FAILED-FINAL]%'
        ORDER BY created_at DESC LIMIT 1`,
      [task.id],
    );
    const message =
      `[BOARD-HYGIENE] QC judge FAILING for task "${task.title}" (id: ${task.id}) — a judge IS ` +
      `configured but produced no verdict on every attempt up to the bound, so QC has stopped ` +
      `retrying and this task can no longer auto-advance review→done. It needs a human: fix the ` +
      `judge, or promote the task manually. ` +
      (scorerEscalation?.message
        ? `Scorer's verbatim escalation: ${scorerEscalation.message}`
        : `(no [QC-JUDGE-FAILED-FINAL] detail found — check the task's qc_review events)`);
    notifySystem(message, { agent: 'board-hygiene', action: 'qc_judge_failed' });
    writeEvent(task.id, EVT_QC_JUDGE_FAILED, message);
    result.qcJudgeFailed++;
    result.qcJudgeFailedIds.push(task.id);
  }
}

// ── Rule 4: Done lane ────────────────────────────────────────────────────────

interface DoneTaskRow {
  id: string;
  completed_at: string | null;
  updated_at: string;
  department: string | null;
}

function processDoneLane(result: BoardHygieneResult): void {
  let rows: DoneTaskRow[];
  try {
    rows = queryAll<DoneTaskRow>(
      `SELECT id, completed_at, updated_at, department FROM tasks
        WHERE status = 'done' AND archived_at IS NULL
          AND COALESCE(source, '') <> 'ad-to-text-system'`,
      [],
    );
  } catch (err) {
    console.warn('[board-hygiene] done-lane query failed:', (err as Error).message);
    return;
  }

  for (const task of rows) {
    try {
      const ts = task.completed_at ?? task.updated_at;
      const ms = parseDbTime(ts);
      if (Number.isNaN(ms)) continue;
      const ageDays = (Date.now() - ms) / (1000 * 60 * 60 * 24);
      const doneArchiveDays = resolveSlaThreshold(task.department, 'doneArchiveDays', DONE_ARCHIVE_DAYS);
      if (ageDays < doneArchiveDays) continue;

      run(`UPDATE tasks SET archived_at = ? WHERE id = ? AND status = 'done' AND archived_at IS NULL`, [
        timeNow(),
        task.id,
      ]);
      writeEvent(task.id, EVT_DONE_ARCHIVED, `[BOARD-HYGIENE] Soft-archived done task after ${Math.round(ageDays)}d.`);
      result.doneArchived++;
      result.doneArchivedIds.push(task.id);
    } catch (err) {
      console.warn(`[board-hygiene] done-lane archive failed for ${task.id}:`, (err as Error).message);
    }
  }
}

// ── Rule 5: Stale backlog/inbox lane ────────────────────────────────────────

interface StaleTaskRow {
  id: string;
  title: string;
  status: string;
  last_progress_at: string | null;
  updated_at: string;
  requester_chat_id?: string | null;
  department: string | null;
}

function processStaleBacklogLane(result: BoardHygieneResult): void {
  const requesterColPresent = hasRequesterColumn();
  const selectCols = requesterColPresent
    ? 'id, title, status, last_progress_at, updated_at, requester_chat_id, department'
    : 'id, title, status, last_progress_at, updated_at, department';

  let rows: StaleTaskRow[];
  try {
    rows = queryAll<StaleTaskRow>(
      `SELECT ${selectCols} FROM tasks
        WHERE status IN ('backlog', 'inbox') AND archived_at IS NULL
          AND COALESCE(source, '') NOT IN ('funnel-campaign', 'ad-to-text-system')`,
      [],
    );
  } catch (err) {
    console.warn('[board-hygiene] stale-backlog query failed:', (err as Error).message);
    return;
  }

  const digestNoRequester: string[] = [];

  for (const task of rows) {
    try {
      const progressTs = task.last_progress_at ?? task.updated_at;
      const progressMs = parseDbTime(progressTs);
      if (Number.isNaN(progressMs)) continue;
      const ageDays = (Date.now() - progressMs) / (1000 * 60 * 60 * 24);
      const nudgeDays = resolveSlaThreshold(task.department, 'staleBacklogNudgeDays', STALE_BACKLOG_NUDGE_DAYS);
      const archiveAfterNudgeDays = resolveSlaThreshold(
        task.department,
        'staleBacklogArchiveAfterNudgeDays',
        STALE_BACKLOG_ARCHIVE_AFTER_NUDGE_DAYS,
      );
      if (ageDays < nudgeDays) continue;

      const prevNudge = lastEvent(task.id, EVT_STALE_NUDGED);

      if (!prevNudge) {
        // First time past the nudge threshold: message the requester. A card
        // whose requester could NOT be asked is recorded as unasked and is NEVER
        // auto-archived — only a nudge that really went out may start that clock
        // (CC-064 / CC-051).
        const requesterId = requesterColPresent ? (task.requester_chat_id ?? null) : null;
        const message =
          `"${task.title}" has been sitting untouched for ${Math.round(ageDays)} days. Do you still want it? ` +
          `If you do, open it on your board and save any change to it. Otherwise it will be put away in ` +
          `${archiveAfterNudgeDays} days. Nothing is deleted.`;
        if (requesterId && sendOwnerMessage(requesterId, message)) {
          writeEvent(task.id, EVT_STALE_NUDGED, `${message} [requester:messaged]`);
          result.staleNudged++;
          result.staleNudgedIds.push(task.id);
        } else if (!lastEvent(task.id, EVT_STALE_UNASKED)) {
          digestNoRequester.push(`${task.title} (id: ${task.id}, ${Math.round(ageDays)}d stale)`);
          writeEvent(
            task.id,
            EVT_STALE_UNASKED,
            `Stale ${Math.round(ageDays)}d; the requester was not asked ` +
              `(${requesterId ? 'send not dispatched' : 'no requester on file'}). Not auto-archived.`,
          );
        }
        continue;
      }

      // Already nudged — has 7d elapsed since the nudge with NO activity
      // (neither the progress clock nor the card's own updated_at moved past the
      // nudge) and no reply? CC-051: the message promises that saving ANY change
      // keeps the card, so updated_at counts as activity too.
      const nudgeMs = parseDbTime(prevNudge.created_at);
      if (Number.isNaN(nudgeMs)) continue;
      const daysSinceNudge = (Date.now() - nudgeMs) / (1000 * 60 * 60 * 24);
      const updatedMs = parseDbTime(task.updated_at);
      const touchedMs = Number.isNaN(updatedMs) ? progressMs : Math.max(progressMs, updatedMs);
      const noActivitySinceNudge = touchedMs <= nudgeMs;

      if (daysSinceNudge >= archiveAfterNudgeDays && noActivitySinceNudge) {
        run(
          `UPDATE tasks SET archived_at = ? WHERE id = ? AND status IN ('backlog','inbox') AND archived_at IS NULL`,
          [timeNow(), task.id],
        );
        writeEvent(
          task.id,
          EVT_STALE_ARCHIVED,
          `[BOARD-HYGIENE] Auto-archived: no reply ${Math.round(daysSinceNudge)}d after the "still want this?" nudge.`,
        );
        result.staleArchived++;
        result.staleArchivedIds.push(task.id);
      }
    } catch (err) {
      console.warn(`[board-hygiene] stale-backlog processing failed for ${task.id}:`, (err as Error).message);
    }
  }

  if (digestNoRequester.length > 0) {
    const digestMessage =
      `[BOARD-HYGIENE] ${digestNoRequester.length} stale backlog/inbox task(s) with no requester on file ` +
      `(nudge could not be sent — trust-engine requester stamping (P1-04) not yet live on this box):\n` +
      digestNoRequester.map((l) => `  - ${l}`).join('\n');
    notifySystem(digestMessage, { agent: 'board-hygiene', action: 'stale_digest' });
    result.operatorDigestSent = true;
  }
}

// ── Rule 6 (skill6-v2 U33 / C-02): Triad-stall alert ────────────────────────
//
// The Triad gate (checkTriad, src/lib/sops.ts:432) is what holds a card in
// Backlog: description + a real, non-deleted SOP + a real persona. Today a
// Triad-incomplete card has NO escalation between creation (day 0) and rule
// 5's 21-day stale-backlog nudge above — a silent grooming-stalled dead
// zone. This closes it: ONE operator-lane alert per card once it has sat in
// `backlog` Triad-incomplete for > TRIAD_STALL_HOURS, on the SAME
// event-ledger dedup pattern as rules 1–5. The alert names the missing
// field(s) using board-labels.ts's `triadMissingPillText` — the exact
// vocabulary the Backlog card pill already shows, so the operator-lane
// message and the board never disagree.
interface TriadStallTaskRow {
  id: string;
  title: string;
  created_at: string;
  description: string | null;
  sop_id: string | null;
  persona_id: string | null;
}

function processTriadStallLane(result: BoardHygieneResult): void {
  let rows: TriadStallTaskRow[];
  try {
    rows = queryAll<TriadStallTaskRow>(
      `SELECT id, title, created_at, description, sop_id, persona_id FROM tasks
        WHERE status = 'backlog' AND archived_at IS NULL
          AND COALESCE(source, '') NOT IN ('funnel-campaign', 'ad-to-text-system')`,
      [],
    );
  } catch (err) {
    console.warn('[board-hygiene] triad-stall query failed:', (err as Error).message);
    return;
  }

  for (const task of rows) {
    try {
      const createdMs = parseDbTime(task.created_at);
      if (Number.isNaN(createdMs)) continue;
      const ageHours = (Date.now() - createdMs) / (1000 * 60 * 60);
      if (ageHours < TRIAD_STALL_HOURS) continue;

      const { missing } = checkTriad({
        description: task.description,
        sop_id: task.sop_id,
        persona_id: task.persona_id,
      });
      if (missing.length === 0) continue; // Triad-complete — not this rule's concern

      if (hasRecentEvent(task.id, EVT_TRIAD_STALLED, TRIAD_STALL_COOLDOWN_HOURS)) continue;

      const message =
        `[BOARD-HYGIENE] "${task.title}" has sat in Backlog for ${Math.round(ageHours)}h with an ` +
        `incomplete Triad — ${triadMissingPillText(missing as TriadMissingKey[])}. Grooming is stalled; ` +
        `nothing owns this card until it clears the gate.`;
      notifySystem(message, { agent: 'board-hygiene', action: 'triad_stall' });
      writeEvent(task.id, EVT_TRIAD_STALLED, message);
      result.triadStalled++;
      result.triadStalledIds.push(task.id);
    } catch (err) {
      console.warn(`[board-hygiene] triad-stall processing failed for ${task.id}:`, (err as Error).message);
    }
  }
}

// ── Rule 6b (STRANDED-02): an engine-owned card is never silently stranded ──
//
// A card whose ingest `source` belongs to an engine (build_deck /
// build_deck_phase / podcast-engine) is refused by every board advancer, and
// that refusal is CORRECT: the owning engine creates, sequences and completes
// its own cards, and a board dispatch would put a second executor on the same
// work (FIX 38a/38b). The defect was that the refusal was INVISIBLE. The
// advancers exclude these rows in their SELECT, so they emit nothing per tick,
// and the one `engine_owned_card_not_dispatched` event GUARD 4d writes only
// fires when something actually calls autoDispatchTask — never for a card that
// was ingested without an assigned agent. Live evidence: card e9393e31
// (source=podcast-engine) sat in backlog looking exactly like ordinary queued
// work while its owning engine's last run had failed hours earlier with a
// file-lock deadlock, and nobody was told.
//
// This lane keeps the refusal and makes it legible, in two steps:
//   1. Every refused engine card gets the reason written ON the card (a
//      task_activities row, through the dispatcher's own dedup-guarded helper,
//      so a card refused thousands of times carries one row, not thousands).
//      The board card face carries the matching label, derived from
//      source+status so it clears itself the moment the engine advances the
//      card (engineOwnedWaitingLabel, src/lib/board-sources.ts).
//   2. A card still waiting past ENGINE_OWNED_STALL_HOURS, with no execution
//      running, earns ONE operator alert naming the owning engine and the last
//      recorded failure on the card if there is one. Deduped per stall episode
//      (see EVT_ENGINE_OWNED_STALLED) and persisted in `events`, so a restart
//      cannot re-send it and a card the engine later runs re-arms by itself.
//
// Operator lane only (notifySystem) — MOVE-IN-SILENCE: the client is never
// messaged about an engine's internal health.
interface EngineOwnedCardRow {
  id: string;
  title: string;
  source: string | null;
  status: string;
  updated_at: string;
  assigned_agent_id: string | null;
}

/** The last recorded failure on a card, for naming it in the alert. */
function lastRecordedFailure(taskId: string): { type: string; message: string } | null {
  try {
    return (
      queryOne<{ type: string; message: string }>(
        `SELECT type, message FROM events
          WHERE task_id = ?
            AND (type LIKE '%error%' OR type LIKE '%fail%' OR type = 'task_blocked')
          ORDER BY ${sqlTime('created_at')} DESC LIMIT 1`,
        [taskId],
      ) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * True while an alert for the CURRENT stall episode already exists: an
 * EVT_ENGINE_OWNED_STALLED row no older than the card's own updated_at. Once
 * the owning engine touches the card, updated_at moves past the alert and the
 * suppression lifts on its own — no row is ever deleted.
 */
function alertedThisStallEpisode(taskId: string, updatedAt: string): boolean {
  const row = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM events
      WHERE task_id = ? AND type = ?
        AND ${sqlTime('created_at')} >= ${sqlTime('?')}`,
    [taskId, EVT_ENGINE_OWNED_STALLED, updatedAt],
  );
  return (row?.n ?? 0) > 0;
}

async function processEngineOwnedLane(result: BoardHygieneResult): Promise<void> {
  let rows: EngineOwnedCardRow[];
  try {
    rows = queryAll<EngineOwnedCardRow>(
      `SELECT t.id, t.title, t.source, t.status, t.updated_at, t.assigned_agent_id
         FROM tasks t
        WHERE t.status IN ('inbox', 'backlog', 'planning', 'pending_dispatch', 'assigned')
          AND t.archived_at IS NULL
          AND t.source IS NOT NULL AND t.source NOT IN ('funnel-campaign', 'ad-to-text-system')
          AND NOT EXISTS (SELECT 1 FROM task_executions x
                           WHERE x.task_id = t.id
                             AND x.state IN ('reserved', 'sending', 'accepted', 'running', 'unknown'))`,
      [],
    );
  } catch (err) {
    // Pre-089 DB (no `source` column) or pre-executions DB — nothing to do.
    console.warn('[board-hygiene] engine-owned query failed (non-fatal):', (err as Error).message);
    return;
  }

  const { recordEngineOwnedHoldActivity } = await import('@/lib/task-dispatcher');

  for (const task of rows) {
    try {
      const label = engineOwnedWaitingLabel(task.source, task.status);
      if (!label) continue; // not an engine-owned card, or already moving

      // Step 1 — the reason, on the card. Deduped inside the helper, so this is
      // a cheap no-op for a card that already carries it.
      const before = queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM task_activities
          WHERE task_id = ? AND message LIKE '%the board does not dispatch this card%'`,
        [task.id],
      );
      recordEngineOwnedHoldActivity(task.id, task.assigned_agent_id, task.source ?? '', 'board-hygiene');
      const after = queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM task_activities
          WHERE task_id = ? AND message LIKE '%the board does not dispatch this card%'`,
        [task.id],
      );
      if ((after?.n ?? 0) > (before?.n ?? 0)) {
        result.engineOwnedSurfaced++;
        result.engineOwnedSurfacedIds.push(task.id);
      }

      // Step 2 — the stale alert, once per stall episode.
      const updatedMs = parseDbTime(task.updated_at);
      if (Number.isNaN(updatedMs)) continue;
      const waitingHours = (Date.now() - updatedMs) / (1000 * 60 * 60);
      if (waitingHours < ENGINE_OWNED_STALL_HOURS) continue;
      if (alertedThisStallEpisode(task.id, task.updated_at)) continue;

      const owner = boardSourceLabel(task.source) ?? task.source ?? 'its owning engine';
      const failure = lastRecordedFailure(task.id);
      const failureLine = failure
        ? ` Last recorded failure on this card: [${failure.type}] ${failure.message.slice(0, 300)}`
        : ' No failure is recorded on this card — check the engine itself.';
      const message =
        `[BOARD-HYGIENE] "${task.title}" has waited ${Math.round(waitingHours)}h in ${task.status} for ` +
        `${owner}. The board refuses to dispatch this card by design — the owning engine is its only ` +
        `executor — so a card that stops moving means the engine stopped, not the board.${failureLine}`;
      notifySystem(message, { agent: 'board-hygiene', action: 'engine_owned_stall' });
      writeEvent(task.id, EVT_ENGINE_OWNED_STALLED, message);
      result.engineOwnedStalled++;
      result.engineOwnedStalledIds.push(task.id);
    } catch (err) {
      console.warn(`[board-hygiene] engine-owned processing failed for ${task.id}:`, (err as Error).message);
    }
  }
}

// ── Rule 7: Persona-blend silent-regression check (P4-02 step 6) ────────────
//
// The D1 bug ("--blend never passed → duality dead in prod") was invisible: a
// board with zero persona bundles looked identical to a board where nobody made
// a content task. This check makes a recurrence LOUD. Over the trailing window,
// if content tasks were created (isContentTask over title+description — a
// semantic classifier, never grep-as-content-judge, meta-rule 2.4) but ZERO
// persona bundles were written, the blend has silently died again — surface it
// to the operator lane, cooldown-guarded. `persona_blend_missing` (emitted by
// resolvePersonaAndPin) catches the PER-TASK failure; this catches the BOARD-WIDE
// "the whole pipeline is dead" pattern that a single missing task can't reveal.
function processBlendRegressionCheck(result: BoardHygieneResult): void {
  const windowExpr = `-${BLEND_REGRESSION_WINDOW_DAYS} days`;

  // Count persona bundles written in the window. If the table is absent
  // (pre-090 box) there is no blend pipeline to regress — skip silently.
  let bundlesInWindow: number;
  try {
    const b = queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM task_persona_bundle
        WHERE ${sqlTime('created_at')} >= datetime('now', ?)`,
      [windowExpr],
    );
    bundlesInWindow = b?.n ?? 0;
  } catch {
    return; // no bundle table → feature not present on this box
  }

  // Content tasks created in the window (semantic filter in TS, not SQL LIKE).
  let created: Array<{ id: string; title: string; description: string | null; department: string | null }>;
  try {
    created = queryAll<{ id: string; title: string; description: string | null; department: string | null }>(
      `SELECT id, title, description, department FROM tasks
        WHERE archived_at IS NULL
          AND COALESCE(source, '') <> 'ad-to-text-system'
          AND ${sqlTime('created_at')} >= datetime('now', ?)`,
      [windowExpr],
    );
  } catch (err) {
    console.warn('[board-hygiene] blend-regression query failed:', (err as Error).message);
    return;
  }

  const contentTasks = created.filter((t) =>
    shouldUsePersonaBlend(`${t.title}${t.description ? ` ${t.description}` : ''}`, t.department),
  );

  result.blendWindowContentTasks = contentTasks.length;
  result.blendWindowBundles = bundlesInWindow;

  // The regression signal: content demand existed, zero blends were produced.
  if (contentTasks.length > 0 && bundlesInWindow === 0) {
    result.blendRegressionFlagged = true;

    // Cooldown: at most one operator alert per COOLDOWN window (global, not
    // task-scoped — this is a board-wide condition). task_id is nullable on
    // events, so the marker rides with a NULL task_id.
    let recentAlert = 0;
    try {
      recentAlert =
        queryOne<{ n: number }>(
          `SELECT COUNT(*) AS n FROM events
            WHERE type = ? AND ${sqlTime('created_at')} >= datetime('now', ?)`,
          [EVT_BLEND_REGRESSION, `-${BLEND_REGRESSION_COOLDOWN_HOURS} hours`],
        )?.n ?? 0;
    } catch {
      recentAlert = 0;
    }
    if (recentAlert > 0) return; // already alerted within the cooldown

    const message =
      `[BOARD-HYGIENE] PERSONA-BLEND REGRESSION: ${contentTasks.length} content task(s) were created in ` +
      `the last ${BLEND_REGRESSION_WINDOW_DAYS}d but ZERO persona bundles were written — the audience/topic ` +
      `voice blend appears DEAD again (the D1 "duality dead in prod" pattern). Check --blend wiring / the ` +
      `selector install. Sample: ${contentTasks.slice(0, 3).map((t) => `"${t.title}"`).join(', ')}.`;
    notifySystem(message, { agent: 'board-hygiene', action: 'blend_regression' });
    try {
      run(
        `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, NULL, ?, ?)`,
        [uuidv4(), EVT_BLEND_REGRESSION, message, timeNow()],
      );
    } catch { /* audit best-effort */ }
  }
}

// ── Rule 7 companion: min-2/max-4 invariant BELOW-MIN regression (A-U6) ─────
//
// ONB's validate_blend_invariant (23-ai-workforce-blueprint/scripts/
// persona_blend.py, A-U6) counts the directive's ROLE slots (voice/topic/
// task) and records the reading on EVERY content bundle as
// `rationale.invariant` — collapse satisfies min-2 by ROLE COUNT (D-A2,
// ratified 2026-07-14), and the validator RECORDS/ALERTS, it NEVER BLOCKS
// the write. `persistPersonaBundle` (tasks.ts) carries that full bundle JSON
// into `task_persona_bundle.bundle_json` unmodified, so this companion check
// reads the ALREADY-COMPUTED reading — it never re-runs the Python matcher
// and never re-derives the invariant itself.
//
// Distinct from Rule 7 above (which fires on ZERO bundles in the window —
// the pipeline being silently DEAD): this fires when the pipeline IS
// producing bundles, has been CONFIRMED by the operator, and is STILL
// engaging fewer than 2 named personas — a live, ongoing match-quality
// regression rather than an outage. Same alert lane
// (`persona_blend_regression`, board-hygiene.ts:95) per A.7 — one alert per
// run regardless of how many below-min rows are found in the window; a
// window with everything at-or-above-min raises zero.
interface BundledTaskRow {
  task_id: string;
  bundle_json: string | null;
  confirm_state: string | null;
}

function processBlendInvariantRegressionCheck(result: BoardHygieneResult): void {
  const windowExpr = `-${BLEND_REGRESSION_WINDOW_DAYS} days`;

  let rows: BundledTaskRow[];
  try {
    rows = queryAll<BundledTaskRow>(
      `SELECT task_id, bundle_json, confirm_state FROM task_persona_bundle
        WHERE confirm_state = 'confirmed'
          AND ${sqlTime('created_at')} >= datetime('now', ?)`,
      [windowExpr],
    );
  } catch {
    return; // no bundle table → feature not present on this box
  }

  let belowMinCount = 0;
  for (const row of rows) {
    if (!row.bundle_json) continue;
    let bundle: { content_task?: boolean; rationale?: { invariant?: { ok?: boolean; reason?: string } } };
    try {
      bundle = JSON.parse(row.bundle_json);
    } catch {
      continue; // malformed/legacy bundle_json — never crash the hygiene job on it
    }
    if (bundle?.content_task !== true) continue; // exempt, mirrors the ONB validator
    const invariant = bundle?.rationale?.invariant;
    if (
      invariant &&
      invariant.ok === false &&
      typeof invariant.reason === 'string' &&
      invariant.reason.startsWith('below-min')
    ) {
      belowMinCount++;
    }
  }

  result.blendInvariantBelowMinCount = belowMinCount;
  if (belowMinCount === 0) return; // at-or-above-min → zero alerts

  result.blendInvariantRegressionFlagged = true;

  // Cooldown: reuse the same lane's cooldown so this and the zero-bundle
  // check above never double-fire within one window.
  let recentAlert = 0;
  try {
    recentAlert =
      queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM events
          WHERE type = ? AND ${sqlTime('created_at')} >= datetime('now', ?)`,
        [EVT_BLEND_REGRESSION, `-${BLEND_REGRESSION_COOLDOWN_HOURS} hours`],
      )?.n ?? 0;
  } catch {
    recentAlert = 0;
  }
  if (recentAlert > 0) return; // already alerted within the cooldown

  const message =
    `[BOARD-HYGIENE] PERSONA-BLEND INVARIANT REGRESSION: ${belowMinCount} CONFIRMED content-task bundle(s) ` +
    `in the last ${BLEND_REGRESSION_WINDOW_DAYS}d still report below-min on the min-2/max-4 persona-count ` +
    `invariant (validate_blend_invariant, ONB persona_blend.py, A-U6) — the blend is engaging FEWER than 2 ` +
    `named roles after operator confirmation. Investigate audience/topic match quality.`;
  notifySystem(message, { agent: 'board-hygiene', action: 'blend_invariant_regression' });
  try {
    run(
      `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, NULL, ?, ?)`,
      [uuidv4(), EVT_BLEND_REGRESSION, message, timeNow()],
    );
  } catch { /* audit best-effort */ }
}

// ── Rule 8: winner-harvest card surfacing (A-U11 CC-repo half) ──────────────
//
// ONB's `shared-utils/winner_harvest.py` proposes a client-local, on-disk
// approval card (`<workspace>/<client_id>/routing/harvest-cards.json`,
// `status: 'pending_approval'`) for every build clearing Quality Control at
// >= 9.0 — but nothing in production ever flips it to approved (the ONB
// module docstring names the CC-repo half as OWED). This Rule is the
// SURFACING half of that owed leg: for every pending_approval card in THIS
// box's own client-scoped ledger, raise EXACTLY ONE operator-approval board
// signal on the `events` lane — event-ledger dedupe, the SAME idempotence
// pattern every other Rule in this file uses (a card already surfaced on a
// prior run is never counted or alerted again).
//
// This Rule NEVER approves anything — it only reads pending cards and writes
// a surfacing event. The auto-approve guard (A-U11 CC-half criterion (g)) is
// proven behaviorally in tests/unit/winner-harvest-approve-roundtrip.test.ts:
// a card seeded pending_approval stays pending_approval across repeated
// sweeps of this Rule. The only function anywhere in this codebase that may
// set a card's status to 'approved' is `approveHarvestCard`
// (src/lib/winner-harvest.ts), called exclusively from
// `POST /api/harvest-cards/[id]/approve` — a deliberate, separate operator
// action.
//
// task_id is left NULL on these events (harvest cards are not CC `tasks`
// rows — they come from an external, ONB-side ledger, and `events.task_id`
// carries a real FK to `tasks(id)` with `foreign_keys = ON`). The dedupe key
// instead lives in `message` as `<client_id>::<card_id>` — `card_id` is
// already derived from a sha256 of the identity tuple INCLUDING client_id
// (winner_harvest.py::candidate_id), so this is collision-safe on its own;
// the explicit client_id prefix is defense-in-depth, never load-bearing.
const EVT_WINNER_HARVEST_CARD_SURFACED = 'winner_harvest_card_surfaced';

function processWinnerHarvestSweep(result: BoardHygieneResult): void {
  let workspaceBase: string;
  let clientId: string | null;
  try {
    workspaceBase = resolveWorkspaceBase();
    clientId = resolveHarvestClientId();
  } catch {
    return; // resolution must never crash the hygiene job
  }
  if (!workspaceBase || !clientId) return; // unbranded box / no HOME — nothing to sweep

  let pending: ReturnType<typeof listPendingHarvestCards>;
  try {
    pending = listPendingHarvestCards(workspaceBase, clientId);
  } catch {
    return; // a corrupt/unreadable ledger must never crash the hygiene job
  }

  for (const card of pending) {
    const dedupeKey = `${clientId}::${card.card_id}`;
    let alreadySurfaced = 0;
    try {
      alreadySurfaced =
        queryOne<{ n: number }>(
          `SELECT COUNT(*) AS n FROM events WHERE type = ? AND message = ?`,
          [EVT_WINNER_HARVEST_CARD_SURFACED, dedupeKey],
        )?.n ?? 0;
    } catch {
      alreadySurfaced = 0;
    }
    if (alreadySurfaced > 0) continue; // already surfaced — idempotent, never a second card

    result.winnerHarvestCardsSurfaced++;
    result.winnerHarvestCardsSurfacedIds.push(card.card_id);
    try {
      run(
        `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, NULL, ?, ?)`,
        [uuidv4(), EVT_WINNER_HARVEST_CARD_SURFACED, dedupeKey, timeNow()],
      );
    } catch { /* audit best-effort, mirrors every other Rule in this file */ }
  }
}

// ── Entry point ──────────────────────────────────────────────────────────────

export async function runBoardHygiene(): Promise<BoardHygieneResult> {
  const ranAt = timeNow();

  if (process.env.DISABLE_BOARD_HYGIENE === '1' || process.env.DISABLE_BOARD_HYGIENE === 'true') {
    return emptyResult(ranAt, 'DISABLE_BOARD_HYGIENE env is set');
  }

  const result = emptyResult(ranAt);

  if (!(process.env.DISABLE_BOARD_HYGIENE_BLOCKED === '1')) {
    await processBlockedLane(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_REVIEW === '1')) {
    await processReviewLane(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_DONE === '1')) {
    processDoneLane(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_STALE === '1')) {
    processStaleBacklogLane(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_TRIAD === '1')) {
    processTriadStallLane(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_ENGINE_OWNED === '1')) {
    await processEngineOwnedLane(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_BLEND_REGRESSION === '1')) {
    processBlendRegressionCheck(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_BLEND_INVARIANT === '1')) {
    processBlendInvariantRegressionCheck(result);
  }
  if (!(process.env.DISABLE_BOARD_HYGIENE_WINNER_HARVEST === '1')) {
    processWinnerHarvestSweep(result);
  }

  return result;
}
