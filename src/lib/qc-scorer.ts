import { resolveOpenClawRuntimeRoot } from '@/lib/openclaw/runtime-root';
import { throwIfJobLeaseLost } from '@/lib/jobs/job-lease';
/**
 * QC Agent Auto-Scorer
 *
 * Scores a completed task against the assigned SOP's success_criteria using a
 * 1–10 rubric. Called automatically when a task transitions to `review` status.
 *
 * Gate: ≥8.5 → auto-approve (mark done); <8.5 → kick back to `backlog`
 * (the task re-enters intake / auto-route from there) with specific gap notes
 * as a task event. NOTE: the kickback target is `backlog`, NOT `in_progress` —
 * the raw status writers below all write `status = 'backlog'` on a QC fail.
 *
 * Per-department QC: the scorer resolves the ITEM'S OWN department QC agent
 * (role_type='qc', workspace_id = task's workspace) and uses that agent's
 * model (if set) and identity in the scoring prompt and event log. This ensures
 * that the Marketing QC Specialist scores marketing tasks, the Sales QC
 * Specialist scores sales tasks, etc. — as defined by the onboarding role
 * library (one QC specialist per department).
 *
 * Scoring paths:
 *   1. LLM-backed (primary): the JUDGE runs on a CLIENT-OWNED provider (QC-08
 *      sovereignty + FIX 14) — the dept QC agent's model or QC_JUDGE_MODEL, on
 *      any provider whose client key resolves here (Ollama Cloud stays first in
 *      priority; OpenRouter, OpenAI, Z.AI, Moonshot, MiniMax, Google, xAI,
 *      Xiaomi, Ollama Local all qualify), called via the owning connector with
 *      the client's own key. The judge is NEVER an operator/shared paid key, and
 *      NEVER the same model that wrote the content (JUDGE != WRITER). No judge
 *      on ANY owned provider → fail CLOSED to (2). Rollback flag:
 *      PRESENTATION_QC_JUDGE_PROFILE=0 restores Ollama-Cloud-only selection.
 *   2. Heuristic fallback (no client judge / judge error): structural checks on the
 *      deliverable meta (description non-empty, SOP assigned, persona assigned,
 *      title non-trivial). Returns a conservative score in [6.0, 8.0].
 *      IMPORTANT: heuristic mode NEVER triggers the auto-reroute loop. Reroutes
 *      are ONLY triggered by a real LLM score below the 8.5 gate. This prevents
 *      keyless installs from spinning every task through 3 reroutes and into
 *      `blocked` (PRD 2.4). The heuristic fallback splits by `heuristicReason`:
 *        - 'no-key'        → keyless install by design: task stays in `review`
 *                            with a "[QC-HEURISTIC] … human review required" event.
 *        - 'provider-down' → a key exists but every LLM call failed (outage/blip):
 *                            task is DEFERRED in `review` with a distinct
 *                            "[QC-DEFERRED-PROVIDER-DOWN]" marker and auto-rescored
 *                            by qc-review-sweep when the provider returns, so a
 *                            provider blip does NOT storm the board into human
 *                            review (Point 6 fix 1).
 *
 * Artifact-aware QC (duck-fix):
 *   When a task has file deliverables, the QC scorer shifts from "did the brief
 *   describe the work completely?" to "did the artifact FULFILL the request?".
 *   A terse brief ("create a picture of a blue duck") is NEVER penalised —
 *   the score is entirely based on whether the artifact exists, is non-empty,
 *   has the right type, and satisfies the stated request.
 *   Missing / zero-byte / wrong-type artifacts fail with a named reason so the
 *   agent knows exactly what to fix.  Text-only tasks (no deliverables) use the
 *   existing brief-completeness path unchanged.
 *
 * The QC event is always written to the `events` table regardless of pass/fail
 * so the board + agent can see the reasoning.
 *
 * Auto-approval is BEST-EFFORT: any scoring error → leave the task in review
 * (human decides) and log a warning. Never crashes the PATCH route.
 */

import { requirePersonaConformanceForCompletion, currentExecutionDeliverables } from '@/lib/persona-conformance';
import { requiredSectionsOf } from '@/lib/execution-load-evidence';
import { latestExecution, supersedeStaleDeliverables } from '@/lib/execution-attempts';
import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, statSync, openSync, readSync, closeSync, readdirSync } from 'fs';
import * as path from 'path';
import { resolvePresentationRunRoots } from '@/lib/presentation-run-roots';
// TCC-safe accessors for the ARTIFACT tree (PROJECTS_PATH, default
// ~/Documents/Shared — a macOS TCC-protected dir where a raw open()/opendir()
// blocks the qc-review-sweep event loop forever). Session reads under
// ~/.openclaw are NOT protected and keep the direct fs.* calls above.
import { safeReadFileUtf8, safeReadFileBuffer, safeReaddirNames, safeStatSync } from '@/lib/fs/safe-fs';
import { queryOne, queryAll, run, sqlTime } from '@/lib/db';
import { v4 as uuidv4 } from 'uuid';
import { broadcast } from '@/lib/events';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { TRIO_ROLE_ALIASES } from '@/lib/db/migrations';
import { getMissionControlUrl } from '@/lib/config';
import { missionControlAuthHeaders } from '@/lib/mc-auth';
import { autoRouteTask } from '@/lib/routing/auto-route';
import { notifyOwner, notifySystem, resolveWorkspaceBase } from '@/lib/notify';
import { QC_MAX_REROUTES } from '@/lib/qc-cap';
import { notifyOwnerDone } from '@/lib/owner-reports';
import { openOwnerQuestion, pushOwnerQuestion } from '@/lib/owner-questions';
import { transition, TransitionError, type LifecycleState } from '@/lib/task-lifecycle';
import { requiresRegisteredCertificate, requiresRegisteredProof } from '@/lib/presentations-cert-gate';
import { bootstrapProofForPass } from '@/lib/presentation-proof-registry';
import { recordBlockEvent } from '@/lib/block-events';
import { stopCardPermanently } from '@/lib/stop-card';
import { assertNoFixtureEnvInProduction, assertNoFixtureDerivedServerWrite } from '@/lib/fixture-guard';
import { EVIDENCE_DELIVERABLE_TYPES, isUsableUrl, collectCompletionEvidence, isBundleDeliverablePath, verifyPresentationBundleDeliverable, bundleReverifyEnabled } from '@/lib/completion-evidence';
import { getProvider } from '@/lib/model-providers';
import { listModels } from '@/lib/model-registry';
import {
  getOllamaCloudChatEndpoint,
} from '@/lib/model-providers/ollama-cloud';
import { resolveProviderApiKey } from '@/lib/provider-key-detection';
import { resolveBoxDefaultModelChain } from '@/lib/runtime-model';
import { successorModelId } from '@/lib/retired-models';
import type { ChatCompletionResponse } from '@/lib/model-providers/types';
import type { Task } from '@/lib/types';

// ---------------------------------------------------------------------------
// MR-02: broadcast helper — re-fetches the task row and fans out SSE so the
// board card moves immediately after every raw status write.  Best-effort;
// never throws, never blocks the score-return path.
// ---------------------------------------------------------------------------

function broadcastQCUpdate(taskId: string): void {
  try {
    const updated = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (updated) {
      broadcast({ type: 'task_updated', payload: updated });
    }
  } catch {
    // SSE is best-effort — a broadcast failure must not crash the scorer.
  }
}

// TICKET 5b (L-17): every transition() call site below that reroutes a QC
// verdict already writes its own `qc_review`/`task_status_changed` event
// BEFORE attempting the status move (see the unconditional write at the top
// of each scoring branch), then swallows any non-CAS_CONFLICT TransitionError
// to a console.warn only. A CAS_CONFLICT is a normal race (another advancer
// already moved the task) and is correctly silent; anything else means the
// verdict event now claims a move that never landed, with nothing queryable
// to say so. Write a `status_apply_failed` event so this divergence between
// "what the event log says happened" and "what tasks.status actually is" is
// visible instead of only a process-log warning.
export function recordStatusApplyFailure(
  taskId: string,
  attemptedTo: string,
  txErr: unknown,
): void {
  try {
    const code = txErr instanceof TransitionError ? txErr.code : 'UNKNOWN';
    const message = txErr instanceof Error ? txErr.message : String(txErr);
    run(
      `INSERT INTO events (id, type, task_id, message, created_at)
       VALUES (?, 'status_apply_failed', ?, ?, ?)`,
      [
        uuidv4(),
        taskId,
        `[status_apply_failed] qc-scorer attempted to move task to '${attemptedTo}' but the ` +
          `transition failed (code=${code}): ${message}. The verdict event above may not reflect ` +
          `the task's actual current status.`,
        new Date().toISOString(),
      ],
    );
  } catch (writeErr) {
    // Last resort — the visibility write itself failed; still never throw
    // out of a QC-scoring catch block.
    console.error(`[QCScorer] status_apply_failed write failed for task ${taskId}:`, writeErr);
  }
}

// ---------------------------------------------------------------------------
// LOOP-FIX-20260827 — shared "stop rescoring, escalate to a human" primitive.
//
// INCIDENT: task 9102529d sat in `review` while qc-review-sweep rescored it
// every ~10 min for 8h44m, producing 11+ IDENTICAL results (2.8/10, passed=0)
// because its verdict was [QC-UNROUTEABLE] ("Human review required") — a
// terminal signal the old code only logged, never acted on. Separately,
// intake-advance-sweep's QC-reroute-cap escalation ([CAP] "... held for
// operator review") was PROSE-ONLY: it wrote an event and called
// notifySystem(), but never actually changed task.status, so the task rotted
// in its lane with zero blocked_* fields and no task_block_events row.
//
// Both are the SAME defect: a code path DECIDES a task needs a human and says
// so in text, but never calls the state machine. blockTaskForQC() is the ONE
// place that turns "a human must look at this" into the real `blocked` state
// (status flip via transition(), block_* columns, a task_block_events audit
// row, and the actual notice — notifyOwner() for OWNER audience, a
// qc_escalation event for SYSTEM audience). Every caller that decides a task
// is stuck — the QC-reroute cap, an un-reroutable QC verdict, the QC
// identical-result loop detector, and the intake-advance cap — routes through
// THIS function so there is exactly one implementation of "block + notify",
// never a second prose-only copy of it.
// ---------------------------------------------------------------------------

/**
 * Regexes that identify a block cause as a SYSTEM problem (something the
 * OWNER cannot act on — wrong SOP, missing builder, model misbind, routing —
 * needs an operator/orchestrator) as opposed to an OWNER problem (needs owner
 * approval or owner-supplied data). Shared by every blockTaskForQC() caller so
 * the OWNER/SYSTEM split is classified identically everywhere instead of each
 * call site re-implementing its own copy of this list.
 */
export const QC_BLOCK_SYSTEM_SIGNALS: RegExp[] = [
  /no\s+sop\s+assign/,
  /no\s+criteria/,
  /missing\s+builder/,
  /wrong\s+sop/,
  /model\s+misbind/,
  /mismatched\s+rubric/,
  /wrong\s+department/,
  /schema\s+error/,
  /config\s+error/,
  /routing\s+error/,
  /rubric\s+mismatch/,
  /\bno-criteria\b/,
  /cannot\s+evaluate/,
  /cannot\s+auto-score/,
];

/** Classify a block's audience from its gap/reason text using the shared signal list. */
export function classifyQCBlockAudience(gapsAndReason: string[], forceSystem = false): 'OWNER' | 'SYSTEM' {
  if (forceSystem) return 'SYSTEM';
  const text = gapsAndReason.join(' ').toLowerCase();
  return QC_BLOCK_SYSTEM_SIGNALS.some((p) => p.test(text)) ? 'SYSTEM' : 'OWNER';
}

// ---------------------------------------------------------------------------
// QC-CAP-ALERT-20260922 — the retry cap STOPS, and it says so out loud.
//
// INCIDENT (live client box, 2026-09-22): a card sat `blocked` carrying
// `block_reason = "Failed QC 3x, last score 9.0/10"`. 9.0 is ABOVE the 8.5
// pass bar — the card failed on a mandatory gap, not on its score — and the
// only way anyone learned about it was by reading the database. Two separate
// defects:
//
//   1. The block_reason named the SCORE, which had passed, and never named the
//      GAP, which had not. Read on the board it is nonsense.
//   2. The owner notice that blockTaskForQC() does send is generic ("a task is
//      BLOCKED and needs your attention") — no attempt count, no cap, no
//      threshold, and no statement that retrying has STOPPED.
//
// So the cap now produces a purpose-built alert: what stopped, how many times
// it tried, what the score was, what the bar is, and the actual gap. Sent ONCE
// per landed at-cap block through the sender the OWNER branch already uses
// (notifyOwner → resolveOwnerChatId → the gateway), marked durably on the card
// so neither a restart nor a repeated sweep tick can re-send it.
// ---------------------------------------------------------------------------

export interface QCCapAlert {
  /** This pass's attempt number (already incremented). */
  attempts: number;
  /** The cap it hit — QC_MAX_REROUTES unless a caller overrides it. */
  cap: number;
  score: number;
  gaps: string[];
  reason: string;
  /** Injected so tests never reach a phone. Defaults to notifyOwner. */
  send?: (message: string) => boolean;
}

/**
 * How a FAILING verdict's score stands against the pass bar, said honestly.
 *
 * The board event for a re-routed card formatted this as
 * `score X/10 < ${QC_PASS_THRESHOLD}` UNCONDITIONALLY, so a card that scored
 * 9.0 and failed on a mandatory gap published "9.0/10 < 8.5" — a false
 * comparison, and (with no stored verdict reason) the only line a human ever
 * saw. A score can be at or above the bar and still fail: persona conformance,
 * comms conformance and the artifact gates all turn a PASS into a FAIL without
 * touching the number. Every site that states the score of a failing verdict
 * uses this, so none of them can drift back into asserting `<` about a number
 * that is not.
 */
export function qcScoreVerdictClause(score: number): string {
  return score >= QC_PASS_THRESHOLD
    ? `score ${score.toFixed(1)}/10 PASSED the ${QC_PASS_THRESHOLD} bar — a mandatory gap failed it`
    : `score ${score.toFixed(1)}/10 < ${QC_PASS_THRESHOLD}`;
}

// ---------------------------------------------------------------------------
// QC-REWORK-REUSE-20260922 — a re-route asks for the GAPS, not the whole job.
//
// The kickback appends the gap list to the description and re-dispatches, and
// the agent reads that as "do it again". In the observed case a bookkeeping gap
// sent an agent back to regenerate 21 days of content that was already on disk
// and already acceptable. Nothing told it otherwise.
//
// So the note now NAMES the files the last attempt left that still exist, and
// says to re-register them rather than produce them again. That needs no new
// agent-facing API: registering a deliverable always INSERTs a fresh row and
// `linkDeliverableToExecution` attributes it to the CURRENT execution, so
// POSTing the same path again is exactly how an attempt takes ownership of a
// file it did not regenerate.
//
// ponytail: this is instruction only — nothing enforces that the agent obeys
// it. Enforcing partial rework means the gate knowing which gap maps to which
// file, which is a redesign, not this fix.
// ---------------------------------------------------------------------------

/** Files the last attempt left that are still on disk, as a rework instruction. */
export function reuseInstruction(taskId: string, deliverablesFn = liveDeliverablesForTask): string {
  const live = deliverablesFn(taskId);
  if (live.length === 0) return '';
  const named = live.map((d) => d.path).join(', ');
  return `\n\nAlready delivered and STILL VALID — do NOT regenerate: ${named}. `
    + `Re-register each one for this attempt (POST /api/tasks/${taskId}/deliverables with the same path) `
    + `so it counts as this attempt's output. Produce ONLY what the gaps above name.`;
}

/** The current attempt's registered deliverables whose files still exist. */
function liveDeliverablesForTask(taskId: string): { path: string }[] {
  try {
    const execution = latestExecution(taskId);
    if (!execution) return [];
    return currentExecutionDeliverables(taskId, execution.id)
      .filter((d) => typeof d.path === 'string' && d.path.trim() !== '')
      // A url/link deliverable has no local file to check; a file/artifact does,
      // and naming one that has since been deleted would send the agent looking
      // for something that is not there.
      .filter((d) => (d.deliverable_type === 'file' || d.deliverable_type === 'artifact')
        ? existsSync(d.path)
        : true)
      .map((d) => ({ path: d.path }));
  } catch {
    // Never let a rework HINT fail a re-route. No list is simply the old note.
    return [];
  }
}

/** Every gap a verdict named, for a one-line summary. Falls back to the reason. */
export function qcGapSummary(gaps: string[], reason: string): string {
  const named = gaps.filter((g) => g && g.trim() !== '');
  return named.length > 0 ? named.join('; ') : reason;
}

/** The one gap a one-line summary can carry. Falls back to the verdict reason. */
function primaryGap(gaps: string[], reason: string): string {
  return gaps.find((g) => g && g.trim() !== '')?.trim() ?? reason;
}

/**
 * `block_reason` for a card that stopped at the cap.
 *
 * Names the gap, not just the score — and when the score is at or above the
 * pass bar, says so explicitly, because "Failed QC 5x, last score 9.0/10" on a
 * board with an 8.5 bar reads as a bug in the scorer rather than a real
 * mandatory gap.
 */
export function qcCapBlockReason(p: { attempts: number; score: number; gaps: string[]; reason: string }): string {
  return `Failed QC ${p.attempts}x — stopped retrying. ${qcScoreVerdictClause(p.score)}: ${primaryGap(p.gaps, p.reason)}`;
}

/**
 * The owner-facing alert for a card that has stopped retrying.
 *
 * PURE — builds text, sends nothing — so the wording is testable without a
 * sender. Every element the operator asked for is load-bearing: the title, the
 * attempt count against the cap, the last score against the threshold, and the
 * gap that actually failed it.
 */
export function qcCapAlertMessage(p: { taskTitle: string } & Omit<QCCapAlert, 'send'>): string {
  const gapList = p.gaps.filter((g) => g && g.trim() !== '');
  const scoreLine = p.score >= QC_PASS_THRESHOLD
    ? `Its last QC score was ${p.score.toFixed(1)}/10, which PASSES the ${QC_PASS_THRESHOLD}/10 bar. The score is not what failed it — it was blocked on a requirement QC treats as mandatory:`
    : `Its last QC score was ${p.score.toFixed(1)}/10, under the ${QC_PASS_THRESHOLD}/10 pass bar. What failed it:`;
  return [
    `\u26d4 "${p.taskTitle}" has STOPPED retrying after ${p.attempts} failed QC attempts (limit ${p.cap}).`,
    '',
    scoreLine,
    ...(gapList.length > 0 ? gapList.map((g) => `\u2022 ${g}`) : [`\u2022 ${p.reason}`]),
    '',
    'Nothing further will run on this card until you act. Reply here to unblock it, reassign it, or tell me to drop the requirement.',
  ].join('\n');
}

/**
 * The recommendation the store attaches to the QC-stop notice (E4 / A12).
 *
 * The store refuses a blank recommendation, and every question must tell the
 * client what the house advises. The house advice for a QC stop is always the
 * same: let the work go back for one more try rather than ship it wrong.
 */
export function capAlertRecommendation(taskTitle: string): string {
  const t = (taskTitle ?? '').trim().slice(0, 80);
  return t
    ? `I recommend: let "${t}" go back for one more quality pass. Reply YES and I will restart it right away.`
    : 'I recommend: let the work go back for one more quality pass. Reply YES and I will restart it right away.';
}

/** The gaps the DURABLE verdict recorded for this card (migration 160).
 *
 * The owner alert quotes what the database will still say tomorrow, not a
 * value that lived only in the process that sent it — so an owner reading the
 * alert and an operator reading `task_qc_results` see the same reason. Null
 * when the row is missing or predates the column, in which case the caller
 * falls back to the verdict in hand: the persist is best-effort and an alert
 * must never lose its gaps to a failed INSERT. */
export function storedVerdictGaps(taskId: string): string[] | null {
  try {
    const row = queryOne<{ gaps: string | null }>(
      'SELECT gaps FROM task_qc_results WHERE task_id = ? ORDER BY scored_at DESC, rowid DESC LIMIT 1',
      [taskId],
    );
    if (!row?.gaps) return null;
    const parsed: unknown = JSON.parse(row.gaps);
    if (!Array.isArray(parsed)) return null;
    const named = parsed.map((g) => String(g)).filter((g) => g.trim() !== '');
    return named.length > 0 ? named : null;
  } catch {
    return null;
  }
}

/**
 * Has this card already been alerted for this attempt count?
 *
 * The marker is `tasks.qc_cap_alert_attempts` (migration 159) — the attempt
 * number of the last cap alert SENT. A re-block at the same attempt count is
 * silent; a card that is resumed and fails again arrives with a HIGHER attempt
 * count (unblocking clears the block_* columns but never resets
 * qc_reroute_attempts) and so earns exactly one more alert.
 *
 * Fail-OPEN on a read error: a pre-migration DB, or an unreadable column, must
 * lose the marker rather than the alert. A duplicate notice is recoverable; a
 * card that stops working and tells nobody is the defect this closes.
 */
function capAlertAlreadySent(taskId: string, attempts: number): boolean {
  try {
    const row = queryOne<{ qc_cap_alert_attempts: number | null }>(
      'SELECT qc_cap_alert_attempts FROM tasks WHERE id = ?', [taskId],
    );
    return (row?.qc_cap_alert_attempts ?? 0) >= attempts;
  } catch {
    return false;
  }
}

/** Stamp the marker and write the audit row. Best-effort — never fails a block. */
function recordCapAlert(taskId: string, attempts: number, message: string, delivered: boolean): void {
  try {
    run('UPDATE tasks SET qc_cap_alert_attempts = ? WHERE id = ?', [attempts, taskId]);
  } catch (err) {
    // Marker lost: the alert may repeat on a later at-cap block. Still better
    // than suppressing it, and the event below keeps the audit trail intact.
    console.warn(`[blockTaskForQC] cap-alert marker write failed for ${taskId} (non-fatal):`, (err as Error).message);
  }
  try {
    run(
      `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
      [uuidv4(), 'qc_cap_alert', taskId,
        `[QC-CAP-ALERT] attempt ${attempts} — owner alert ${delivered ? 'sent' : 'NOT delivered'}: ${message}`,
        new Date().toISOString()],
    );
  } catch (err) {
    console.warn(`[blockTaskForQC] cap-alert audit event failed for ${taskId} (non-fatal):`, (err as Error).message);
  }
}

export interface BlockTaskForQCParams {
  taskId: string;
  taskTitle: string;
  taskDescription: string | null;
  /** Status the task is expected to be in right now (transition() CAS guard). */
  fromStatus: LifecycleState;
  actor: string;
  /** Value to persist into qc_reroute_attempts. `null` leaves the column untouched. */
  attempts: number | null;
  gaps: string[];
  /** block_needs / ask (caller-composed; capped to 500 chars for `ask`, matching UpdateTaskSchema.ask). */
  needs: string;
  audience: 'OWNER' | 'SYSTEM';
  /** Short machine/human block_reason column value. */
  blockReason: string;
  /**
   * Full human-readable audit note for the transition reason and description.
   * Defaults to blockReason when the caller has no richer context.
   */
  auditNote?: string;
  /** Board-timeline `task_status_changed` event text. */
  timelineEventMessage: string;
  /** SYSTEM audience: qc_escalation event text (defaults to timelineEventMessage). */
  escalationMessage?: string;
  /** OWNER audience: notifyOwner() text (defaults to timelineEventMessage). */
  ownerNotifyMessage?: string;
  /** OWNER audience: optional CEO-attributed qc_review event retained by the QC cap path. */
  ownerReviewEventMessage?: string;
  /**
   * Set ONLY by the at-cap callers (this block is the END of retrying, not one
   * more attempt). Replaces the generic owner notice with the cap alert, sent
   * at most once per attempt count per card. Absent for every other block —
   * an un-reroutable verdict or a loop-detector block is not a cap stop.
   */
  capAlert?: QCCapAlert;
}

/**
 * Transition a task to `blocked` with full structured metadata (block_reason,
 * block_gaps, block_needs, block_audience, blocked_on_human, ask), a
 * task_block_events audit row, and the actual human notice — ALL atomically
 * via transition()'s extraColumns, exactly as the pre-existing QC-cap path did
 * (this function is that path, extracted so it has exactly one implementation).
 *
 * Returns false (never throws) when the transition is refused by a CAS
 * conflict (task already left `fromStatus`) or a transition error — in either
 * case NOTHING is recorded, so a lost race can never produce a block event for
 * a block that never landed.
 */
export async function blockTaskForQC(p: BlockTaskForQCParams): Promise<boolean> {
  const now = new Date().toISOString();
  // NO-SILENT-STOP: the plain-English sentence a non-technical owner reads.
  // `blockReason` stays the machine string the board and the audit trail use
  // ("Failed QC 3x, last score 4.2/10"); this is the same fact said in words,
  // and it is what stopCardPermanently() sends.
  const plainReason =
    `This work did not pass our quality check${p.attempts !== null ? ` after ${p.attempts} attempt(s)` : ''}` +
    `, so it has stopped rather than go out wrong.` +
    (p.gaps.length > 0 ? ` What was wrong: ${p.gaps.slice(0, 3).join('; ')}.` : '');
  const blockedOnHuman = p.audience === 'SYSTEM' ? 'operator' : 'owner';
  const ask = p.needs.slice(0, 500);
  const blockGapsJson = JSON.stringify(p.gaps);
  const auditNote = p.auditNote ?? p.blockReason;
  const blockDesc = p.taskDescription && p.taskDescription !== ''
    ? `${p.taskDescription}\n\n${auditNote}`
    : auditNote;

  const extraColumns: Record<string, string | number | null> = {
    description: blockDesc,
    block_reason: p.blockReason,
    block_gaps: blockGapsJson,
    block_needs: p.needs,
    block_audience: p.audience,
    blocked_on_human: blockedOnHuman,
    ask,
  };
  if (p.attempts !== null) {
    extraColumns.qc_reroute_attempts = p.attempts;
  }

  try {
    // Same self-inflicted bump the re-route paths already guard against: this
    // write appends QC's own audit note to `description`, which fires the
    // migration-132 `tasks_persona_input_revision` trigger. On the live box
    // every blocked card sat exactly one revision ahead of its bundle, so the
    // moment it was re-scored it failed `persona_input_changed` — a card
    // blocked by QC could never be recovered by re-scoring it.
    await withoutSelfInflictedPersonaBump(p.taskId, () => transition(p.taskId, 'blocked', {
      actor: p.actor,
      reason: auditNote,
      expectedFrom: p.fromStatus,
      extraColumns,
    }));
  } catch (txErr) {
    if (!(txErr instanceof TransitionError && txErr.code === 'CAS_CONFLICT')) {
      console.warn(`[blockTaskForQC] transition failed for ${p.taskId}:`, (txErr as Error).message);
      recordStatusApplyFailure(p.taskId, 'blocked', txErr);
    }
    return false;
  }

  // MR-30: snapshot block metadata for the block-history audit trail.
  recordBlockEvent({
    taskId: p.taskId,
    blockReason: p.blockReason,
    blockGaps: blockGapsJson,
    blockNeeds: p.needs,
    blockAudience: p.audience,
    blockedOnHuman,
    ask,
    actor: p.actor,
  });

  run(
    `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
    [uuidv4(), 'task_status_changed', p.taskId, p.timelineEventMessage, now],
  );

  if (p.audience === 'SYSTEM') {
    // SYSTEM block: escalate to master orchestrator via event. Never notify
    // the owner — this is an internal system gap the owner cannot act on.
    let ceoAgentId: string | null = null;
    try {
      const row = queryOne<{ id: string }>(
        `SELECT id FROM agents WHERE is_master = 1
         AND (workspace_id = 'master-orchestrator' OR workspace_id = 'ceo')
         LIMIT 1`,
        [],
      );
      ceoAgentId = row?.id ?? null;
    } catch { /* no CEO agent — still visible via task event */ }

    run(
      `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidv4(), 'qc_escalation', ceoAgentId, p.taskId, p.escalationMessage ?? p.timelineEventMessage, now],
    );
    // NO-SILENT-STOP — DELIBERATELY NOT a second send here. The SYSTEM lane
    // already has exactly one owner of its operator notification: FIX 21's
    // rate-limited notifySystem() in the QC cap path (see
    // admitSystemBlockNotify — it coalesces repeat blocks of the same card
    // inside a cooldown window, which is what stopped the operator furnace).
    // Routing this branch through the chokepoint as well produced TWO operator
    // pages per SYSTEM block, which is a different defect, not a fix. The
    // OWNER branch below is the one that had no reliable sender, and that is
    // the one the chokepoint now owns.
  } else {
    // OWNER block: preserve the QC cap path's CEO-authored Live Feed event,
    // then fire Telegram immediately (trust-engine's blocked_notice_sent_at
    // sweep is the periodic backstop; this is the real-time notice).
    if (p.ownerReviewEventMessage) {
      let ceoAgentId: string | null = null;
      try {
        const row = queryOne<{ id: string }>(
          `SELECT id FROM agents WHERE is_master = 1
           AND (workspace_id = 'master-orchestrator' OR workspace_id = 'ceo')
           LIMIT 1`,
          [],
        );
        ceoAgentId = row?.id ?? null;
      } catch { /* no CEO agent — still visible via task event */ }

      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), 'qc_review', ceoAgentId, p.taskId, p.ownerReviewEventMessage, now],
      );
    }

    // NO-SILENT-STOP x QC-CAP-ALERT-20260922 — ONE sender per block, never two.
    //
    // v7.6.57 gave an AT-CAP block a purpose-built alert (attempts, cap, score,
    // threshold, gap) with its own durable per-(task, attempt) dedupe in
    // `recordCapAlert`. That path is already exactly-once and already says why
    // the card stopped, so routing it through the chokepoint as well would send
    // the owner two messages for one stop — the opposite of the point.
    //
    // So: an at-cap block keeps ITS sender, unchanged. Every OTHER owner-facing
    // block — the ones that used to fire a bare notifyOwner() with no claim and
    // no idempotency at all — goes through stopCardPermanently(), which stamps
    // blocked_notice_sent_at so a re-scored card, a restart mid-send, or two
    // concurrent scorers collapse to ONE message.
    //
    // applyBlock:false in both readings — the transition above already landed,
    // with the description write and persona-revision restore this path owns.
    const capAlert = p.capAlert;
    if (capAlert) {
      if (capAlertAlreadySent(p.taskId, capAlert.attempts)) {
        console.log(`[blockTaskForQC] cap alert for ${p.taskId} already sent at attempt ${capAlert.attempts} — not re-sending`);
      } else {
        const message = qcCapAlertMessage({
          taskTitle: p.taskTitle,
          ...capAlert,
          gaps: storedVerdictGaps(p.taskId) ?? capAlert.gaps,
        });
        // E4 / A12: the notice that says "reply here to unblock it" must carry a
        // CODE and have a record behind it. When the caller injected a sender
        // (a test), send exactly as before — no DB question is opened for a
        // fixture. Otherwise the message goes through the question store, which
        // owns the one push, the code, E3's fan-out and the 24-hour reminder
        // policy; the store's message IS the notice, so nothing is sent twice.
        let delivered = false;
        if (capAlert.send) {
          try { delivered = capAlert.send(message); } catch { delivered = false; }
        } else {
          const notice = openOwnerQuestion({
            taskId: p.taskId,
            kind: 'owner_block',
            question: message,
            recommendation: capAlertRecommendation(p.taskTitle),
          });
          delivered = notice.ok && pushOwnerQuestion(notice.row.id).status === 'pushed';
        }
        // Stamped on an UNDELIVERED alert too: the store already escalates an
        // undeliverable owner message to the operator lane, so retrying it on
        // the next at-cap block would only repeat a failure already reported.
        recordCapAlert(p.taskId, capAlert.attempts, message, delivered);
      }
    } else {
      await stopCardPermanently({
        taskId: p.taskId,
        source: p.actor,
        reason: plainReason,
        needs: p.needs,
        audience: 'OWNER',
        gaps: p.gaps,
        retriesExhausted: p.attempts !== null,
        machineDetail: p.ownerNotifyMessage ?? p.timelineEventMessage,
        applyBlock: false,
      });
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// FIX 42 — ONE shared "reroute-or-block at the QC cap" primitive.
//
// The scorer's fail path makes two KINDS of stop decision, and they must never
// disagree:
//   1. A sub-cap FAIL returns the task to `backlog` (attempt counter
//      incremented) so the executor re-runs it.
//   2. A FAIL at/over the cap (attempts >= QC_MAX_REROUTES) blocks the task —
//      through blockTaskForQC() with the scorer's OWN classified audience —
//      because re-routing a capped task is how a 4th "3/3" reroute happened.
//
// Every instant-fail path (all-deliverables-missing, AF-I14) must make the
// SAME decision as the ordinary llm-fail cap branch, so this helper is the ONE
// place that increments-then-decides. blockTaskForQC() stays the ONE place
// that turns an at-cap verdict into the real `blocked` state (status flip,
// block_* columns, task_block_events row, exactly one escalation or owner
// notify) — this helper never builds a second copy of that.
// ---------------------------------------------------------------------------
export type QCRerouteOutcome = 'rerouted' | 'blocked' | 'lost-race';

export interface RerouteOrBlockParams {
  taskId: string;
  taskTitle: string;
  taskDescription: string | null;
  /** This pass's attempt number (already incremented by the caller). */
  attempts: number;
  cap: number;
  score: number;
  reason: string;
  gaps: string[];
  /** Full description-persisted kickback note, e.g. `[QC-FAIL] Score 2.0/10 (attempt 2/5). …`. */
  kickbackNote: string;
  /** Cap-alert sender. Injected so tests never reach a phone; defaults to notifyOwner. */
  send?: (message: string) => boolean;
}

/**
 * Decide the FAIL outcome for a task on its `attempts`-th pass (already
 * incremented):
 *   - attempts < cap  → reroute review → backlog atomically (description +
 *     qc_reroute_attempts via transition()'s extraColumns); returns
 *     'rerouted'.
 *   - attempts >= cap → block via blockTaskForQC() with the scorer's
 *     OWNER/SYSTEM classification of gaps+reason; returns 'blocked'.
 *   - CAS/transition failure → nothing recorded but the caller's audit event;
 *     returns 'lost-race' (task already left review, or the move failed — a
 *     verdict must never claim a move that did not land).
 * Never throws. The qc_review verdict event stays the CALLER's to write (each
 * path keeps its own distinctive audit text); the caller composes it from the
 * returned outcome so it states the move the task actually took.
 */
/** A QC kickback note appended to the description is QC's OWN annotation, not a
 * change to the task's persona inputs — but the migration-132
 * `tasks_persona_input_revision` trigger bumps the revision on ANY description
 * write. That self-inflicted bump invalidates the persona bundle the NEXT
 * execution is measured against: on a live box (2026-09-21) the re-route
 * rebuilt the bundle and then failed the re-run for
 * `persona_bundle_revision_mismatch` against a revision the re-route itself had
 * just created. Restore the revision the card carried before the kickback. A
 * REAL input change still bumps it — a new title, audience, persona, or the
 * assignee auto-route picks next — because none of those happen in here.
 * Writing `persona_input_revision` alone fires no trigger. Only a write that
 * actually lands is undone; a lost CAS race restores nothing. */
async function withoutSelfInflictedPersonaBump<T>(taskId: string, write: () => Promise<T>): Promise<T> {
  let before: number | null = null;
  try {
    before = queryOne<{ persona_input_revision: number }>(
      'SELECT persona_input_revision FROM tasks WHERE id = ?', [taskId],
    )?.persona_input_revision ?? null;
  } catch { /* pre-migration DB has no such column — nothing to preserve */ }
  const out = await write();
  if (before !== null) {
    try {
      run('UPDATE tasks SET persona_input_revision = ? WHERE id = ?', [before, taskId]);
    } catch (err) {
      console.warn(`[QCScorer] persona_input_revision restore failed for ${taskId} (non-fatal):`, (err as Error).message);
    }
  }
  return out;
}


/** Retire the deliverable rows of every attempt but the one that just ran.
 *
 * Called on a landed re-route, from BOTH re-route implementations, so the row
 * count of a looping card stays the size of one attempt instead of growing by
 * one attempt per failure. Nothing is deleted (execution-attempts.ts). */
function tidyDeliverablesAfterReroute(taskId: string): void {
  try {
    const execution = latestExecution(taskId);
    if (!execution) return;
    const retired = supersedeStaleDeliverables(taskId, execution.id);
    if (retired > 0) {
      console.log(`[QCScorer] ${taskId}: retired ${retired} deliverable row(s) from earlier attempts (none deleted)`);
    }
  } catch { /* housekeeping must never fail a re-route */ }
}

export async function rerouteOrBlock(p: RerouteOrBlockParams): Promise<QCRerouteOutcome> {
  throwIfJobLeaseLost();
  if (p.attempts >= p.cap) {
    // At/over cap: block with the scorer's classified audience — same
    // construction as the ordinary llm-fail cap branch below.
    const gapsAndReason = [...p.gaps, p.reason];
    const blockAudience = classifyQCBlockAudience(gapsAndReason);
    const blockNeeds = blockAudience === 'SYSTEM'
      ? `System fix required: ${p.gaps.slice(0, 2).join('; ') || p.reason}. Route diagnosis to master orchestrator.`
      : `Owner action required: ${p.gaps.slice(0, 2).join('; ') || p.reason}. Reply here to unblock or reassign.`;
    const landed = await blockTaskForQC({
      taskId: p.taskId,
      taskTitle: p.taskTitle,
      taskDescription: p.taskDescription,
      fromStatus: 'review',
      actor: 'qc-scorer',
      attempts: p.attempts,
      gaps: p.gaps,
      needs: blockNeeds,
      audience: blockAudience,
      blockReason: qcCapBlockReason({ attempts: p.attempts, score: p.score, gaps: p.gaps, reason: p.reason }),
      auditNote: p.kickbackNote,
      capAlert: { attempts: p.attempts, cap: p.cap, score: p.score, gaps: p.gaps, reason: p.reason, send: p.send },
      timelineEventMessage: `[QC-BLOCKED] Task "${p.taskTitle}" blocked after ${p.attempts} QC-fail re-routes (cap: ${p.cap}). Audience: ${blockAudience}. ${blockAudience === 'SYSTEM' ? 'SYSTEM fix needed — escalating to master orchestrator.' : 'Human review required.'}`,
      escalationMessage: `[QC-SYSTEM-BLOCK] "${p.taskTitle}" failed QC ${p.attempts} time(s) due to a SYSTEM issue the executor cannot fix. Score: ${p.score.toFixed(1)}/10. Root cause gaps: ${p.gaps.join('; ')}. Action needed: ${blockNeeds}`,
      ownerNotifyMessage: `⚠️ A task is BLOCKED and needs your attention: "${p.taskTitle}".\nReason: ${p.gaps.length > 0 ? p.gaps.join('; ') : p.reason}\n\nThis task failed QC ${p.attempts} time(s) (score ${p.score.toFixed(1)}/10). Reply here to unblock or reassign.`,
      // OWNER-audience audit signal, separate from the owner notification the
      // shared helper also sends (mirrors the ordinary cap branch).
      ownerReviewEventMessage: `[QC-BLOCKED] "${p.taskTitle}" failed QC ${p.attempts} time(s) and has been blocked. Score: ${p.score.toFixed(1)}/10. Owner attention needed.`,
    });
    if (!landed) {
      console.warn(`[QCScorer] Task "${p.taskTitle}" (${p.taskId}): cap reached but block-transition lost a race (task already left review) — no further action`);
      return 'lost-race';
    }
    if (blockAudience === 'SYSTEM') {
      const sysNotify = admitSystemBlockNotify(p.taskId);
      if (sysNotify.send) {
        try {
          notifySystem(
            `[QC-SYSTEM-BLOCK] "${p.taskTitle}" (${p.taskId}) failed QC ${p.attempts} time(s) due to a SYSTEM issue the executor cannot fix. ` +
              `Score: ${p.score.toFixed(1)}/10. Root cause gaps: ${p.gaps.join('; ')}. ` +
              `Action needed: ${blockNeeds}.${sysNotify.coalescedNote}`,
            { agent: 'qc-scorer', action: 'system_block' },
          );
        } catch (err) {
          // Best-effort: the qc_escalation event above is the durable record.
          console.warn(`[QCScorer] Task "${p.taskTitle}" (${p.taskId}): SYSTEM block notify failed: ${(err as Error).message}`);
        }
      }
    }
    console.warn(`[QCScorer] Task "${p.taskTitle}" (${p.taskId}): BLOCKED after ${p.attempts} QC-fail re-routes — audience: ${blockAudience}`);
    return 'blocked';
  }

  // Sub-cap: reroute review → backlog atomically (description +
  // qc_reroute_attempts land with the status flip via transition()'s
  // extraColumns; the legal-transition guard + CAS run; task_events audit row
  // + task_updated broadcast written by transition() itself). expectedFrom
  // preserves the raw writer's `WHERE status = 'review'` CAS; a lost race is a
  // normal concurrent advance — the caller's verdict event stands alone.
  const rerouteDesc = p.taskDescription && p.taskDescription !== ''
    ? `${p.taskDescription}\n\n${p.kickbackNote}`
    : p.kickbackNote;
  try {
    await withoutSelfInflictedPersonaBump(p.taskId, () => transition(p.taskId, 'backlog', {
      actor: 'qc-scorer',
      reason: p.kickbackNote,
      expectedFrom: 'review',
      extraColumns: {
        description: rerouteDesc,
        qc_reroute_attempts: p.attempts,
      },
    }));
    tidyDeliverablesAfterReroute(p.taskId);
    return 'rerouted';
  } catch (txErr) {
    if (!(txErr instanceof TransitionError && txErr.code === 'CAS_CONFLICT')) {
      console.warn(`[QCScorer] QC reroute transition failed for ${p.taskId}:`, (txErr as Error).message);
      recordStatusApplyFailure(p.taskId, 'backlog', txErr);
    }
    return 'lost-race';
  }
}

// ---------------------------------------------------------------------------
// AF-I14 — KIE.ai image-path guardrail for Presentations department
//
// Mandate: the dept-presentations runtime MUST generate all slide images via
// scripts/kie_generate.py (KIE.ai gpt-image-2 endpoint). Using the native
// image_generate tool (openai-image-gen skill, OpenAI DALL·E endpoint) is:
//   (a) a sovereignty leak — uses the operator's OpenAI key instead of the
//       client's KIE.ai key; and
//   (b) a mandate violation — the dead endpoint /api/v1/image/gpt-image
//       returns HTTP 404 and images are silently absent.
//
// This guardrail reads the exec trace (OpenClaw session .jsonl files) for the
// task and auto-fails the image phase with a named violation gap if:
//   VIOLATION-A: the native `image_generate` tool was called in any message
//   VIOLATION-B: the dead endpoint `/api/v1/image/gpt-image` appears in any
//                exec output, assistant text, or tool result
//   VIOLATION-C: neither `kie_generate.py` nor `createTask` (KIE.ai submit
//                endpoint) appear anywhere in the session trace — images were
//                not generated via the mandated script at all
//
// Session trace lookup order:
//   1. openclaw_sessions table: rows WHERE task_id = taskId, ordered by
//      created_at DESC — pick the most recent openclaw_session_id.
//   2. Filesystem, DETERMINISTIC id first (FIX 44): the assigned agent's
//      session id is a pure function of its name (deterministicQCSessionId:
//      `mission-control-<name-slug>`, identical to what the dispatcher stores),
//      so ~/.openclaw/agents/<agent>/sessions/mission-control-<slug>.jsonl is
//      probed by direct stat — NO directory enumeration at all.
//   3. Filesystem, name-resolved: an agent id (not name) is resolved once via
//      the agents table and the same deterministic file stat is retried.
//   4. LAST RESORT ONLY: a full scan of every candidate sessions directory
//      (readdirSync). This never runs when a deterministic session file exists,
//      so a QC trace on a review card performs zero readdirSync of the agents
//      root (FIX 44 proof condition).
//   5. If no session trace found: skip guardrail (cannot penalise absence of
//      evidence; the deny config already blocks image_generate at the tool
//      layer from this point forward).
//
// Auto-fail result carries scoringPath='llm' so the reroute loop fires and
// the gap notes tell the agent exactly which violation to fix.
// ---------------------------------------------------------------------------

/** Departments where the AF-I14 guardrail ALWAYS applies (legacy hard scope). */
const AF_I14_DEPTS = new Set(['presentations', 'dept-presentations']);

/** Agent IDs that trigger the guardrail (canonical and full form). */
const AF_I14_AGENT_IDS = new Set(['dept-presentations']);

/**
 * Session directory roots to scan for an agent's exec trace.
 *
 * Hole-fix (v4.45.0): the guardrail was hard-scoped to dept-presentations only.
 * Any department that ships an image/deck deliverable must use the mandated
 * KIE.ai pipeline, so every agent session directory under
 * ~/.openclaw/agents/<agentId>/sessions is eligible when the task carries an
 * image/deck deliverable. The presentations dir stays first for backward
 * compatibility.
 *
 * FIX 44: this function is now SPLIT — the two direct roots below are always
 * returned cheaply (pure path joins, no I/O), while the per-QC enumeration of
 * every agent directory (the readdirSync of the agents root) moved to
 * af_i14AllAgentSessionRoots() and is consulted ONLY by the last-resort scan
 * after the deterministic session file check has failed. A QC pass on a review
 * card whose deterministic session file exists therefore never enumerates the
 * agents root at all.
 */
function af_i14SessionRoots(agentId: string | null): string[] {
  let base: string;
  try { base = path.join(resolveOpenClawRuntimeRoot(), 'agents'); } catch { return []; }
  const roots: string[] = [];
  // Most-specific first: the task's own assigned agent (any department).
  if (agentId) roots.push(path.join(base, agentId, 'sessions'));
  // Legacy presentations dir (kept first-class for AF-I14 history).
  roots.push(path.join(base, 'dept-presentations', 'sessions'));
  // De-dup preserving order.
  return Array.from(new Set(roots));
}

/**
 * FIX 44: the LAST-RESORT root list — every agent's sessions dir under
 * ~/.openclaw/agents, so a misattributed task is still caught. This is the
 * ONLY place the agents root is enumerated (readdirSync), and it is reached
 * only when the openclaw_sessions lookup AND the deterministic session file
 * check have both come up empty. Kept as its own function so the eager
 * readdirSync can never run merely by computing the cheap root list above.
 */
function af_i14AllAgentSessionRoots(): string[] {
  let base: string;
  try { base = path.join(resolveOpenClawRuntimeRoot(), 'agents'); } catch { return []; }
  const roots: string[] = [];
  try {
    if (existsSync(base)) {
      for (const entry of readdirSync(base)) {
        const sessDir = path.join(base, entry, 'sessions');
        if (existsSync(sessDir)) roots.push(sessDir);
      }
    }
  } catch { /* ignore — best-effort enumeration */ }
  return roots;
}

/**
 * FIX 44 — the deterministic session id for an agent, a PURE function of the
 * agent name: `mission-control-<name-slug>`. MUST stay byte-identical to
 * deterministicOpenclawSessionId() in task-dispatcher.ts (this module already
 * imports task-dispatcher's sibling constants, and task-dispatcher imports a
 * constant from here, so the pure slug is duplicated rather than cross-imported
 * to avoid adding a new module cycle). The dispatcher / completion webhook /
 * execution-watcher all re-derive this same id, so a QC scorer that stats
 * `<sessions>/<id>.jsonl` resolves the trace with a single stat — no directory
 * enumeration.
 */
function deterministicQCSessionId(agentName: string): string {
  return `mission-control-${agentName.toLowerCase().replace(/\s+/g, '-')}`;
}

/**
 * FIX 44: probe the DETERMINISTIC session file for the assigned agent —
 * `<agentRoot>/<agentName-slug>/sessions/<deterministicQCSessionId>.jsonl` —
 * plus the legacy dept-presentations location. Pure stat calls (existsSync),
 * no readdirSync. Returns the session id when the file exists, else null.
 */
function af_i14DeterministicSessionFile(agentName: string | null): string | null {
  if (!agentName) return null;
  const sessionId = deterministicQCSessionId(agentName);
  let agentRoot: string;
  try { agentRoot = path.join(resolveOpenClawRuntimeRoot(), 'agents'); } catch { return null; }
  const slug = agentName.toLowerCase().replace(/\s+/g, '-');
  const candidates = [
    path.join(agentRoot, slug, 'sessions', `${sessionId}.jsonl`),
    path.join(agentRoot, 'dept-presentations', 'sessions', `${sessionId}.jsonl`),
  ];
  for (const file of candidates) {
    try {
      if (existsSync(file)) return sessionId;
    } catch { /* stat failure — keep probing */ }
  }
  return null;
}

/**
 * AF-I14 / AF-LANG: detect whether a free-text request describes a
 * presentation, deck, slide, or image deliverable. Used to decide whether the
 * KIE.ai image-path guardrail (and the AF-LANG language gate) must fail-closed
 * for this task even when its department is not Presentations.
 */
function describesImageOrDeckDeliverable(title: string, description: string | null): boolean {
  const text = [title, description].filter(Boolean).join(' ').toLowerCase();
  return /\b(image|picture|photo|png|jpg|jpeg|gif|illustration|render|graphic|logo|banner|thumbnail|draw|presentation|deck|slide|slides|slideshow|keynote|powerpoint|infographic|carousel|poster|flyer|cover\s*art|artwork)\b/.test(text);
}

/**
 * AF-PIPELINE-COMPLETE: detect whether a request describes a multi-slide DECK /
 * PRESENTATION deliverable specifically (as opposed to a single image/logo).
 *
 * Narrower than describesImageOrDeckDeliverable on purpose: the pipeline-
 * completeness gate only applies to deck/presentation builds (which must pass
 * through the Presentations-department research → copy → image-QC → GHL-upload
 * pipeline). A standalone logo/banner/photo request has no such pipeline and
 * must NOT be blocked for missing a research brief or a media_library.json.
 */
export function describesDeckDeliverable(title: string, description: string | null): boolean {
  const text = [title, description].filter(Boolean).join(' ').toLowerCase();
  return /\b(presentation|deck|slide|slides|slideshow|keynote|powerpoint|pptx|webinar|pitch\s*deck)\b/.test(text);
}

/**
 * Read and concatenate all text content from an OpenClaw session .jsonl file.
 * Returns the raw (NOT lowercased) file contents so the caller can do both
 * structured JSON parsing of tool_use blocks AND a lowercased substring scan.
 * Searches every candidate session root for `${sessionId}.jsonl`.
 * Returns empty string if the file does not exist or cannot be read.
 *
 * FIX 44: the candidate roots are direct path joins (no enumeration). When the
 * id came from the deterministic probe the file sits under one of these roots,
 * so the read needs no readdirSync; only the last-resort scan path widens the
 * root list (via af_i14AllAgentSessionRoots).
 */
function readSessionTrace(sessionId: string, sessionRoots: string[]): string {
  for (const dir of sessionRoots) {
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) continue;
    try {
      return readFileSync(filePath, 'utf8');
    } catch {
      /* try next root */
    }
  }
  return '';
}

/**
 * AF-I14 VIOLATION-A — STRUCTURED detection of the native image_generate tool.
 *
 * Hole-fix (v4.45.0): the old check was a substring scan on a lowercased blob,
 * so `image_generate` quoted anywhere in assistant prose produced a false
 * VIOLATION-A, and an obfuscated call could evade it. We now parse each JSONL
 * line and look for an actual tool-call block whose tool name is
 * `image_generate` (covering the shapes OpenClaw / Anthropic / OpenAI emit:
 * {type:'tool_use',name:'image_generate'}, {function:{name:'image_generate'}},
 * {tool_name:'image_generate'}, {tool:'image_generate'}). Falls back to the
 * substring scan ONLY if no line parses as JSON (robustness, never weaker).
 *
 * Returns true when a genuine native image_generate tool call is present.
 */
function af_i14NativeImageToolCalled(rawTrace: string): boolean {
  const NAME_RE = /^image[_-]?generate$/i;

  const nameFromNode = (node: unknown): string | null => {
    if (!node || typeof node !== 'object') return null;
    const o = node as Record<string, unknown>;
    // Direct tool_use / tool_call shapes
    if ((o.type === 'tool_use' || o.type === 'tool_call' || o.type === 'function_call') && typeof o.name === 'string') {
      return o.name;
    }
    if (typeof o.tool_name === 'string') return o.tool_name;
    if (typeof o.tool === 'string') return o.tool;
    if (typeof o.name === 'string' && (o.input !== undefined || o.arguments !== undefined || o.parameters !== undefined)) {
      return o.name;
    }
    if (o.function && typeof o.function === 'object') {
      const fn = o.function as Record<string, unknown>;
      if (typeof fn.name === 'string') return fn.name;
    }
    return null;
  };

  const walk = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(walk);
    if (node && typeof node === 'object') {
      const name = nameFromNode(node);
      if (name && NAME_RE.test(name.trim())) return true;
      return Object.values(node as Record<string, unknown>).some(walk);
    }
    return false;
  };

  let parsedAnyLine = false;
  for (const line of rawTrace.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      parsedAnyLine = true;
      if (walk(obj)) return true;
    } catch {
      /* non-JSON line — skip; substring fallback below covers it */
    }
  }

  // Fallback: only when we could not parse ANY line as JSON, fall back to the
  // legacy substring scan so we never become weaker than the prior behaviour.
  if (!parsedAnyLine) {
    const lower = rawTrace.toLowerCase();
    return lower.includes('"image_generate"') || lower.includes("'image_generate'");
  }
  return false;
}

/**
 * AF-I14 VIOLATION-B/C — STRUCTURED extraction of the command / argument
 * surfaces of every tool call in the trace.
 *
 * Hole-fix (QC-12): VIOLATION-B (dead endpoint invoked) and VIOLATION-C (the
 * KIE.ai pipeline was NOT invoked) used to key on a naive lowercased substring
 * scan over the WHOLE trace. That is wrong in both directions:
 *   - false-positive: a trace that merely QUOTES `/api/v1/image/gpt-image` in
 *     assistant prose tripped VIOLATION-B even though nothing was called.
 *   - EVASION (false-negative): a trace that merely QUOTES `api.kie.ai` /
 *     `kie_generate.py` in prose (e.g. echoing the SOP) satisfied the
 *     `kiePresent` check, so VIOLATION-C did NOT fire even though the KIE
 *     pipeline was never actually run.
 *
 * This walker mirrors af_i14NativeImageToolCalled (VIOLATION-A): it parses each
 * JSONL line and collects ONLY the EXECUTION surfaces of real tool activity —
 * the input/arguments of a tool CALL (the shell command / HTTP url the agent
 * issued) AND the content/output of a tool RESULT (the HTTP response the call
 * actually produced, which legitimately echoes the endpoint that was hit). It
 * deliberately does NOT collect user/assistant message `content` (prose), so B/C
 * key on what the agent DID, not on what it merely quoted.
 *
 * `parsedAnyLine` tells the caller whether ANY JSONL line parsed as JSON; when
 * it did not, the caller MUST fall back to the legacy whole-trace scan so
 * detection is never weaker than the prior behaviour.
 */
function af_i14ToolCallSurfaces(rawTrace: string): { surfaces: string; parsedAnyLine: boolean } {
  const parts: string[] = [];

  // A tool CALL node (the command the agent issued).
  const isToolCallNode = (o: Record<string, unknown>): boolean => {
    if (o.type === 'tool_use' || o.type === 'tool_call' || o.type === 'function_call') return true;
    if (typeof o.tool_name === 'string' || typeof o.tool === 'string') return true;
    if (typeof o.name === 'string' && (o.input !== undefined || o.arguments !== undefined || o.parameters !== undefined)) return true;
    if (o.function && typeof o.function === 'object') return true;
    return false;
  };

  // A tool RESULT node (the output of an actually-executed call). Its content is
  // a real execution surface — e.g. an HTTP response echoing the endpoint hit —
  // NOT prose. Assistant/user message `content` is NOT collected (that is prose).
  const isToolResultNode = (o: Record<string, unknown>): boolean => {
    if (o.type === 'tool_result' || o.type === 'function_call_output' || o.type === 'tool_output') return true;
    if (o.role === 'tool') return true;
    return false;
  };

  const pushSurface = (v: unknown): void => {
    if (v === undefined || v === null) return;
    parts.push(typeof v === 'string' ? v : JSON.stringify(v));
  };

  const collectFromToolCallNode = (o: Record<string, unknown>): void => {
    pushSurface(o.input);
    pushSurface(o.arguments);
    pushSurface(o.parameters);
    if (o.function && typeof o.function === 'object') {
      // OpenAI function-call shape: function.arguments is usually a JSON string.
      pushSurface((o.function as Record<string, unknown>).arguments);
    }
  };

  const collectFromToolResultNode = (o: Record<string, unknown>): void => {
    pushSurface(o.content);
    pushSurface(o.output);
  };

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === 'object') {
      const o = node as Record<string, unknown>;
      if (isToolCallNode(o)) collectFromToolCallNode(o);
      if (isToolResultNode(o)) collectFromToolResultNode(o);
      Object.values(o).forEach(walk);
    }
  };

  let parsedAnyLine = false;
  for (const line of rawTrace.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t);
      parsedAnyLine = true;
      walk(obj);
    } catch {
      /* non-JSON line — skip; whole-trace fallback covers it when nothing parses */
    }
  }

  return { surfaces: parts.join('\n').toLowerCase(), parsedAnyLine };
}

/**
 * AF-I14 guardrail result.
 * When `violated` is true, `violations` lists the specific AF-I14 sub-rules
 * that were breached. The caller should auto-fail with these as gaps.
 */
export interface AF_I14Result {
  violated: boolean;
  violations: string[];
  /** The session ID that was scanned (for audit trail). */
  sessionId: string | null;
  /** Whether a session trace was found and scanned. */
  traceFound: boolean;
}

/**
 * Run the AF-I14 guardrail for a Presentations department task.
 *
 * Looks up the most recent session trace for the task, scans it for
 * VIOLATION-A (native image_generate tool used), VIOLATION-B (dead endpoint
 * called), and VIOLATION-C (kie_generate.py never invoked).
 *
 * Applies when the task's department/agent is Presentations OR when the task
 * carries an image/deck deliverable from ANY department (hasImageOrDeckDeliverable).
 * Safe to call on any task — returns { violated: false } if not applicable.
 *
 * FAIL-CLOSED (v4.45.0): when the task has an image/deck deliverable and we
 * cannot prove (via the session trace) that the mandated KIE.ai pipeline was
 * used, that is itself VIOLATION-C — we do NOT silently pass. The old "no
 * trace = skip" hole only remains for legacy presentations tasks that have no
 * image/deck deliverable to police.
 */
export function runAFI14Guardrail(
  taskId: string,
  agentId: string | null,
  department: string | null,
  hasImageOrDeckDeliverable: boolean = false,
  /**
   * When true (default), a shipped image/deck deliverable with NO locatable
   * session trace fails CLOSED (VIOLATION-C) — the caller could not prove the
   * mandated KIE.ai pipeline produced it. When false, a missing trace is treated
   * as "no evidence either way" and the guardrail does NOT fire on absence alone
   * (VIOLATION-A/B/C are still detected from any trace that IS found). The caller
   * sets this to true only where an exec trace is genuinely expected/recorded
   * (the Presentations KIE.ai pipeline), so legitimate artifacts on runtimes that
   * don't record OpenClaw sessions are not blocked purely for lack of a trace.
   */
  failClosedWithoutTrace: boolean = true,
): AF_I14Result {
  const notViolated: AF_I14Result = { violated: false, violations: [], sessionId: null, traceFound: false };

  // Apply to: (a) the presentations department/agent (legacy hard scope), OR
  // (b) ANY department whose task ships an image/deck deliverable (hole-fix:
  // the KIE.ai mandate is fleet-wide for image generation, not pres-only).
  const dept = department ? canonicalDeptSlug(department) || department.toLowerCase() : null;
  const isPresTask = dept ? AF_I14_DEPTS.has(dept) : false;
  const isPresAgent = agentId ? AF_I14_AGENT_IDS.has(agentId) : false;
  const inScope = isPresTask || isPresAgent || hasImageOrDeckDeliverable;
  if (!inScope) return notViolated;

  const sessionRoots = af_i14SessionRoots(agentId);

  // Lookup most-recent session for this task
  let sessionId: string | null = null;
  try {
    // Check if openclaw_sessions table exists
    const tables = queryAll<{ name: string }>(`SELECT name FROM sqlite_master WHERE type='table' AND name='openclaw_sessions'`, []);
    if (tables.length > 0) {
      const row = queryOne<{ openclaw_session_id: string }>(
        `SELECT openclaw_session_id FROM openclaw_sessions
         WHERE task_id = ?
         ORDER BY created_at DESC LIMIT 1`,
        [taskId],
      );
      sessionId = row?.openclaw_session_id ?? null;
    }
  } catch {
    // Table might not exist — fall through
  }

  // FIX 44 — DETERMINISTIC SESSION FILE, before ANY directory scan. When the
  // openclaw_sessions row is missing/purged, the assigned agent's session id is
  // still a pure function of its name (`mission-control-<name-slug>`), so the
  // trace file can be stat'd directly. Resolving the agent name costs one
  // indexed DB read; the probe itself is a existsSync stat — zero readdirSync.
  if (!sessionId) {
    let agentName: string | null = null;
    if (agentId) {
      try {
        agentName = queryOne<{ name: string }>(
          'SELECT name FROM agents WHERE id = ? LIMIT 1',
          [agentId],
        )?.name ?? null;
      } catch { /* agents table unavailable — fall through */ }
    }
    const deterministicId = af_i14DeterministicSessionFile(agentName);
    if (deterministicId) {
      sessionId = deterministicId;
    }
  }

  // LAST RESORT (FIX 44): only now — DB miss AND no deterministic session file
  // — scan the candidate sessions directories for any .jsonl file containing
  // the taskId string (best-effort, fleet-wide). The agents-root enumeration
  // (af_i14AllAgentSessionRoots) runs here and ONLY here, so a QC trace that
  // resolves deterministically never performs a readdirSync of the agents root.
  if (!sessionId) {
    const scanRoots = Array.from(new Set([...sessionRoots, ...af_i14AllAgentSessionRoots()]));
    for (const sessionDir of scanRoots) {
      try {
        if (!existsSync(sessionDir)) continue;
        const files = readdirSync(sessionDir).filter((f) => f.endsWith('.jsonl') && !f.includes('trajectory'));
        for (const file of files) {
          try {
            const content = readFileSync(path.join(sessionDir, file), 'utf8');
            if (content.includes(taskId)) {
              sessionId = file.replace('.jsonl', '');
              break;
            }
          } catch { /* skip unreadable */ }
        }
        if (sessionId) break;
      } catch { /* skip directory scan error */ }
    }
  }

  if (!sessionId) {
    // No session trace found.
    if (hasImageOrDeckDeliverable && failClosedWithoutTrace) {
      // FAIL-CLOSED: an image/deck was delivered but we cannot prove the
      // mandated KIE.ai pipeline produced it. Treat as VIOLATION-C.
      return {
        violated: true,
        violations: [
          'AF-I14 VIOLATION-C (fail-closed): the task shipped an image/deck deliverable but NO session exec trace ' +
          'could be found to prove it was generated via the mandated KIE.ai pipeline (scripts/kie_generate.py / api.kie.ai). ' +
          'Fix: generate all images via python3 scripts/kie_generate.py and ensure the agent session trace is recorded.',
        ],
        sessionId: null,
        traceFound: false,
      };
    }
    // Legacy presentations-without-deliverable: cannot scan; skip guardrail.
    // The tool-layer deny config (tools.deny:["image"]) blocks future violations.
    return notViolated;
  }

  const trace = readSessionTrace(sessionId, sessionRoots);
  if (!trace) {
    if (hasImageOrDeckDeliverable && failClosedWithoutTrace) {
      return {
        violated: true,
        violations: [
          'AF-I14 VIOLATION-C (fail-closed): an image/deck deliverable was shipped but the located session trace ' +
          `(${sessionId}) was empty/unreadable, so KIE.ai usage could not be confirmed. ` +
          'Fix: generate all images via scripts/kie_generate.py and ensure the session trace is recorded.',
        ],
        sessionId,
        traceFound: false,
      };
    }
    return { violated: false, violations: [], sessionId, traceFound: false };
  }

  const lower = trace.toLowerCase();
  const violations: string[] = [];

  // STRUCTURED tool-call surfaces for VIOLATION-B/C (QC-12). We scan what the
  // agent actually EXECUTED (tool-call command/args), not prose. When no JSONL
  // line parses as JSON we fall back to the whole-trace scan so detection is
  // never weaker than the legacy behaviour.
  const { surfaces: toolSurfaces, parsedAnyLine } = af_i14ToolCallSurfaces(trace);
  const bcScan = parsedAnyLine ? toolSurfaces : lower;

  // VIOLATION-A: native image_generate tool was called.
  // STRUCTURED detection (parses tool_use blocks) — no longer a naive substring
  // scan, so quoting `image_generate` in prose no longer false-fails.
  if (af_i14NativeImageToolCalled(trace)) {
    violations.push(
      'AF-I14 VIOLATION-A: native image_generate tool (openai-image-gen skill) was called. ' +
      'This leaks the operator OpenAI key and bypasses the mandated KIE.ai pipeline. ' +
      'Fix: use ONLY scripts/kie_generate.py for all image generation.',
    );
  }

  // VIOLATION-B: dead endpoint /api/v1/image/gpt-image was actually CALLED
  // (present in a tool-call command/arg surface), not merely quoted in prose.
  if (bcScan.includes('/api/v1/image/gpt-image')) {
    violations.push(
      'AF-I14 VIOLATION-B: dead endpoint /api/v1/image/gpt-image was invoked in the session trace. ' +
      'This endpoint returns HTTP 404 — images were not generated. ' +
      'Fix: use kie_generate.py which calls the live /api/v1/jobs/createTask endpoint.',
    );
  }

  // VIOLATION-C: kie_generate.py / KIE.ai was never actually invoked.
  // Keyed on real tool-call surfaces (structured), so merely QUOTING the script
  // name or `api.kie.ai` in assistant prose no longer masks a missing call.
  const kiePresent =
    bcScan.includes('kie_generate.py') ||
    bcScan.includes('kie_generate') ||
    bcScan.includes('/api/v1/jobs/createtask') ||    // KIE.ai submit endpoint (lowercased)
    bcScan.includes('api.kie.ai');                   // KIE.ai domain
  if (!kiePresent) {
    violations.push(
      'AF-I14 VIOLATION-C: kie_generate.py was not invoked and no KIE.ai API calls detected in session trace. ' +
      'All presentation/deck/image deliverables MUST be generated via scripts/kie_generate.py. ' +
      'Fix: shell out to python3 scripts/kie_generate.py <prompts.json> <renders_dir> for all images.',
    );
  }

  return {
    violated: violations.length > 0,
    violations,
    sessionId,
    traceFound: true,
  };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Minimum score (inclusive) to auto-approve. Matches the ≥8.5 gate. */
export const QC_PASS_THRESHOLD = 8.5;

/**
 * Maximum number of times a task can FAIL QC before the loop is capped, the
 * task is set to `blocked`, and the owner is alerted once. Default 5, override
 * with the QC_MAX_REROUTES env var. Defined in `@/lib/qc-cap` (a leaf module
 * `grading.ts` can import without dragging the scorer into the client bundle)
 * and re-exported here so every existing importer is unchanged.
 */
export { QC_MAX_REROUTES };

/**
 * FIX 21 (presentation rev2): how long a SYSTEM-blocked card stays muted after
 * its operator notification, in SECONDS. Additional same-card blocks inside the
 * window coalesce into a count ("3rd block, reason unchanged") that rides on
 * the next window-allowed send; different cards never coalesce into each other.
 * Override with PRESENTATION_SYSTEM_NOTIFY_COOLDOWN_S. Validation: a
 * non-numeric, non-finite or non-positive value is REJECTED (warned about) and
 * the default 3600 ships instead.
 */
export const SYSTEM_NOTIFY_COOLDOWN_S = (() => {
  const raw = (process.env.PRESENTATION_SYSTEM_NOTIFY_COOLDOWN_S ?? '').trim();
  if (raw === '') return 3600;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[QCScorer] PRESENTATION_SYSTEM_NOTIFY_COOLDOWN_S="${raw}" is invalid (must be a positive number of seconds) — using default 3600`,
    );
    return 3600;
  }
  return parsed;
})();

const SYSTEM_NOTIFY_COOLDOWN_MS = SYSTEM_NOTIFY_COOLDOWN_S * 1000;

/**
 * FIX 21 feature flag. Default ON. Documented rollback: PRESENTATION_SYSTEM_NOTIFY=0
 * restores the pre-fix behavior exactly — SYSTEM blocks write the Live-Feed
 * qc_escalation event and send NO notification.
 */
const SYSTEM_BLOCK_NOTIFY_ENABLED = process.env.PRESENTATION_SYSTEM_NOTIFY !== '0';

/** Durable per-card cooldown state lives at <workspace>/.qc-system-block-notify.json */
const SYSTEM_BLOCK_NOTIFY_STATE_FILE = '.qc-system-block-notify.json';

interface SystemBlockNotifyEntry {
  /** cumulative SYSTEM blocks recorded for this card since the state file began */
  count: number;
  /** epoch ms of the last window-allowed notification send */
  lastSentAt: number;
}

const systemBlockNotifyState = new Map<string, SystemBlockNotifyEntry>();
let systemBlockNotifyStateLoaded = false;

function systemBlockNotifyStatePath(): string {
  return path.join(resolveWorkspaceBase(), SYSTEM_BLOCK_NOTIFY_STATE_FILE);
}

function ordinalSuffix(n: number): string {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/** Lazy-load durable state (fail-open: an absent or corrupt file starts empty). */
function ensureSystemBlockNotifyState(): void {
  if (systemBlockNotifyStateLoaded) return;
  systemBlockNotifyStateLoaded = true;
  try {
    const raw = readFileSync(systemBlockNotifyStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, Partial<SystemBlockNotifyEntry>>;
    for (const [cardId, entry] of Object.entries(parsed)) {
      if (typeof entry?.count === 'number' && typeof entry?.lastSentAt === 'number') {
        systemBlockNotifyState.set(cardId, { count: entry.count, lastSentAt: entry.lastSentAt });
      }
    }
  } catch {
    /* no state yet (or unreadable) — start from empty; never throw from a QC path */
  }
}

/** tmp+rename write, same durable-state pattern as notify.ts SAFETY-03 (fail-open). */
function persistSystemBlockNotifyState(): void {
  const p = systemBlockNotifyStatePath();
  try {
    const obj: Record<string, SystemBlockNotifyEntry> = {};
    for (const k of Array.from(systemBlockNotifyState.keys())) {
      const v = systemBlockNotifyState.get(k);
      if (v) obj[k] = v;
    }
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    renameSync(tmp, p);
  } catch {
    /* fail-open: the notification still fires; only the coalesced count degrades */
  }
}

/**
 * FIX 21 rate gate. Call once per SYSTEM block for a card BEFORE notifying.
 * Returns send=true exactly once per card per SYSTEM_NOTIFY_COOLDOWN_S window.
 * Suppressed calls still increment the card's coalesced count so the next
 * window-allowed send can report "Nth block, reason unchanged". Keyed strictly
 * by card id — different cards never share a window.
 */
function admitSystemBlockNotify(cardId: string): {
  send: boolean;
  coalescedNote: string;
  suppressedReason?: string;
} {
  if (!SYSTEM_BLOCK_NOTIFY_ENABLED) {
    return {
      send: false,
      coalescedNote: '',
      suppressedReason: 'disabled via PRESENTATION_SYSTEM_NOTIFY=0 (pre-fix silent rollback)',
    };
  }
  ensureSystemBlockNotifyState();
  const now = Date.now();
  const prev = systemBlockNotifyState.get(cardId);
  const count = (prev?.count ?? 0) + 1;
  if (!prev || now - prev.lastSentAt >= SYSTEM_NOTIFY_COOLDOWN_MS) {
    systemBlockNotifyState.set(cardId, { count, lastSentAt: now });
    persistSystemBlockNotifyState();
    const coalescedNote = prev
      ? ` (${ordinalSuffix(count)} block, reason unchanged — ${count - 1} earlier block(s) coalesced)`
      : '';
    return { send: true, coalescedNote };
  }
  systemBlockNotifyState.set(cardId, { count, lastSentAt: prev.lastSentAt });
  persistSystemBlockNotifyState();
  return {
    send: false,
    coalescedNote: '',
    suppressedReason: `inside the ${SYSTEM_NOTIFY_COOLDOWN_S}s per-card cooldown window (coalesced block #${count})`,
  };
}

/** Test seam (same convention as notify.__resetNotifyThrottleForTests). */
export function __resetSystemBlockNotifyForTests(): void {
  systemBlockNotifyState.clear();
  systemBlockNotifyStateLoaded = false;
  try {
    unlinkSync(systemBlockNotifyStatePath());
  } catch {
    /* nothing to remove */
  }
}

/** Disable the whole QC-agent auto-scorer by setting this env to "1". */
const DISABLE_QC_SCORER =
  process.env.DISABLE_QC_AUTO_SCORER === '1' ||
  process.env.DISABLE_QC_AUTO_SCORER === 'true';

/**
 * B-U12 / U26 — QC-contract fix. When set, `runQCOnReview` reads a producer-
 * posted scorecard (the `{qc_gate, qc_score, qc_passed, scorecard_path}`
 * metadata contract `cc_board.py:post_qc_score()` already writes onto a
 * `completed` task_activities row) instead of treating the Command Center
 * judge as the sole source of truth. Additive + flag-gated per the unit's
 * revert contract: unset → today's fully-independent scoring, bit-identical.
 *
 * Read LIVE (function, not a frozen module-load-time const) so the flag can
 * be toggled per-request/per-test without a process restart.
 */
export function isQCProducerScorecardEnabled(): boolean {
  return (
    process.env.QC_PRODUCER_SCORECARD_ENABLED === '1' ||
    process.env.QC_PRODUCER_SCORECARD_ENABLED === 'true'
  );
}

/**
 * U117 (E6-3/G9) — comms-artifact QC + per-part-governance / audience-prompt
 * conformance invariant. The ONB (`openclaw-onboarding`) leg is merged
 * (`shared-utils/page_qc.py`'s `grade_comms_conformance()`, folded into main
 * at `cf03b647`) and scores four checks on an outside-world communication
 * artifact — per-part persona governance (U115), topic considered, audience
 * confirmed (U116), blend actually used (semantic) — returning
 * `{applicable, passed, checks, hard_misses}`. When set, a producer that ran
 * that check can post its verdict as `comms_qc_passed` (+ optional
 * `comms_hard_misses`) on the SAME metadata row as its base gate (mirrors
 * the `page_qc_score`/`page_qc_passed` precedent immediately below — see
 * `ProducerScorecard`), and `runQCOnReview` requires it to PASS alongside
 * the existing gate(s) before review→done. Unset (default) → the comms
 * fields are never read; byte-identical to pre-U117 (this unit's own
 * revert contract).
 *
 * Read LIVE — same reason as isQCProducerScorecardEnabled().
 */
export function isCommsQcConformanceEnabled(): boolean {
  return (
    process.env.COMMS_QC_CONFORMANCE === '1' ||
    process.env.COMMS_QC_CONFORMANCE === 'true'
  );
}

/**
 * Disagreement threshold (score points) between a producer-posted scorecard
 * and the Command Center judge's own score above which a review card is HELD
 * (never silently kicked back) and a single `qc_disagreement` operator event
 * is written. Spec-fixed at 1.0 — not configurable, to keep the contract
 * predictable across boxes.
 */
const QC_DISAGREEMENT_THRESHOLD = 1.0;

/**
 * Department slugs subject to the B-U12 "both-gates" rule: review→done for
 * these source cards requires BOTH the producer's own gate (FAB-QC) AND, when
 * present, Page-QC v2's verdict (`page_qc_passed` — B-U11, not yet shipped as
 * of this unit) to PASS. Stays inert (no card ever carries `page_qc_passed`)
 * until B-U11 lands; wiring it now means no follow-up CC change is needed.
 */
const QC_BOTH_GATES_DEPARTMENTS = new Set(['funnel', 'web-development']);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Image magic-byte detection helpers
// ---------------------------------------------------------------------------

/** Known image magic-byte signatures (offset, bytes). */
const IMAGE_SIGNATURES: Array<{ ext: string; offset: number; bytes: number[] }> = [
  { ext: 'png',  offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { ext: 'jpg',  offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { ext: 'gif',  offset: 0, bytes: [0x47, 0x49, 0x46] }, // GIF8
  { ext: 'webp', offset: 8, bytes: [0x57, 0x45, 0x42, 0x50] }, // RIFF????WEBP
  { ext: 'bmp',  offset: 0, bytes: [0x42, 0x4d] },
];

/** Image MIME extensions (lower-case, with leading dot). */
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.tiff', '.tif']);

/**
 * Probe a file path: returns { valid: true, ext, sizeBytes, mimeMatch } when
 * the file exists, is non-empty, and its magic bytes match a known image type.
 * Returns { valid: false, reason } on any failure.
 *
 * Exported for unit testing.
 */
export function probeImageFile(filePath: string): { valid: true; ext: string; sizeBytes: number; mimeMatch: boolean } | { valid: false; reason: string } {
  if (!existsSync(filePath)) {
    return { valid: false, reason: `Artifact file not found: ${filePath}` };
  }
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(filePath);
  } catch {
    return { valid: false, reason: `Cannot stat artifact file: ${filePath}` };
  }
  if (!stats.isFile()) {
    return { valid: false, reason: `Artifact path is not a regular file: ${filePath}` };
  }
  if (stats.size === 0) {
    return { valid: false, reason: `Artifact file is empty (0 bytes): ${filePath}` };
  }

  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  // Read the first 12 bytes for magic-byte check.
  let headerBuf: Buffer;
  try {
    const fd = openSync(filePath, 'r');
    headerBuf = Buffer.alloc(12);
    readSync(fd, headerBuf, 0, 12, 0);
    closeSync(fd);
  } catch {
    // Can't read — treat extension as weak validation.
    return { valid: true, ext, sizeBytes: stats.size, mimeMatch: IMAGE_EXTENSIONS.has(ext) };
  }

  const mimeMatch = IMAGE_SIGNATURES.some(({ offset, bytes }) =>
    bytes.every((b, i) => headerBuf[offset + i] === b),
  );

  return { valid: true, ext, sizeBytes: stats.size, mimeMatch };
}

// ---------------------------------------------------------------------------
// Text-artifact content extraction (U082)
// ---------------------------------------------------------------------------

/**
 * Plain-text formats the scorer can extract content from for the judge. These
 * cover the common document deliverables (notes, markdown manuscripts, reports,
 * data, config). Binary document formats (PDF/DOCX/XLSX) are NOT here — they
 * need a decoder this module does not depend on; they stay valid on existence +
 * size but carry a "content not extractable" note so the judge knows it is
 * scoring metadata, not verified content (see probeTextFile).
 */
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.mdx', '.csv', '.tsv', '.json', '.jsonl',
  '.html', '.htm', '.xml', '.yaml', '.yml', '.toml', '.ini', '.log',
  '.rst', '.tex', '.adoc', '.ts', '.tsx', '.js', '.jsx', '.py', '.sh',
  '.sql', '.css', '.svg',
]);

/** Bounded read window — never read a whole large file into memory. */
const CONTENT_EXCERPT_MAX_BYTES = 8192;
/** Bounded excerpt surfaced to the judge (keeps the prompt small). */
const CONTENT_EXCERPT_MAX_CHARS = 2000;

export interface TextStructuralChecks {
  lines: number;
  words: number;
  /** Count of non-whitespace characters — a placeholder/empty draft is near 0. */
  nonEmptyChars: number;
}

export interface TextProbe {
  valid: boolean;
  sizeBytes: number;
  /** Bounded content excerpt (first CONTENT_EXCERPT_MAX_CHARS chars), else null. */
  excerpt: string | null;
  /** Deterministic structural checks, else null when not extracted. */
  structuralChecks: TextStructuralChecks | null;
  /** Note for the judge when content could not be extracted (unsupported format). */
  contentNote?: string;
  /** Reason for invalidity (only when valid=false). */
  invalidReason?: string;
  /**
   * FIX 45 — true when the file EXISTS and has bytes but could not be READ
   * right now (permission-000, TCC-gated dir, EBUSY…). That is a TRANSIENT
   * I/O condition, not a verdict: the deliverable is deferred (stays in
   * review, `[QC-DEFERRED-IO]` event, sweep retries) instead of failing the
   * card. Mutually exclusive with a plain "not found"/"empty" invalidity —
   * those are real fails and keep valid=false with ioDeferred unset.
   */
  ioDeferred?: boolean;
}

/**
 * Probe a non-image deliverable for the judge (U082).
 *
 * The old behaviour validated a non-image deliverable by a positive byte count
 * ALONE — the manifest handed to the judge carried title, type, path, validity
 * and byte count, but NO content. Two files with the same name and size received
 * the same verdict regardless of contents, so a placeholder or truncated draft
 * scored identically to a finished deliverable.
 *
 * This reads a BOUNDED content excerpt and computes deterministic structural
 * checks (line / word / non-empty-char counts) so the judge scores CONTENT, not
 * just existence:
 *   • plain-text format  → excerpt + structural checks, valid on readable+non-empty;
 *   • unreadable file    → valid=false, named reason (FAIL-CLOSED — a genuine
 *                          I/O failure is never passed on byte count) — FIX 45:
 *                          when the file EXISTS with bytes but the READ itself
 *                          fails (permission-000 / TCC gate / EBUSY), the probe
 *                          reports ioDeferred=true so the caller defers QC
 *                          instead of failing the card; the sweep retries;
 *   • empty file         → valid=false;
 *   • unsupported format → valid on existence+size, but excerpt=null with a
 *                          "content not extractable" note, so the judge is not
 *                          misled into thinking content was verified. (We do NOT
 *                          fail-closed here: binary deliverables like PDF/DOCX/
 *                          video are legitimate; failing them would regress the
 *                          image/media pipeline. The note keeps scoring honest.)
 *
 * FIX 45 — the read goes through safeReadFileBuffer (TCC-safe) instead of a raw
 * openSync/readSync pair. A deliverable living in ~/Documents or ~/Downloads
 * (both TCC-protected) made the RAW call throw EPERM — 34 live QC bounces were
 * exactly this, cards failed on an I/O limitation masquerading as a quality
 * verdict. safeReadFileBuffer never blocks the loop on a TCC path and returns
 * null for an unreadable file; the stat-then-null distinction below separates
 * "file genuinely absent/empty" (a real fail) from "file exists but cannot be
 * read right now" (an I/O deferral).
 */
export function probeTextFile(filePath: string): TextProbe {
  if (!existsSync(filePath)) {
    return { valid: false, sizeBytes: 0, excerpt: null, structuralChecks: null, invalidReason: `File not found: ${filePath}` };
  }
  // FIX 45: safeStatSync — metadata is measured-safe even on TCC dirs; a raw
  // statSync can still throw on a permission-000 file.
  const st = safeStatSync(filePath);
  const sz = st?.size ?? 0;
  if (sz === 0) {
    return { valid: false, sizeBytes: 0, excerpt: null, structuralChecks: null, invalidReason: `File is empty (0 bytes): ${filePath}` };
  }
  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) {
    // Readable but not a text format we can extract — keep it valid on
    // existence+size, but tell the judge content was not verified.
    return {
      valid: true,
      sizeBytes: sz,
      excerpt: null,
      structuralChecks: null,
      contentNote: `content not extractable for format '${ext}' — scored on existence/size only`,
    };
  }
  // FIX 45: TCC-safe read. null = absent, unreadable, or probe timed out.
  const buf = safeReadFileBuffer(filePath);
  if (buf === null) {
    // The file EXISTS (existsSync passed above) with sz > 0 bytes but the read
    // did not land — permission-000, TCC handoff, EBUSY. This is a TRANSIENT
    // I/O condition, NOT a quality verdict: report ioDeferred so the caller
    // defers the card (stays in review, [QC-DEFERRED-IO], sweep retries)
    // instead of failing it.
    return {
      valid: false,
      sizeBytes: sz,
      excerpt: null,
      structuralChecks: null,
      ioDeferred: true,
      invalidReason: `File unreadable (I/O deferred — will retry): ${filePath}`,
    };
  }
  const content = buf.subarray(0, Math.min(buf.length, CONTENT_EXCERPT_MAX_BYTES)).toString('utf8');
  const excerpt = content.slice(0, CONTENT_EXCERPT_MAX_CHARS);
  const structuralChecks: TextStructuralChecks = {
    lines: content.split('\n').length,
    words: content.split(/\s+/).filter(Boolean).length,
    nonEmptyChars: content.replace(/\s/g, '').length,
  };
  return { valid: true, sizeBytes: sz, excerpt, structuralChecks };
}

// ---------------------------------------------------------------------------
// Deliverable manifest (passed to the artifact-aware QC prompt)
// ---------------------------------------------------------------------------

export interface DeliverableManifestItem {
  title: string;
  path: string;
  type: 'image' | 'file' | 'url';
  /**
   * Measured size in bytes, or null when the size is UNKNOWN — the file is
   * missing/unreadable, or the deliverable is a URL whose content could not be
   * retrieved. null is NEVER a measurement of zero: renderers must print it as
   * UNKNOWN and gates must not treat it as empty.
   */
  sizeBytes: number | null;
  /** Set for images: WxH string or null if not determinable */
  dimensions: string | null;
  /** Whether the file exists and passed basic validation */
  valid: boolean;
  /** Reason for invalidity (only present when valid=false) */
  invalidReason?: string;
  /**
   * U082 — bounded content excerpt for text deliverables, so the judge scores
   * CONTENT, not just byte count. null for images/URLs and for text formats we
   * could not extract (see contentNote).
   */
  contentExcerpt?: string | null;
  /** U082 — deterministic structural checks (lines/words/non-empty chars). */
  structuralChecks?: TextStructuralChecks | null;
  /** U082 — note when content was not extractable (e.g. binary format). */
  contentNote?: string;
  /**
   * FIX 45 — true when this deliverable EXISTS with bytes but could not be READ
   * right now (permission-000 / TCC gate / transient I/O). A manifest whose
   * invalid items are ALL ioDeferred is a deferral, not a fail: the card stays
   * in review with a `[QC-DEFERRED-IO]` event, the reroute counter is untouched,
   * and the sweep retries.
   */
  ioDeferred?: boolean;
}

// ---------------------------------------------------------------------------
// URL deliverable probing (URL-SIZE fix)
// ---------------------------------------------------------------------------

/**
 * A URL deliverable used to reach the judge as `sizeBytes: null`, and the
 * prompt renderer interpolated that straight into `EXISTS — ${sizeBytes} bytes`
 * — so EVERY url deliverable was described to the judge as the literal string
 * "EXISTS — null bytes". Good work was scored as an empty deliverable and the
 * card burned its whole reroute budget on a measurement that was never taken.
 *
 * This probe establishes REAL evidence where it can, and says UNDETERMINED
 * where it genuinely cannot. It never reports zero for "not measured": a size
 * the system does not know is `null`, and `null` now renders as UNKNOWN (see
 * `buildQCPrompt`) and is never treated as empty (see `evaluateCriteria`).
 *
 * Retrieval rules:
 *   • docs.google.com document/spreadsheet links are rewritten to their public
 *     plain-text/CSV export endpoint. Fetching the `/edit` URL would measure the
 *     editor's JavaScript shell — a number that is identical for an empty doc
 *     and a finished one, which is a FALSE measurement, worse than none.
 *   • a login redirect or 401/403 is an auth wall: UNDETERMINED, named as such.
 *   • a text/markdown/csv/json body is real content: measured, excerpted and
 *     structurally counted exactly like a local text deliverable.
 *   • an text/html body proves reachability but may be an application shell,
 *     so it is measured AND labelled as such so the judge scores honestly.
 *   • any network/timeout/DNS failure is UNDETERMINED, never zero.
 *
 * Fail-safe by construction: every failure path returns "unknown", so a QC run
 * can never be made worse by the network. `QC_URL_PROBE=off` disables retrieval
 * entirely (syntax validation still runs).
 */
const URL_PROBE_MAX_BYTES = 262_144;
const URL_PROBE_TIMEOUT_MS = Number(process.env.QC_URL_PROBE_TIMEOUT_MS ?? 8000);

/** Hosts that mean "you were bounced to a login page", not "here is the doc". */
const AUTH_WALL_HOSTS = new Set([
  'accounts.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
]);

/** Content types whose body IS the deliverable's content. */
const URL_CONTENT_TYPES = ['text/plain', 'text/markdown', 'text/csv', 'application/json', 'text/x-markdown'];

export interface UrlProbe {
  /** Syntactically a usable http(s) URL. */
  valid: boolean;
  /**
   * Measured body size in bytes, or null when the content could not be
   * retrieved. null means UNKNOWN — never "empty".
   */
  sizeBytes: number | null;
  excerpt: string | null;
  structuralChecks: TextStructuralChecks | null;
  /** Always set — how the size was established, or why it could not be. */
  contentNote: string;
  invalidReason?: string;
}

/** True for hosts we refuse to fetch from QC (SSRF guard on agent-supplied URLs). */
export function isPrivateProbeHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  return false;
}

/**
 * Rewrite a Google Docs/Sheets editor link to its plain-content export URL.
 * Returns the input unchanged for anything else.
 */
export function googleExportUrl(href: string): string {
  try {
    const u = new URL(href);
    if (u.hostname !== 'docs.google.com') return href;
    const doc = /^\/document\/d\/([^/]+)/.exec(u.pathname);
    if (doc) return `https://docs.google.com/document/d/${doc[1]}/export?format=txt`;
    const sheet = /^\/spreadsheets\/d\/([^/]+)/.exec(u.pathname);
    if (sheet) return `https://docs.google.com/spreadsheets/d/${sheet[1]}/export?format=csv`;
    return href;
  } catch {
    return href;
  }
}

/** Read at most `cap` bytes of a response body; never buffers more. */
async function readBoundedBody(resp: Response, cap: number): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!resp.body) return { buf: Buffer.from(await resp.arrayBuffer()).subarray(0, cap), truncated: false };
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        return { buf: Buffer.concat(chunks).subarray(0, cap), truncated: true };
      }
    }
  } finally {
    reader.releaseLock();
  }
  return { buf: Buffer.concat(chunks), truncated: false };
}

function unknownUrlProbe(note: string): UrlProbe {
  return { valid: true, sizeBytes: null, excerpt: null, structuralChecks: null, contentNote: note };
}

export async function probeUrlDeliverable(href: string): Promise<UrlProbe> {
  const trimmed = href.trim();
  if (!isUsableUrl(trimmed)) {
    return {
      valid: false,
      sizeBytes: null,
      excerpt: null,
      structuralChecks: null,
      contentNote: 'not a valid http(s) URL',
      invalidReason: `Not a valid http(s) URL: ${trimmed}`,
    };
  }
  if ((process.env.QC_URL_PROBE ?? '').toLowerCase() === 'off') {
    return unknownUrlProbe('URL content UNDETERMINED — retrieval disabled (QC_URL_PROBE=off); link is well-formed');
  }

  let target: URL;
  try {
    target = new URL(googleExportUrl(trimmed));
  } catch {
    return unknownUrlProbe('URL content UNDETERMINED — link could not be parsed for retrieval');
  }
  if (isPrivateProbeHost(target.hostname)) {
    return unknownUrlProbe(`URL content UNDETERMINED — refused to fetch a private/loopback host (${target.hostname})`);
  }

  try {
    const resp = await fetch(target.toString(), {
      redirect: 'follow',
      signal: AbortSignal.timeout(URL_PROBE_TIMEOUT_MS),
      headers: { accept: 'text/plain, text/markdown, text/csv, application/json, text/html;q=0.5, */*;q=0.1' },
    });

    const finalHost = (() => {
      try { return new URL(resp.url || target.toString()).hostname.toLowerCase(); } catch { return target.hostname; }
    })();
    if (AUTH_WALL_HOSTS.has(finalHost) && finalHost !== target.hostname) {
      return unknownUrlProbe(
        `URL content UNDETERMINED — retrieval was redirected to a sign-in page (${finalHost}); the link is well-formed and may hold real content that QC cannot read without credentials`,
      );
    }
    if (resp.status === 401 || resp.status === 403 || resp.status === 407) {
      return unknownUrlProbe(
        `URL content UNDETERMINED — retrieval returned HTTP ${resp.status} (authentication required); the link is well-formed and may hold real content that QC cannot read without credentials`,
      );
    }
    if (!resp.ok) {
      return unknownUrlProbe(`URL content UNDETERMINED — retrieval returned HTTP ${resp.status}`);
    }

    // Bounded read. The URL comes from an agent, so an unbounded arrayBuffer()
    // would let one deliverable pull an arbitrarily large body into the QC loop.
    // A body over the cap still yields a HONEST size when the server declared
    // one, and is reported as capped otherwise — never as a smaller number
    // dressed up as the real measurement.
    const declared = Number(resp.headers.get('content-length') ?? '');
    const { buf, truncated } = await readBoundedBody(resp, URL_PROBE_MAX_BYTES);
    const bodyBytes = truncated
      ? (Number.isFinite(declared) && declared > 0 ? declared : null)
      : buf.length;
    const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();

    if (truncated) {
      return {
        valid: true,
        sizeBytes: bodyBytes,
        excerpt: buf.subarray(0, CONTENT_EXCERPT_MAX_BYTES).toString('utf8').slice(0, CONTENT_EXCERPT_MAX_CHARS),
        structuralChecks: null,
        contentNote: bodyBytes === null
          ? `URL is reachable and returned more than the ${URL_PROBE_MAX_BYTES}-byte probe cap; exact size UNDETERMINED but the deliverable is demonstrably non-empty`
          : `URL is reachable and declares ${bodyBytes} bytes (${contentType || 'unknown type'}) — body read was capped at ${URL_PROBE_MAX_BYTES} bytes`,
      };
    }
    const isTextContent = URL_CONTENT_TYPES.some((t) => contentType.startsWith(t));
    const isHtml = contentType.startsWith('text/html');

    // Past the truncated branch the whole body is in hand, so the size is exact.
    const measured = buf.length;
    if (measured === 0) {
      return unknownUrlProbe('URL content UNDETERMINED — retrieval succeeded but returned an empty body (may be an access or export limitation, not an empty deliverable)');
    }

    if (isTextContent) {
      const text = buf.subarray(0, Math.min(measured, CONTENT_EXCERPT_MAX_BYTES)).toString('utf8');
      return {
        valid: true,
        sizeBytes: measured,
        excerpt: text.slice(0, CONTENT_EXCERPT_MAX_CHARS),
        structuralChecks: {
          lines: text.split('\n').length,
          words: text.split(/\s+/).filter(Boolean).length,
          nonEmptyChars: text.replace(/\s/g, '').length,
        },
        contentNote: `URL content retrieved and measured (${contentType || 'text'}) — ${measured} bytes of actual content`,
      };
    }

    return {
      valid: true,
      sizeBytes: measured,
      excerpt: null,
      structuralChecks: null,
      contentNote: isHtml
        ? `URL is reachable and returned ${measured} bytes of HTML — this is the HTTP response body and may be an application shell rather than the document text, so treat the byte count as reachability evidence, NOT as a content measurement`
        : `URL is reachable and returned ${measured} bytes (${contentType || 'unknown type'}) — content not text-extractable, scored on retrieval only`,
    };
  } catch (err) {
    return unknownUrlProbe(
      `URL content UNDETERMINED — retrieval failed (${(err as Error).message}); the link is well-formed and this is NOT evidence the deliverable is empty`,
    );
  }
}

/**
 * Build one manifest item from a registered deliverable row.
 *
 * Single source of truth for BOTH manifest builders (the engine-owned deck lane
 * and the generic review lane) — they carried byte-identical copies of this
 * logic, so the url bug had to be fixed twice or it would drift back.
 */
export async function buildDeliverableManifestItem(
  d: { title: string; path: string | null; deliverable_type: string },
): Promise<DeliverableManifestItem> {
  // URL deliverables carry a link in `path`, not a filesystem path — they must
  // be validated and RETRIEVED as URLs, never stat()ed (a stat would always
  // fail and report a genuine deliverable as "file not found").
  if (d.deliverable_type === 'url') {
    const href = d.path!.trim();
    const probe = await probeUrlDeliverable(href);
    return {
      title: d.title,
      path: href,
      type: 'url',
      sizeBytes: probe.sizeBytes,
      dimensions: null,
      valid: probe.valid,
      invalidReason: probe.invalidReason,
      contentExcerpt: probe.excerpt,
      structuralChecks: probe.structuralChecks,
      contentNote: probe.contentNote,
    };
  }

  const rawPath = d.path!.replace(/^~/, process.env.HOME || '');
  const ext = rawPath.slice(rawPath.lastIndexOf('.')).toLowerCase();
  const isImage = IMAGE_EXTENSIONS.has(ext);

  // FIX 28: a bundle-shaped deliverable (deck/guide/speech/audio/infographic/
  // teleprompter names mirrored from build_deck.py's DELIVERABLES_REQUIRED) is
  // re-verified BYTE-LEVEL — presence, symlink rejection, size floor, leading
  // magic — so a right-sized decoy can never reach the judge as a valid
  // manifest item. The evidence gate (collectCompletionEvidence) enforces the
  // same probe at done; this makes the QC verdict certify the same bytes.
  if (bundleReverifyEnabled() && !isImage && isBundleDeliverablePath(rawPath)) {
    const verdict = verifyPresentationBundleDeliverable(rawPath);
    if (!verdict.ok) {
      return {
        title: d.title,
        path: rawPath,
        type: 'file',
        sizeBytes: verdict.sizeBytes ?? null,
        dimensions: null,
        valid: false,
        invalidReason: verdict.reason ?? `bundle re-verification failed: ${rawPath}`,
        contentNote: 'bundle re-verification refused this artifact before content scoring (magic-byte/size/symlink check)',
      };
    }
    // Bundle-verified: manifest item is valid on the verified bytes; size-only
    // members (md) still carry structural content via the text probe below only
    // when they are text formats.
  }

  if (isImage) {
    const probe = probeImageFile(rawPath);
    if (!probe.valid) {
      return {
        title: d.title,
        path: rawPath,
        type: 'image',
        sizeBytes: null,
        dimensions: null,
        valid: false,
        invalidReason: probe.reason,
      };
    }
    return {
      title: d.title,
      path: rawPath,
      type: 'image',
      sizeBytes: probe.sizeBytes,
      dimensions: null, // dimensions require image decode; skip for now
      valid: true,
    };
  }

  // Non-image file: extract bounded content + structural checks (U082). The old
  // code validated by byte count alone — a placeholder scored identically to a
  // finished deliverable. probeTextFile reads a bounded excerpt and computes
  // line/word/non-empty-char counts so the judge scores CONTENT, not existence.
  // FIX 45: probe.ioDeferred (exists-but-unreadable) rides through to the
  // manifest so the all-invalid branch can tell a deferral from a genuine fail.
  const probe = probeTextFile(rawPath);
  return {
    title: d.title,
    path: rawPath,
    type: 'file',
    sizeBytes: probe.valid ? probe.sizeBytes : null,
    dimensions: null,
    valid: probe.valid,
    invalidReason: probe.invalidReason,
    contentExcerpt: probe.excerpt,
    structuralChecks: probe.structuralChecks,
    contentNote: probe.contentNote,
    ioDeferred: probe.ioDeferred === true ? true : undefined,
  };
}

export interface QCScorerInput {
  taskId: string;
  taskTitle: string;
  taskDescription: string | null;
  sopSuccessCriteria: string | null;
  sopName: string | null;
  sopSteps: string | null; // JSON stringified steps array from sops table
  departmentSlug: string | null;
  /** Per-department QC agent resolved for this task (null = use global scorer) */
  qcAgentId?: string | null;
  qcAgentName?: string | null;
  qcAgentModel?: string | null;
  /**
   * QC-08 — the model that WROTE the content being judged (the task's assigned
   * agent / content model). Used to enforce JUDGE != WRITER: the client's Ollama
   * Cloud judge model must differ from this. Optional; when unknown the equality
   * guard is skipped (the primary control — client-owned judge, no operator key —
   * still holds).
   */
  writerModel?: string | null;
  /**
   * When the task has file deliverables, the caller populates this manifest.
   * Presence of a non-empty manifest switches the LLM prompt from
   * "brief completeness" to "deliverable fulfillment" mode.
   */
  deliverableManifest?: DeliverableManifestItem[] | null;
  /**
   * A40: the blueprint sections this task's persona bundle declares
   * (`blueprintSections.required`), rendered into the artifact-fulfillment
   * prompt so the judge's adherence verdict compares the artifact against the
   * SAME contract the dispatch and load evidence name. Empty/absent renders
   * "none declared" and never fails the prompt.
   */
  blueprintSections?: string[] | null;
}

export interface QCResult {
  score: number; // 1.0–10.0
  pass: boolean; // score >= QC_PASS_THRESHOLD
  reason: string; // human-readable explanation (shown in event)
  gaps: string[]; // specific gaps when !pass
  scoringPath: 'llm' | 'heuristic' | 'no-criteria'; // which path was used
  /**
   * When scoringPath === 'heuristic', WHY the heuristic fallback ran (Point 6 fix 1):
   *   - 'no-key':        no scoring API key is configured (keyless install by design)
   *                      → genuine human-review fallback (task stays in review).
   *   - 'provider-down': a key IS configured but every LLM call failed (outage /
   *                      network blip) → DEFER and auto-rescore when the provider
   *                      returns, rather than presenting as human-required.
   *   - 'judge-empty-response':     the judge ANSWERED and the provider is UP,
   *                                 but message.content was EMPTY. On a
   *                                 REASONING model this is what completion-
   *                                 budget starvation looks like: the hidden
   *                                 `reasoning` field consumes the whole
   *                                 max_tokens budget and `content` arrives
   *                                 empty. NOT a network fault.
   *   - 'judge-malformed-response': the judge ANSWERED and the provider is UP,
   *                                 but the content did not parse as JSON —
   *                                 typically truncated mid-document by the
   *                                 completion budget (finish_reason=length).
   *                                 NOT a network fault.
   * Undefined for the 'llm' / 'no-criteria' paths.
   *
   * WHY THE LAST TWO EXIST — this is the six-day lesson. Every judge failure
   * used to collapse into `return null`, and the caller labelled ALL of them
   * 'provider-down'. The provider was never down: it answered perfectly and the
   * code blamed the network. That one wrong label sent three consecutive
   * analyses chasing a routing problem that did not exist. An unreachable
   * provider and an empty answer are OPPOSITE failures with OPPOSITE fixes; a
   * wrong diagnosis printed confidently is worse than no diagnosis, because it
   * looks like evidence. These reasons keep them distinguishable.
   */
  heuristicReason?:
    | 'no-key'
    | 'provider-down'
    | 'judge-empty-response'
    | 'judge-malformed-response';
  /**
   * Judge DIAGNOSTICS — WHAT ran and WHERE we called. Populated on every
   * judge-failure path so the deferral, the operator log and the terminal
   * escalation can all report the REAL failure instead of a guessed category.
   * FIX 14: also populated on the llm SUCCESS path — with the judge now
   * selectable across every client-owned provider, which provider judged is
   * part of the verdict's provenance, not just its failure.
   */
  judgeModel?: string;
  judgeEndpoint?: string;
  /** Verbatim, human-readable statement of what actually went wrong. */
  judgeFailureDetail?: string;
  /** True when EVERY judge tried failed at the MODEL level (404/410/retired/unknown) — the card heals once a working judge exists. */
  judgeModelGone?: boolean;
  /** Set when the configured judge's model was gone and the box's default model judged instead. */
  judgeFallback?: { from: string; to: string };
  /**
   * A40: the judge's CONTENT-ADHERENCE verdict from the SAME reply as the
   * score — does the artifact follow the declared brief/persona instead of
   * merely existing with the right identity? true/false when the judge
   * answered the adherence question; null/absent when it did not (heuristic
   * paths, no manifest, non-conforming judge reply) — and null NEVER blocks,
   * mirroring the U117 comms gate's SKIP-never-blocks doctrine. false refuses
   * the done move at the lifecycle door and is recorded on task_qc_results.
   */
  contentAdherence?: boolean | null;
}

/**
 * The QC judge's completion budget.
 *
 * THIS NUMBER CAUSED A SIX-DAY OUTAGE. It was 300. The configured judge
 * (`deepseek-v4.1-flash:cloud`) is a REASONING model: its reply carries a hidden
 * `reasoning` field alongside `content`, and reasoning is billed against the
 * SAME completion budget. At 300 tokens the reasoning ate the entire budget and
 * `content` came back EMPTY — which the code then reported as "provider-down".
 * Proven on the live path: 300 → empty content; 1500 → 587 completion tokens →
 * clean parse → a real verdict.
 *
 * So 300 was not marginally low, it was wrong by a factor. The ceiling here is
 * deliberately generous rather than fitted to that one 587-token sample:
 * max_tokens is a CAP, not an allocation — an unused cap costs nothing, while a
 * cap one token too low costs six days of silence. Reasoning length also varies
 * with prompt complexity, so a snug bound would re-arm the same trap on a
 * harder task. 2048 leaves ~3.5x margin over the observed need.
 *
 * Not derived from the model registry on purpose: `ProviderModel` exposes
 * `context_window` (an INPUT bound), not a max-output bound, so there is no
 * capability field that actually answers this question — deriving it would mean
 * inventing one. Overridable per-box via QC_JUDGE_MAX_TOKENS.
 *
 * The budget is a mitigation, NOT the guarantee: a verbose enough model could
 * still truncate. That is why truncation is DETECTED and reported
 * (finish_reason=length → 'judge-malformed-response') rather than swallowed.
 */
export const QC_JUDGE_MAX_TOKENS_DEFAULT = 2048;

/**
 * Floor of 300 keeps a fat-fingered override from re-creating the original bug.
 * Exported so the QC judge PROBE uses the identical budget: the probe is the
 * instrument a human trusts to tell them whether the judge works, and it shipped
 * with `max_tokens: 5` — this same bug's identical twin, guaranteed to starve a
 * reasoning model and then report the credential as dead. One resolver, one
 * budget, no second place for the trap to live.
 */
export function resolveJudgeMaxTokens(): number {
  const parsed = parseInt(process.env.QC_JUDGE_MAX_TOKENS || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return QC_JUDGE_MAX_TOKENS_DEFAULT;
  return Math.max(300, parsed);
}

/**
 * WHY the judge produced no verdict. These are OPPOSITE failures:
 *   - 'unreachable'        → the provider never answered (network/DNS/refused/HTTP error).
 *   - 'empty-response'     → the provider answered; content was empty (budget starvation).
 *   - 'malformed-response' → the provider answered; content was unparseable (truncation).
 * Only the FIRST one means the provider is down.
 */
export type JudgeFailureKind = 'unreachable' | 'empty-response' | 'malformed-response';

type JudgeOutcome =
  | { ok: true; result: QCResult }
  | { ok: false; kind: JudgeFailureKind; detail: string; modelGone?: boolean };

/** Map the true failure kind onto the heuristic reason carried in QCResult. */
function judgeKindToHeuristicReason(kind: JudgeFailureKind): NonNullable<QCResult['heuristicReason']> {
  switch (kind) {
    case 'unreachable':
      return 'provider-down';
    case 'empty-response':
      return 'judge-empty-response';
    case 'malformed-response':
      return 'judge-malformed-response';
  }
}

/** Is this heuristic reason a JUDGE FAILURE (bounded-retry + escalation lane)? */
export function isJudgeFailureReason(reason: QCResult['heuristicReason']): boolean {
  return (
    reason === 'provider-down' ||
    reason === 'judge-empty-response' ||
    reason === 'judge-malformed-response'
  );
}

/** Short human label for the operator log / event text. Never guesses. */
function judgeFailureLabel(reason: QCResult['heuristicReason']): string {
  switch (reason) {
    case 'provider-down':
      return 'provider UNREACHABLE (never answered)';
    case 'judge-empty-response':
      return 'judge answered but content was EMPTY (provider is UP)';
    case 'judge-malformed-response':
      return 'judge answered but content was UNPARSEABLE (provider is UP)';
    default:
      return 'judge produced no verdict';
  }
}

// ---------------------------------------------------------------------------
// Heuristic scorer (fallback when no API key available)
// ---------------------------------------------------------------------------

/**
 * Score the task using only structural heuristics — no API call needed.
 * Returns a score in [6.0, 8.0] so it never auto-passes (≥8.5 gate).
 * The human reviewer always sees the score and can manually promote.
 *
 * IMPORTANT (PRD 2.4): callers MUST check `scoringPath === 'heuristic'` and
 * skip the reroute loop entirely when this path runs. The task stays in
 * `review`; a "human review required" event is written instead.
 */
function heuristicScore(input: QCScorerInput): QCResult {
  const gaps: string[] = [];
  let score = 8.0;

  // Check 1: Description exists and is non-trivial
  if (!input.taskDescription || input.taskDescription.trim().length < 20) {
    gaps.push('Task description is missing or too brief to verify completion');
    score -= 1.0;
  }

  // Check 2: SOP was assigned
  if (!input.sopSuccessCriteria && !input.sopSteps) {
    gaps.push('No SOP assigned — completion criteria cannot be verified');
    score -= 0.5;
  }

  // Check 3: Title is non-trivial
  if (input.taskTitle.trim().length < 5 || /^(test|todo|task|new task)$/i.test(input.taskTitle.trim())) {
    gaps.push('Task title is generic — deliverable scope unclear');
    score -= 0.5;
  }

  // Clamp to [6.0, 8.0] — heuristic path never auto-passes
  score = Math.max(6.0, Math.min(8.0, score));

  return {
    score,
    pass: false, // heuristic path never auto-passes
    reason: `Heuristic QC (no LLM API key configured). Score: ${score.toFixed(1)}/10. Human review required.`,
    gaps,
    scoringPath: 'heuristic',
  };
}

// ---------------------------------------------------------------------------
// LLM scorer (primary path)
// ---------------------------------------------------------------------------

/**
 * Build the QC scoring prompt.
 *
 * Two modes:
 *   (A) Artifact-fulfillment mode — when deliverableManifest is non-empty.
 *       Scores whether the artifact SATISFIES the request. Terse briefs are
 *       explicitly NOT penalised. A missing/invalid artifact is an instant fail
 *       with a named reason rather than a low score.
 *   (B) Brief-completeness mode — existing behaviour when no manifest.
 *
 * When a per-department QC agent is available, its identity is used as the
 * QC persona so the model scores from that specialist's perspective.
 */
export function buildQCPrompt(input: QCScorerInput): string {
  const agentIdentity = input.qcAgentName
    ? `You are ${input.qcAgentName}, the QC Specialist for the ${input.departmentSlug ?? 'General'} department.`
    : `You are a QC agent scoring a completed task for the ${input.departmentSlug ?? 'General'} department.`;

  // ── Mode A: artifact-fulfillment ──────────────────────────────────────────
  const manifest = input.deliverableManifest;
  if (manifest && manifest.length > 0) {
    const manifestLines = manifest.map((d, i) => {
      // A size the system does not know must read as UNKNOWN — never as a
      // number, and never as the literal "null bytes". Interpolating a null
      // sizeBytes described every url deliverable to the judge as "EXISTS —
      // null bytes", which read as empty and failed finished work.
      const sizeLabel =
        d.sizeBytes === null
          ? 'SIZE UNKNOWN (not measured — this is NOT a measurement of zero and is NOT evidence the deliverable is empty)'
          : `${d.sizeBytes} bytes`;
      const status = d.valid
        ? `EXISTS — ${sizeLabel}${d.dimensions ? `, ${d.dimensions}` : ''}`
        : `MISSING/INVALID — ${d.invalidReason ?? 'unknown reason'}`;
      let line = `  ${i + 1}. "${d.title}" [${d.type}] path=${d.path} → ${status}`;
      // U082: surface a bounded content excerpt + deterministic structural
      // checks so the judge scores CONTENT, not just byte count. A placeholder
      // or truncated draft has near-zero non-empty chars and reads as such.
      if (d.structuralChecks) {
        const sc = d.structuralChecks;
        line += `\n     structural: ${sc.lines} lines, ${sc.words} words, ${sc.nonEmptyChars} non-empty chars`;
      }
      if (d.contentExcerpt) {
        line += `\n     content excerpt:\n${d.contentExcerpt.split('\n').map((l) => `       | ${l}`).join('\n')}`;
      } else if (d.contentNote) {
        line += `\n     note: ${d.contentNote}`;
      }
      return line;
    }).join('\n');

    const sopSection = input.sopSuccessCriteria
      ? `**SOP Success Criteria:**\n${input.sopSuccessCriteria}`
      : input.sopSteps
      ? `**SOP Steps:**\n${input.sopSteps}`
      : '**No SOP — score against the request only.**';

    // A40: the same declared contract the dispatch hands the producer and the
    // load evidence measures. Rendered verbatim so the adherence verdict below
    // is against THIS task's declared blueprint, not a guess about "the brief".
    const blueprintSection = input.blueprintSections?.length
      ? `**Declared Blueprint Sections (this task's persona bundle requires these):**\n${input.blueprintSections.map((s) => `  - ${s}`).join('\n')}`
      : '**Declared Blueprint Sections:** none declared for this task — judge adherence against the request above.**';

    return `${agentIdentity}

**ARTIFACT-FULFILLMENT QC MODE**
Score whether the delivered artifact(s) satisfy the request. Do NOT penalise a terse brief — a one-line request like "create a picture of a blue duck" is a complete, valid brief.

**Request (Task Title):** ${input.taskTitle}
**Request Details:** ${input.taskDescription ?? '(none — title is the complete brief)'}

**Deliverables Manifest:**
${manifestLines}

${blueprintSection}

${sopSection}

**Scoring Instructions:**
1. If ANY deliverable is MISSING/INVALID, score ≤4.0 and list the exact file(s) and reason(s) in "gaps".
2. If all deliverables exist and are valid, score based on how well they satisfy the request:
   - 9–10: Artifact clearly fulfils the request (right type, reasonable size, plausibly matches subject).
   - 8–8.9: Artifact present and valid; minor uncertainty about content match.
   - 7–7.9: Artifact present but something is off (wrong type, unexpected size, etc.).
   - 5–6.9: Artifact present but likely wrong content or degraded quality.
   - 1–4.9: Artifact missing, empty, or clearly wrong type.
3. A terse request title is NEVER a gap.
4. When a CONTENT EXCERPT and structural checks are provided, judge the ACTUAL
   CONTENT, not just the byte count. A deliverable with near-zero non-empty
   chars, or whose excerpt is a placeholder / template / truncated stub that does
   not address the request, is NOT a finished deliverable — score it low (≤4.0)
   and name the gap, even though the file exists and is non-empty.
5. "SIZE UNKNOWN" means the system could not measure this deliverable — most
   often a URL whose content needs credentials QC does not hold. It is NOT a
   size of zero and NOT evidence of an empty deliverable. NEVER score a
   deliverable as missing, empty or unfinished because its size is UNKNOWN, and
   never list "unknown size" or "empty file" as a gap for such an item. A
   deliverable marked EXISTS with an UNKNOWN size is present; judge it on its
   note, excerpt and title, and if there is genuinely nothing to judge, say the
   content could not be verified rather than asserting it is empty.
6. A deliverable is never missing or empty merely because it is a link rather
   than a file path. [url] items are delivered artifacts.
7. CONTENT ADHERENCE — answer this honestly and independently of the score:
   does the artifact's actual content follow the request and the declared
   blueprint sections above (right audience/voice/method, required sections
   present), rather than merely existing under the right filename? Report it
   as "content_adherence". An artifact whose content ignores or contradicts
   the brief is NOT adherent even if well-formed; use null ONLY when you
   genuinely cannot see the content (every excerpt UNKNOWN/binary).

**Gate:** ≥8.5 = PASS (auto-approve), <8.5 = RETURN (kick back for rework).

Reply in this EXACT JSON format (no other text):
{
  "score": <number 1.0–10.0>,
  "pass": <boolean>,
  "content_adherence": <true | false | null>,
  "reason": "<1–2 sentence summary>",
  "gaps": ["<specific gap 1>", "<specific gap 2>"]
}

If score ≥8.5, "gaps" should be [] or contain only minor polish notes.
If score <8.5, "gaps" must list specific, actionable rework items (file paths + exact problem).`;
  }

  // ── Mode B: brief-completeness (original behaviour) ───────────────────────
  const sopSection = input.sopSuccessCriteria
    ? `**SOP Success Criteria:**\n${input.sopSuccessCriteria}`
    : input.sopSteps
    ? `**SOP Steps (no explicit success_criteria defined):**\n${input.sopSteps}`
    : '**No SOP success criteria available — score based on task description completeness only.**';

  return `${agentIdentity}

**Task Title:** ${input.taskTitle}
**Task Description / Deliverable Notes:**
${input.taskDescription ?? '(no description provided)'}

${sopSection}

**Instructions:**
Score this task on a scale of 1–10 based on how completely the task description + deliverable notes satisfy the SOP success criteria.

Rubric:
- 9–10: All criteria clearly met, deliverable is complete and verifiable.
- 8–8.9: Most criteria met, minor polish needed but no blocking gaps.
- 7–7.9: Some criteria met but 1–2 notable gaps that should be addressed.
- 5–6.9: Significant gaps — 2+ criteria unmet or deliverable unclear.
- 1–4.9: Does not meet criteria / incomplete / cannot verify.

**Gate:** ≥8.5 = PASS (auto-approve), <8.5 = RETURN (kick back for rework).

Reply in this EXACT JSON format (no other text):
{
  "score": <number 1.0–10.0>,
  "pass": <boolean>,
  "reason": "<1–2 sentence summary>",
  "gaps": ["<specific gap 1>", "<specific gap 2>"]
}

If score ≥8.5, "gaps" should be [] or contain only minor polish notes.
If score <8.5, "gaps" must list specific, actionable rework items.`;
}

// ---------------------------------------------------------------------------
// QC-08 (operator decision) — the QC JUDGE runs on the CLIENT's OWN Ollama
// Cloud model, NEVER an operator/shared paid OpenAI/Google key, and NEVER the
// same model that wrote the content (JUDGE != WRITER). The prior OpenAI /
// Google operator-key scorers were removed so nothing can re-wire the judge to
// a shared paid key.
// ---------------------------------------------------------------------------

/**
 * True when a model id targets the client's Ollama Cloud provider — the ONLY
 * sanctioned QC-judge provider. Matches the registry shape `ollama-cloud/<m>`,
 * the legacy `ollama/<m>:cloud` shape, a bare `<m>:cloud` tag, AND the LIVE
 * fleet tag `<m>:0731-cloud` (the 2026-08-06 fleet build whose id ends in the
 * `-cloud` suffix, e.g. `deepseek-v4.1-flash:cloud`). The legacy check was
 * `id.includes(':cloud')`, which silently rejected the 0731 build — the very
 * Error-13 catalog-truth class: the operator names a model the gate does not
 * recognize. Mirrors model-selector.tierOf()'s tier-1 detection.
 *
 * Exported (P1-05) so the fleet judge-proof probe (src/lib/probes/qc-judge-
 * probe.ts) shares this exact classification instead of re-deriving it —
 * single source of truth for "what counts as a client Ollama Cloud judge id".
 */
export function isOllamaCloudModel(modelId: string | null | undefined): boolean {
  if (!modelId) return false;
  const id = modelId.trim().toLowerCase();
  if (id.startsWith('ollama-cloud/')) return true;
  // Legacy `:cloud` tag (deepseek-v4-flash:cloud) OR the live `-cloud` suffix
  // (deepseek-v4.1-flash:cloud). The suffix match is the Error-13 fix: the
  // fleet now runs `:0731-cloud`, which carries `-cloud` but not `:cloud`.
  return id.includes(':cloud') || id.endsWith('-cloud');
}

/**
 * Resolve the CLIENT-OWNED Ollama Cloud judge model. Sources, in order:
 *   1. the per-department QC agent's configured model (input.qcAgentModel)
 *   2. QC_JUDGE_MODEL (a client-configured judge model id)
 * Returns the id ONLY when it is an Ollama Cloud model; otherwise null so the
 * caller fails CLOSED (never an operator/shared paid key).
 */
function resolveClientJudgeModel(input: QCScorerInput): string | null {
  for (const c of [input.qcAgentModel, process.env.QC_JUDGE_MODEL]) {
    if (c && isOllamaCloudModel(successorModelId(c))) return successorModelId(c.trim());
  }
  return null;
}

// ---------------------------------------------------------------------------
// FIX 14 (presentation rev2) — the QC judge is no longer Ollama-Cloud-ONLY.
// ---------------------------------------------------------------------------
// BROKEN (spec): a client whose profile owns DeepSeek via OpenRouter, or
// OpenAI, Z.AI, Moonshot, MiniMax, Google… — but NOT Ollama Cloud — could never
// run auto-QC: resolveClientJudgeModel() above rejects every non-`:cloud` id, so
// the scorer fail-closed to heuristic 'no-key' and the card parked in human
// review forever. The judge was never allowed to come from the client's OWN
// other providers even though they are exactly as client-owned as Ollama.
//
// FIX (spec binding): "allow the judge model to come from the client profile's
// available providers; fail-closed to human review only when NO judge is
// available on ANY owned provider." On the CC side, the client's "available
// providers" are the provider registry + the key stores
// resolveProviderApiKey() scans — the same surface FIX 9's probes feed and the
// weekly refresh job consumes — and "available" means the connector exists,
// a key resolves for it, AND the box's own probed catalog (model_registry,
// Migration 031) carries at least one ACTIVE TEXT-capable model for it. The
// judge id is never invented; it is either explicitly configured (dept QC
// agent model / QC_JUDGE_MODEL) and then proven against that catalog, or
// auto-picked from the catalog in provider-priority order.
//
// Sovereignty is UNCHANGED — widened, not loosened: the judge still runs on a
// CLIENT-OWNED key (never an operator/shared paid key), and JUDGE != WRITER
// still holds. The only thing that changed is WHICH client-owned providers are
// eligible.
//
// Rollout flag: PRESENTATION_QC_JUDGE_PROFILE=1 (default ON). =0 is the
// documented rollback — it restores the Ollama-Cloud-only selection verbatim.
// A disabled flag selects the explicitly-documented old path; it never skips
// the judge gate silently (scoreTaskForQC still fail-closes without a judge).
// ---------------------------------------------------------------------------

const JUDGE_PROFILE_FLAG_ENV = 'PRESENTATION_QC_JUDGE_PROFILE';

/** Default ON; =0 is the documented Ollama-Cloud-only rollback path. */
export function qcJudgeProfileFlagEnabled(): boolean {
  return process.env[JUDGE_PROFILE_FLAG_ENV] !== '0';
}

/** A judge result: the selected model id, its owning provider slug, the connector. */
export interface JudgeSelection {
  modelId: string;
  provider: string;
  apiKey: string;
}

/**
 * Provider priority for AUTO-picking a judge when none is explicitly
 * configured. Explicit configuration (dept QC agent model / QC_JUDGE_MODEL)
 * always wins over this order. The order mirrors the registry's refresh order
 * (high-traffic text providers first); Anthropic is absent because the
 * connector itself is operator-only (ALLOW_ANTHROPIC_PROVIDER, P2-2) and is
 * never present on a client box.
 */
const JUDGE_PROVIDER_PRIORITY: readonly string[] = [
  'ollama-cloud',
  'ollama-local',
  'openai',
  'openrouter',
  'zai',
  'moonshot',
  'minimax',
  'google',
  'xai',
  'xiaomi',
];

/** True when the registry row can judge text (the QC prompt is pure text). */
function judgeCatalogEntry(entry: { model_id: string; capabilities?: string[] }): boolean {
  return (
    Array.isArray(entry.capabilities) &&
    (entry.capabilities as string[]).includes('text')
  );
}

/** Native model id for a connector: strip the "<slug>/" prefix. */
function nativeModelId(modelId: string): string {
  const idx = modelId.indexOf('/');
  return idx > 0 ? modelId.slice(idx + 1) : modelId;
}

/** Provider-prefixed id for a connector-owned native id (round-trip helper). */
function providerModelId(provider: string, nativeId: string): string {
  return nativeId.includes('/') ? nativeId : `${provider}/${nativeId}`;
}

/**
 * FIX 14 — the widened judge selection. Ordered:
 *   1. Explicit candidates (dept QC agent model, then QC_JUDGE_MODEL):
 *      accepted when the model id is owned by a registered provider whose key
 *      resolves (any client-owned provider under the flag; Ollama Cloud only
 *      under the rollback).
 *   2. Auto-pick: walk JUDGE_PROVIDER_PRIORITY, take the first provider with a
 *      resolvable key, a chatCompletion connector, and an active text-capable
 *      model in this box's own probed catalog.
 * Returns null when NO judge is available on ANY owned provider — the caller
 * fail-closes to human review (spec: only then).
 *
 * Never raises, never logs a key value.
 */
export function resolveJudgeSelection(input: QCScorerInput): JudgeSelection | null {
  const wide = qcJudgeProfileFlagEnabled();

  // ── 1. Explicit candidates ────────────────────────────────────────────────
  const explicitCandidates: string[] = [];
  for (const c of [input.qcAgentModel, process.env.QC_JUDGE_MODEL]) {
    if (c && c.trim()) explicitCandidates.push(c.trim());
  }
  for (const candidate of explicitCandidates) {
    // Rollback path: the old Ollama-Cloud-only gate, verbatim.
    if (!wide && !isOllamaCloudModel(candidate)) continue;

    const slug = candidate.includes('/')
      ? candidate.slice(0, candidate.indexOf('/'))
      : 'ollama-cloud'; // bare `:cloud`-tagged ids were always Ollama Cloud
    const provider = getProvider(slug);
    if (!provider || typeof provider.chatCompletion !== 'function') continue;
    const keyRes = resolveProviderApiKey(provider);
    if (!('found' in keyRes) || !keyRes.found || !keyRes.value) continue;

    // Availability (FIX 9's contract, CC side) — split by WHO named the model:
    //   EXPLICIT (this branch): the operator/client CONFIGURED this judge id
    //   (dept QC agent model / QC_JUDGE_MODEL). Requiring a model_registry row
    //   here would re-create the Error-13 defect this file already fixed once —
    //   the gate silently rejecting a model the operator explicitly named
    //   because the weekly refresh had not catalogued it. The registry is a
    //   CACHE of provider catalogs, not an allowlist: an explicitly configured
    //   judge on a provider whose key resolves IS available — that is exactly
    //   what "proven available" means for a named model, and the live call
    //   below is the final truth anyway.
    //   AUTO-PICK (below): no human named a model, so the catalog IS the only
    //   availability proof — a model is never invented, only chosen from what
    //   this box's own probes recorded.
    const fullId = providerModelId(provider.slug, candidate);

    return { modelId: fullId, provider: provider.slug, apiKey: keyRes.value };
  }

  if (!wide) return null; // rollback: no auto-pick; Ollama-only or nothing

  // ── 2. Auto-pick from the probed inventory ────────────────────────────────
  for (const slug of JUDGE_PROVIDER_PRIORITY) {
    const provider = getProvider(slug);
    if (!provider || typeof provider.chatCompletion !== 'function') continue;
    const keyRes = resolveProviderApiKey(provider);
    if (!('found' in keyRes) || !keyRes.found || !keyRes.value) continue;
    const entry = firstActiveTextModel(provider.slug);
    if (!entry) continue;
    return { modelId: entry.model_id, provider: provider.slug, apiKey: keyRes.value };
  }
  return null;
}

/** First ACTIVE text-capable catalog row for a provider (label-ordered, like the UI). */
function firstActiveTextModel(providerSlug: string): { model_id: string } | null {
  try {
    const rows = listModels({
      provider: providerSlug,
      status: 'active',
      capability: 'text',
    }) as Array<{ model_id: string; capabilities?: string[] }>;
    const judgeable = rows.filter(judgeCatalogEntry);
    return judgeable.length > 0 ? judgeable[0] : null;
  } catch {
    return null;
  }
}

/**
 * Did the judge fail because the MODEL is gone (HTTP 404/410, "retired",
 * "model not found", "unknown model") rather than the provider being down?
 * Ollama Cloud answers 410 for a retired build. Retrying that model can never
 * succeed, so the scorer falls back to the box's default model instead.
 */
export function isModelLevelJudgeError(err: unknown): boolean {
  const e = err as { status?: number; message?: string } | null;
  if (e?.status === 404 || e?.status === 410) return true;
  return /failed: (404|410)\b|retired|model[^.]{0,40}not found|unknown model|no such model/i.test(String(e?.message ?? ''));
}

/**
 * Judges to try, in order, after the configured one died at the model level:
 * the box's own default model chain (openclaw.json defaults primary, main
 * agent, defaults fallbacks). Same sovereignty rules as the primary pick: a
 * client-owned provider whose key resolves here (never an operator/shared
 * key), never the failed model again, never the WRITER model.
 */
export function judgeFallbackCandidates(failed: JudgeSelection, input: QCScorerInput): JudgeSelection[] {
  const writer = input.writerModel ? nativeModelId(input.writerModel.trim()).toLowerCase() : null;
  const failedNative = nativeModelId(failed.modelId).toLowerCase();
  const out: JudgeSelection[] = [];
  for (const raw of resolveBoxDefaultModelChain()) {
    const i = raw.indexOf('/');
    let slug = i > 0 ? raw.slice(0, i) : 'ollama-cloud';
    let rest = i > 0 ? raw.slice(i + 1) : raw;
    if (slug === 'ollama') slug = isOllamaCloudModel(rest) ? 'ollama-cloud' : 'ollama-local';
    else if (!JUDGE_PROVIDER_PRIORITY.includes(slug)) {
      // Router-prefixed default (e.g. `9router/oc-glm5.3-flash-max/glm-5.3-flash:cloud`):
      // not a CC connector, but a `:cloud` leaf is an Ollama Cloud model the
      // client's OWN Ollama key can call directly.
      const leaf = raw.slice(raw.lastIndexOf('/') + 1);
      if (isOllamaCloudModel(leaf)) { slug = 'ollama-cloud'; rest = leaf; }
    }
    if (!JUDGE_PROVIDER_PRIORITY.includes(slug)) continue;
    const full = `${slug}/${rest}`;
    if (rest.toLowerCase() === failedNative) continue;
    if (writer && writer === rest.toLowerCase()) continue;
    if (out.some((c) => c.modelId === full)) continue;
    const provider = getProvider(slug);
    if (!provider || typeof provider.chatCompletion !== 'function') continue;
    const keyRes = resolveProviderApiKey(provider);
    if (!('found' in keyRes) || !keyRes.found || !keyRes.value) continue;
    out.push({ modelId: full, provider: provider.slug, apiKey: keyRes.value });
  }
  return out;
}

/** One deduped (per from->to per 24h) event + log line when the fallback judge is used. Never throws, never messages the owner. */
function recordJudgeFallback(taskId: string, from: string, to: string, why: string): void {
  console.warn(`[QCScorer] QC judge "${from}" is gone (${why}) — judging on the box default model "${to}" instead`);
  try {
    const marker = `[QC-JUDGE-FALLBACK] ${from} -> ${to}`;
    const seen = queryOne<{ one: number }>(
      `SELECT 1 AS one FROM events WHERE type = 'qc_judge_fallback' AND message LIKE ? AND created_at >= datetime('now', '-1 day') LIMIT 1`,
      [`${marker}%`],
    );
    if (seen) return;
    run(`INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, 'qc_judge_fallback', ?, ?, ?)`, [
      uuidv4(), taskId, `${marker} — configured QC judge model failed at the model level (${why.slice(0, 200)}); QC now runs on the box's own default model. Update QC_JUDGE_MODEL to silence this.`, new Date().toISOString(),
    ]);
  } catch { /* observability only */ }
}

/**
 * Score the task with the selected judge. FIX 14: the judge may run on ANY
 * client-owned provider connector (OpenRouter, OpenAI, Z.AI, Moonshot,
 * MiniMax, Google, xAI, Xiaomi, Ollama Local — or Ollama Cloud, which remains
 * first in priority), always through the owning connector's own
 * chatCompletion. OpenAI-compatible across the set, so one implementation
 * serves every provider. Returns null on any error so the caller can
 * treat it as provider-down (defer + retry). Temperature 0 for a stable verdict.
 */
async function llmScoreViaJudge(
  prompt: string,
  selection: JudgeSelection,
): Promise<JudgeOutcome> {
  const { apiKey, modelId, provider: providerSlug } = selection;
  const maxTokens = resolveJudgeMaxTokens();

  const provider = getProvider(providerSlug);
  if (!provider || typeof provider.chatCompletion !== 'function') {
    return {
      ok: false,
      kind: 'unreachable',
      detail: `no chatCompletion connector registered for provider "${providerSlug}" (judge "${modelId}")`,
    };
  }
  // Every connector in the registry takes the NATIVE model id (registry ids are
  // `<slug>/<native>`); the ollama-cloud raw name keeps any ':cloud' tag — that
  // IS the raw name there.
  const endpoint = provider.slug === 'ollama-cloud'
    ? getOllamaCloudChatEndpoint()
    : `${provider.slug} connector`;
  const rawModel = nativeModelId(modelId);

  // ── UNREACHABLE — and ONLY unreachable ─────────────────────────────────────
  // This try wraps the NETWORK CALL ALONE. It used to wrap the parse too, which
  // is how a perfectly healthy provider's reply got reported as an outage.
  let resp: ChatCompletionResponse;
  try {
    // FIX 14: the owning connector carries the call — same request shape
    // (OpenAI-compatible across the registry), same client-owned key, whatever
    // provider the client actually has.
    resp = await provider.chatCompletion(apiKey, {
      model: rawModel,
      messages: [
        { role: 'system', content: 'You are a precise QC agent. Reply only with valid JSON.' },
        { role: 'user', content: prompt },
      ],
      max_tokens: maxTokens,
      temperature: 0,
    });
  } catch (err) {
    const detail =
      `the judge at ${endpoint} never answered: ${(err as Error).message} ` +
      `(model "${modelId}"). The provider is genuinely UNREACHABLE.`;
    console.warn(`[QCScorer] QC judge UNREACHABLE: ${detail}`);
    return { ok: false, kind: 'unreachable', detail, modelGone: isModelLevelJudgeError(err) };
  }

  // Past this line the provider ANSWERED. Whatever else goes wrong, it is NOT
  // down, and nothing below may ever say that it is.
  const choice = resp?.choices?.[0];
  const finishReason = choice?.finish_reason ?? '(none)';
  const completionTokens = resp?.usage?.completion_tokens;
  // Reasoning models return a third `reasoning` key beside content; it is billed
  // against the SAME completion budget. Not in the OpenAI-compatible interface,
  // so read it defensively — it is the single most diagnostic field we have.
  const message = choice?.message as
    | { role: string; content: string; reasoning?: string }
    | undefined;
  const raw = message?.content?.trim() ?? '';
  const budgetNote =
    `finish_reason=${finishReason}, completion_tokens=${completionTokens ?? 'unknown'}, ` +
    `max_tokens=${maxTokens}`;

  // ── EMPTY RESPONSE — the six-day bug, correctly named ─────────────────────
  if (!raw) {
    const reasoningChars = message?.reasoning?.length ?? 0;
    const detail =
      `the judge "${modelId}" at ${endpoint} ANSWERED, but message.content was EMPTY ` +
      `(${budgetNote}, reasoning_chars=${reasoningChars}). THE PROVIDER IS UP — do not chase ` +
      `routing, addresses or credentials. On a REASONING model this is completion-budget ` +
      `starvation: the hidden reasoning field consumes the whole max_tokens budget and content ` +
      `arrives empty. Raise QC_JUDGE_MAX_TOKENS (default ${QC_JUDGE_MAX_TOKENS_DEFAULT}) or use a ` +
      `non-reasoning judge.`;
    console.warn(`[QCScorer] QC judge EMPTY RESPONSE (provider is UP, NOT down): ${detail}`);
    return { ok: false, kind: 'empty-response', detail };
  }

  // Strip markdown code fences if present
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // ── MALFORMED RESPONSE — never silently swallowed ─────────────────────────
  let parsed: { score: number; pass: boolean; reason: string; gaps: string[]; content_adherence?: boolean | null };
  try {
    parsed = JSON.parse(cleaned) as typeof parsed;
  } catch (err) {
    // finish_reason=length is DEFINITIVE: the reply was cut off by the budget,
    // not malformed by the model. This is the "Unterminated string" signature.
    const truncated = finishReason === 'length';
    const detail =
      `the judge "${modelId}" at ${endpoint} ANSWERED, but its content did not parse as ` +
      `JSON: ${(err as Error).message} (${budgetNote}, content_chars=${cleaned.length})` +
      (truncated
        ? `. finish_reason=length means the reply was CUT OFF by the completion budget — raise ` +
          `QC_JUDGE_MAX_TOKENS (default ${QC_JUDGE_MAX_TOKENS_DEFAULT}).`
        : `. The model returned a complete but non-JSON reply.`) +
      ` THE PROVIDER IS UP — do not chase routing, addresses or credentials.`;
    console.warn(`[QCScorer] QC judge MALFORMED RESPONSE (provider is UP, NOT down): ${detail}`);
    return { ok: false, kind: 'malformed-response', detail };
  }

  const score = typeof parsed.score === 'number' ? Math.max(1, Math.min(10, parsed.score)) : 5;
  return {
    ok: true,
    result: {
      score,
      pass: score >= QC_PASS_THRESHOLD,
      // QC-06: the reason is LLM-authored prose, not a deterministic verdict.
      // Mark it [model-stated] at the source so every downstream surface (board
      // event, Telegram, owner report) shows the owner it is the model's claim,
      // while the numeric score/criteria line stays the authoritative signal.
      reason: typeof parsed.reason === 'string' ? `[model-stated] ${parsed.reason}` : `Score: ${score.toFixed(1)}/10`,
      gaps: Array.isArray(parsed.gaps) ? parsed.gaps.filter((g) => typeof g === 'string') : [],
      scoringPath: 'llm',
      // A40: carry the judge's adherence verdict off the SAME reply. Only an
      // explicit boolean counts — a missing/`null`/malformed field reads as
      // "not judged" (null) and never blocks a done move by itself.
      contentAdherence:
        parsed.content_adherence === true ? true : parsed.content_adherence === false ? false : null,
      // FIX 14: record WHICH judge actually ran — the widened selection means
      // the provider is no longer a constant, so every llm-path verdict carries
      // its judge identity for the board event and the escalation surfaces.
      judgeModel: modelId,
      judgeEndpoint: endpoint,
    },
  };
}

// ---------------------------------------------------------------------------
// Main scorer
// ---------------------------------------------------------------------------

/**
 * Score a task for QC auto-approval.
 *
 * QC-08 (operator decision) — the QC JUDGE runs ONLY on the CLIENT's OWN Ollama
 * Cloud model. Resolution:
 *   1. client judge model = dept QC agent's model OR QC_JUDGE_MODEL, and it MUST
 *      be an Ollama Cloud model (ollama-cloud/… or a :cloud tag); else fail closed
 *   2. JUDGE != WRITER — judge model id must differ from input.writerModel
 *   3. client Ollama Cloud API key (OLLAMA_CLOUD_API_KEY / OLLAMA_API_KEY)
 *   4. no client judge configured → fail CLOSED to human review (heuristic
 *      'no-key'); NEVER an operator/shared paid OpenAI/Google key
 *
 * Falls back to heuristic on any judge error (never throws).
 */
export async function scoreTaskForQC(input: QCScorerInput): Promise<QCResult> {
  // QC-11: hard-fail if any fixture/simulate bypass env var is set in
  // production. Both QC_FIXTURE_JSON_PATH (below) and QC_SIMULATE_PROVIDER_DOWN
  // (further down) would otherwise let a canned "pass" verdict skip real
  // scoring on a live box. No-op in dev/test, so fixtures keep working there.
  assertNoFixtureEnvInProduction();

  // Fixture path for testing — no live cost. Set QC_FIXTURE_JSON_PATH to a JSON
  // file with shape { score, pass, reason, gaps } to force a deterministic result.
  const qcFixturePath = process.env.QC_FIXTURE_JSON_PATH;
  if (qcFixturePath) {
    try {
      const raw = readFileSync(qcFixturePath, 'utf8');
      const fixture = JSON.parse(raw) as { score: number; pass: boolean; reason: string; gaps: string[] };
      const score = typeof fixture.score === 'number' ? Math.max(1, Math.min(10, fixture.score)) : 9;
      return {
        score,
        pass: score >= QC_PASS_THRESHOLD,
        reason: typeof fixture.reason === 'string' ? fixture.reason : `Fixture score: ${score}/10`,
        gaps: Array.isArray(fixture.gaps) ? fixture.gaps : [],
        scoringPath: 'llm',
      };
    } catch {
      // If fixture fails to load, fall through to normal scoring.
    }
  }

  // If no SOP success criteria and no SOP steps — score based on structure only.
  if (!input.sopSuccessCriteria && !input.sopSteps) {
    return {
      score: 7.5,
      pass: false,
      reason: 'No SOP assigned to this task — cannot auto-score against success criteria. Routing to human review.',
      gaps: ['Assign an SOP with success_criteria before auto-scoring is possible.'],
      scoringPath: 'no-criteria',
    };
  }

  const prompt = buildQCPrompt(input);

  // JUDGE-FAILURE vs FAIL-CLOSED: a heuristic fallback means one of two very
  // different things. If the client has NO Ollama Cloud judge model/key
  // configured, this box cannot auto-score → fail CLOSED to human review
  // ('no-key'); we NEVER borrow an operator/shared paid key. If a judge IS
  // configured but the call produced no verdict, DEFER and auto-rescore.
  //
  // The judge-failure branch reports the REAL failure — 'provider-down' ONLY
  // when the provider genuinely never answered, 'judge-empty-response' /
  // 'judge-malformed-response' when it answered and the fault is ours. Calling
  // an empty answer "provider-down" is what cost six days.
  //
  // QC_SIMULATE_PROVIDER_DOWN forces a genuine UNREACHABLE outage (when a judge
  // is configured) for a known outage window or deterministic tests.
  const simulateProviderDown =
    process.env.QC_SIMULATE_PROVIDER_DOWN === '1' ||
    process.env.QC_SIMULATE_PROVIDER_DOWN === 'true';

  // QC-08 (operator decision): the QC JUDGE runs on the CLIENT's OWN Ollama
  // Cloud model — NEVER an operator/shared paid OpenAI/Google key, and NEVER the
  // same model that WROTE the content (JUDGE != WRITER). Fail CLOSED to human
  // review when no client judge is configured; do not silently borrow a key.
  const failClosed = (why: string): QCResult => {
    const h = heuristicScore(input);
    // 'no-key' routes to human review and never auto-approves (see runQCOnReview
    // + QC-02 terminal escalation). It also benefits from the manual-promote lane.
    h.heuristicReason = 'no-key';
    h.reason = `QC judge unavailable — ${why}. Task held for human review; no operator/shared key is ever used as the judge. ${h.reason}`;
    console.warn(`[QCScorer] QC-08 fail-closed (no client judge): ${why}`);
    return h;
  };

  // FIX 14 (presentation rev2): the judge comes from the CLIENT'S OWN
  // providers — Ollama Cloud remains first in priority, but a DeepSeek/
  // OpenRouter/OpenAI/Z.AI-only client now gets a REAL auto-QC instead of the
  // automatic human-review park. Selection is availability-proven (connector
  // + client key + the box's own probed catalog), never an invented model id,
  // never an operator/shared key. Flag PRESENTATION_QC_JUDGE_PROFILE=0 rolls
  // back to the Ollama-Cloud-only behavior verbatim.
  const judge = resolveJudgeSelection(input);
  if (!judge) {
    if (qcJudgeProfileFlagEnabled()) {
      return failClosed(
        'no judge model is available on ANY client-owned provider (configure the dept QC agent model or QC_JUDGE_MODEL to a model on a provider whose key is present here, or have the weekly refresh probe that provider\'s catalog; under the rollback flag PRESENTATION_QC_JUDGE_PROFILE=0 an ollama-cloud / :cloud model is required)',
      );
    }
    return failClosed(
      'no client Ollama Cloud judge model configured (set the dept QC agent model or QC_JUDGE_MODEL to an ollama-cloud / :cloud model)',
    );
  }
  const judgeModel = judge.modelId;

  // JUDGE != WRITER: the judge model must differ from the model that wrote the
  // content it grades. Enforced whenever the writer model is known (optional).
  // FIX 14 compares BOTH shapes (registry-prefixed and native) so a writer
  // named `openrouter/deepseek-v4-pro` cannot judge as `deepseek-v4-pro`.
  if (input.writerModel) {
    const writer = input.writerModel.trim().toLowerCase();
    if (writer === judgeModel.toLowerCase() || writer === nativeModelId(judgeModel).toLowerCase()) {
      return failClosed(`judge model equals writer model (${judgeModel}) — JUDGE != WRITER violated`);
    }
  }

  let failure: { kind: JudgeFailureKind; detail: string };
  let failedJudge: JudgeSelection = judge;
  let judgeModelGone = false;
  if (simulateProviderDown) {
    failure = {
      kind: 'unreachable',
      detail: `QC_SIMULATE_PROVIDER_DOWN is set — a genuine provider outage is being simulated for judge "${judgeModel}".`,
    };
  } else {
    let outcome = await llmScoreViaJudge(prompt, judge);
    if (outcome.ok) return outcome.result;
    // Configured judge's MODEL is gone (retired / unknown): walk the box's own
    // default model chain. Any other failure keeps today's defer path.
    if (outcome.modelGone) {
      const firstDetail = outcome.detail;
      for (const cand of judgeFallbackCandidates(judge, input)) {
        const o = await llmScoreViaJudge(prompt, cand);
        if (o.ok) {
          o.result.judgeFallback = { from: judge.modelId, to: cand.modelId };
          recordJudgeFallback(input.taskId, judge.modelId, cand.modelId, firstDetail);
          return o.result;
        }
        outcome = o;
        failedJudge = cand;
        if (!o.modelGone) break;
      }
    }
    failure = { kind: outcome.kind, detail: outcome.detail };
    judgeModelGone = !!outcome.modelGone;
  }

  // Judge IS configured and a key is present, but the call produced no verdict:
  // DEFER + auto-rescore, bounded, then escalate (see runQCOnReview). Carry the
  // TRUE failure forward — the deferral, the operator log and the escalation all
  // report what actually happened rather than a guessed category.
  const heuristic = heuristicScore(input);
  heuristic.heuristicReason = judgeKindToHeuristicReason(failure.kind);
  heuristic.judgeModel = failedJudge.modelId;
  heuristic.judgeModelGone = judgeModelGone;
  heuristic.judgeEndpoint = failedJudge.provider === 'ollama-cloud'
    ? getOllamaCloudChatEndpoint()
    : `${failedJudge.provider} connector (${failedJudge.modelId})`;
  heuristic.judgeFailureDetail = failure.detail;
  // heuristicScore() hard-codes "no LLM API key configured" in its reason — TRUE
  // on the no-key path, FALSE here: a client judge IS configured, it just failed.
  // Leaving it would append a lie to every deferral and escalation, flatly
  // contradicting the diagnosis above it. Same defect class as the six-day
  // mislabel, so it gets the same treatment: say what actually happened.
  heuristic.reason =
    `Heuristic QC fallback — a client judge IS configured, but the judge call produced no verdict ` +
    `(${judgeFailureLabel(heuristic.heuristicReason)}). Score: ${heuristic.score.toFixed(1)}/10. ` +
    `Human review required.`;
  return heuristic;
}

// ---------------------------------------------------------------------------
// Integration: run QC and write result to events table
// ---------------------------------------------------------------------------

interface TaskRowForQC {
  id: string;
  title: string;
  description: string | null;
  sop_id: string | null;
  department: string | null;
  source: string | null;
  workspace_id: string | null;
  assigned_agent_id: string | null;
  /** Persona assigned at task-creation time (from persona-selector-v2). */
  persona_id: string | null;
  status: string;
  /** Incremented each time a QC-fail re-route is attempted. Capped at QC_MAX_REROUTES. */
  qc_reroute_attempts: number | null;
}

interface SOPRowForQC {
  id: string;
  name: string;
  success_criteria: string | null;
  steps: string | null; // JSON
  department: string | null;
}

interface QCAgentRow {
  id: string;
  name: string;
  model: string | null;
}

/**
 * Resolve the per-department QC agent for a given task.
 *
 * Lookup order (name-agnostic — works for master-orchestrator, general-task,
 * and all 23 operational depts):
 *   1. agents WHERE workspace_id = task.workspace_id AND role_type = 'qc'
 *   2. agents WHERE workspace_id = canonicalSlug(task.department) AND role_type = 'qc'
 *   3. null (heuristic fallback — no QC agent seeded yet)
 *
 * Returns null when role_type column doesn't exist yet (pre-migration-060
 * database) so the heuristic fallback stays active with zero breakage.
 */
function resolveQCAgent(task: TaskRowForQC): QCAgentRow | null {
  try {
    // Check if role_type column exists (guard for pre-migration-060 DBs)
    const cols = queryAll<{ name: string }>('PRAGMA table_info(agents)', []);
    const hasRoleType = cols.some((c) => c.name === 'role_type');
    if (!hasRoleType) return null;

    // 1. Direct workspace_id match
    if (task.workspace_id) {
      const agent = queryOne<QCAgentRow>(
        "SELECT id, name, model FROM agents WHERE workspace_id = ? AND role_type = 'qc' LIMIT 1",
        [task.workspace_id],
      );
      if (agent) return agent;
    }

    // 2. Canonical slug match via task.department
    if (task.department) {
      const canonical = canonicalDeptSlug(task.department);
      // Try workspace id = canonical slug (post-migration-051 layout)
      const agent = queryOne<QCAgentRow>(
        "SELECT id, name, model FROM agents WHERE lower(workspace_id) = ? AND role_type = 'qc' LIMIT 1",
        [canonical],
      );
      if (agent) return agent;
    }

    return null;
  } catch {
    // Any error (missing table, missing column) → no QC agent, use heuristic
    return null;
  }
}

// ---------------------------------------------------------------------------
// PRD 2.11 — Trio resolver
// ---------------------------------------------------------------------------

/**
 * Per-department trio row.  All three role_type agents are required per
 * department; `null` means the agent is missing and the build gate must fail.
 *
 * Devil's Advocate (role_type='devils-advocate') is INTERNAL: it is returned
 * here so the build gate and dispatch logic can verify its existence, but it
 * MUST NOT be exposed to any client-facing query or UI picker.
 */
export interface DeptTrioAgents {
  qc: QCAgentRow | null;
  research: QCAgentRow | null;
  /** INTERNAL — never surface to client UI. */
  devilsAdvocate: QCAgentRow | null;
}

/**
 * Resolve all three trio agents for the given department workspace.
 *
 * Lookup order (mirrors resolveQCAgent):
 *   1. agents WHERE workspace_id = workspaceId AND role_type = <type>
 *   2. agents WHERE lower(workspace_id) = canonicalSlug(deptSlug) AND role_type = <type>
 *   3. null
 *
 * Returns a DeptTrioAgents object where any null member indicates a missing
 * trio agent (build gate / fleet-sweep can treat any null as a failure).
 *
 * Safe on pre-migration-060 DBs: returns { qc: null, research: null,
 * devilsAdvocate: null } when the role_type column doesn't exist yet.
 *
 * @param workspaceId  The workspace.id (preferred — direct FK match)
 * @param deptSlug     The department slug (fallback when workspaceId is null)
 */
export function resolveTrioAgents(
  workspaceId: string | null,
  deptSlug: string | null,
): DeptTrioAgents {
  const empty: DeptTrioAgents = { qc: null, research: null, devilsAdvocate: null };

  try {
    // Guard: role_type column must exist.
    const cols = queryAll<{ name: string }>('PRAGMA table_info(agents)', []);
    if (!cols.some((c) => c.name === 'role_type')) return empty;

    const resolveRole = (roleType: string): QCAgentRow | null => {
      // C3: match EVERY alias spelling of the role, not just CC's own.
      // Skill 23 seeds the research agent as role_type='deep-research'; this
      // resolver matched role_type='research' exactly, so those rows were
      // invisible — which is what convinced the seeder the slot was empty and made
      // it insert a duplicate. Migration 092 canonicalises the existing rows; this
      // keeps the resolver correct if Skill 23 writes the alias again.
      const aliases = Object.keys(TRIO_ROLE_ALIASES).filter(
        (a) => TRIO_ROLE_ALIASES[a] === roleType,
      );
      // An unknown role has no aliases, and `IN ()` is a SQLite syntax error.
      if (aliases.length === 0) return null;
      const placeholders = aliases.map(() => '?').join(',');

      // ORDER BY is load-bearing: a bare LIMIT 1 let SQLite return an ARBITRARY row
      // whenever duplicates existed, so the trio could resolve to a different agent
      // between calls. Oldest-then-id is stable and prefers the richer Skill-23 row.
      // 1. Direct workspace_id match
      if (workspaceId) {
        const row = queryOne<QCAgentRow>(
          `SELECT id, name, model FROM agents
            WHERE workspace_id = ? AND lower(role_type) IN (${placeholders})
            ORDER BY created_at ASC, id ASC LIMIT 1`,
          [workspaceId, ...aliases],
        );
        if (row) return row;
      }

      // 2. Canonical slug match via deptSlug
      if (deptSlug) {
        const canonical = canonicalDeptSlug(deptSlug);
        const row = queryOne<QCAgentRow>(
          `SELECT id, name, model FROM agents
            WHERE lower(workspace_id) = ? AND lower(role_type) IN (${placeholders})
            ORDER BY created_at ASC, id ASC LIMIT 1`,
          [canonical, ...aliases],
        );
        if (row) return row;
      }

      return null;
    };

    return {
      qc: resolveRole('qc'),
      research: resolveRole('research'),
      devilsAdvocate: resolveRole('devils-advocate'),
    };
  } catch {
    return empty;
  }
}

/**
 * Assert that the full trio (qc + research + devils-advocate) exists for the
 * given department. Returns an array of missing role_type strings (empty = all
 * present). Used by the build gate and fleet-sweep checks.
 */
export function getMissingTrioRoles(
  workspaceId: string | null,
  deptSlug: string | null,
): string[] {
  const trio = resolveTrioAgents(workspaceId, deptSlug);
  const missing: string[] = [];
  if (!trio.qc) missing.push('qc');
  if (!trio.research) missing.push('research');
  if (!trio.devilsAdvocate) missing.push('devils-advocate');
  return missing;
}

// ---------------------------------------------------------------------------
// §4 — Acceptance criteria derivation
// ---------------------------------------------------------------------------

/**
 * A structured acceptance criterion for an artifact task.
 *
 * Derived ONCE at task creation from the request text.
 * Stored as JSON in tasks.qc_acceptance_criteria.
 */
export interface AcceptanceCriterion {
  id: string;
  description: string;
  /**
   * 'existence' | 'valid_image' | 'min_resolution' | 'vision_match'
   * | 'language_match' | 'numeric_fidelity' | 'custom'
   *
   * language_match (AF-LANG, v4.45.0): for presentation/deck/image deliverables,
   * the rendered text must be legible and in the expected (Latin/English) script.
   * Auto-fails on non-Latin/CJK/garbled glyphs so the deck is re-rendered.
   *
   * numeric_fidelity (AF-NUM, v4.46.0): for presentation/deck/image deliverables,
   * every money/currency amount that the render SHOWS must appear in (or be
   * consistent with) that deliverable's intended spec copy. Catches the slide-39
   * failure mode where a render fabricated per-line dollar figures ($1,197) that
   * are not in the spec copy and contradict other slides ($997). Fail-closed.
   *
   * spelling_fidelity (AF-SPELL, v4.47.0): for presentation/deck/image
   * deliverables, every WORD/acronym the render SHOWS must match the spec copy
   * spelling, a known acronym, or a common word. Catches the misspelled-acronym
   * failure mode where spec `ZHC` rendered as `ZCH` and AF-LANG passed it (the
   * glyphs were legible English). Fail-closed.
   *
   * pipeline_complete (AF-PIPELINE-COMPLETE, v4.48.0): for presentation/deck
   * deliverables, the Presentations-department pipeline records that PROVE the
   * deck went through research → copy → image QC → media-librarian GHL upload
   * must EXIST on disk before the deck task can move review→Done. Catches the
   * operator-shortcut failure mode (hand-fed slides.json → build_deck.py →
   * .pptx) that skipped research, the copy/image QC gates, and the GHL media
   * upload entirely. If those records are absent the deck is NOT done.
   * Fail-closed: a missing/unreadable run dir blocks (it cannot be PROVEN
   * complete). Required records: (1) a completed research brief, (2) a copy or
   * image QC log, (3) a GHL media-upload record (ghl_media_id / ghl_folder_id in
   * media_library.json).
   *
   * coverage (AF-COVERAGE, v4.49.0): for presentation/deck deliverables, the
   * assembled deck must NOT silently COMPRESS/cap the client's content. The
   * Director derives a content-driven slide_count_target from the source
   * (transcript/brief) and records it in the run dir's intake.json /
   * mission_prd.json. AF-COVERAGE reads that target plus any
   * client_requested_slide_cap and the deck's ACTUAL slide count, then:
   *   - FAILS when the actual count is materially BELOW the target (< 90%) AND
   *     no client_requested_slide_cap explains it (the builder under-produced).
   *   - FAILS when the target itself is implausibly low for a LARGE source
   *     (> ~1500 source lines and target < 20 slides) with NO cap on record
   *     (suspected upstream compression of the target).
   *   - PASSES when the deck meets/exceeds its content-driven target, OR when a
   *     client_requested_slide_cap is on record and the count honors it (an
   *     explicit client limit is allowed). Catches the failure mode where a
   *     ~2800-line transcript that warranted ~30-62 slides was compressed into
   *     12. Fail-closed: an unreadable/missing run dir or absent target blocks.
   */
  type: 'deliverable_registered' | 'existence' | 'valid_image' | 'min_resolution' | 'vision_match' | 'language_match' | 'numeric_fidelity' | 'spelling_fidelity' | 'pipeline_complete' | 'coverage' | 'custom';
  /** Extra params: resolution threshold, vision prompt, expected language, etc. */
  params?: Record<string, unknown>;
}

/**
 * Derive acceptance criteria from a one-line owner request.
 *
 * Rules (§4):
 *   - Terse request → terse criteria.  That is correct, not lax.
 *   - For image tasks: always includes existence + valid_image + vision_match.
 *   - vision_match criterion carries the original request as the match subject.
 *   - min_resolution added when the request mentions "high-quality" or "large".
 *
 * This function is deterministic (no LLM call) so it can be called at task
 * creation time without latency cost.
 */
/**
 * KAN-003: strip machine-written audit annotations, provenance trailers,
 * prior-state history, URLs and filesystem paths from task text BEFORE
 * image/deck detection.
 *
 * Every QC kickback, cap block and stale-sweep handback is PREPENDED to
 * `tasks.description`, so after a few loops the description is mostly audit
 * history. Raw text then matches the image/deck regexes on words the owner
 * never wrote — `valid_image` / `language_match` inside a pasted QC gap list,
 * `concept deck at <path>` inside a PRIOR-STATE already-produced note — and
 * derive mints render gates (AF-LANG / AF-NUM / AF-SPELL / pipeline /
 * coverage) for a markdown-only card. Those gates fail closed (2.8/10 →
 * QC-UNROUTEABLE → blocked) on work that was never a render.
 *
 * Detection text only — the stored description is untouched.
 *
 * ponytail: marker list is EN-only and audit-format-specific; if briefs gain
 * new machine prefixes, add them here — or split stored provenance/history
 * into their own columns so detection never sees them.
 */
export function cleanDetectionText(title: string, description?: string | null): string {
  const combined = [title, description].filter(Boolean).join('\n');
  // QR-007: a handback field line (Problem/Tried/Needs/Suggested dept) is
  // machine-written ONLY underneath its machine header, and every writer
  // emits the two together, header first:
  //   qc-scorer.ts `runQCOnReview`  `[QC-NO-ARTIFACT HANDBACK] <ts>` + fields
  //   return-to-orchestrator/route.ts `POST`  `[HANDBACK #n/m] <ts>` + fields
  //   stale-task-sweep.ts `returnToOrchestrator`  `[STALE-RETURN] <ts>` + fields
  // Dropping those four words on sight also deleted OWNER prose ("Needs:
  // update pricing $997/mo"), which then vanished from the AF-NUM/AF-SPELL
  // spec copy and from gate detection. So the field run is only stripped
  // while it is inside a machine block: header seen, and no blank / `---` /
  // owner line since. A line with no header above it survives.
  //
  // QR-016 / REVR-030 F2: block membership is NOT "any number of field-shaped
  // lines". Every real writer emits a CLOSED, ORDERED field set — Problem,
  // Tried, Needs, Suggested dept — each at most once, in that order:
  //   qc-scorer.ts `structuredHandbackNote`   Problem / Tried / Needs / Suggested dept
  //   return-to-orchestrator/route.ts `POST`  Problem / Tried / Needs / Suggested dept
  //   stale-task-sweep.ts `returnToOrchestrator`  Problem / Tried / Needs
  // So membership requires the canonical order with no repeat. An owner line
  // that merely LOOKS like a field after an unterminated run ("Needs: a real
  // image please.") either repeats a field already seen or breaks the order,
  // and it survives. Previously the reader judged only the NEXT line's shape,
  // so such a line was deleted and its render demand was lost (tip render 0
  // where the base rendered 5).
  const MACHINE_BLOCK_HEADER = /^\[(STALE-RETURN|QC-[^\]]*|RETURN|HANDBACK)/;
  const MACHINE_FIELD_ORDER = ['Problem:', 'Tried:', 'Needs:', 'Suggested dept:'];
  const machineFieldIndex = (t: string): number => {
    const low = t.toLowerCase();
    return MACHINE_FIELD_ORDER.findIndex((f) => low.startsWith(f.toLowerCase()));
  };
  let inMachineBlock = false;
  let lastFieldIndex = -1;
  const lines = combined.split('\n').filter((line) => {
    const t = line.trim();
    if (!t) {
      inMachineBlock = false;
      return false;
    }
    if (MACHINE_BLOCK_HEADER.test(t)) {
      inMachineBlock = true;
      lastFieldIndex = -1;
      return false;
    }
    if (inMachineBlock) {
      const idx = machineFieldIndex(t);
      if (idx > lastFieldIndex) {
        lastFieldIndex = idx;
        return false;
      }
      inMachineBlock = false;
    }
    if (/^---\s*$/.test(t)) return false;
    return true;
  });
  let text = lines.join('\n');
  // Inline audit verdicts appended mid-line by the kickback / cap-block paths
  // (append, not newline-bracket, so the line filter above never sees them).
  // Gap text pasted here carries standalone trigger words the owner never
  // wrote ("File is a valid image ...", "Deck pipeline records ...").
  text = text.replace(/\[(QC-FAIL|QC-BLOCKED|QC-CAP-ALERT)[^\n]*/gi, ' ');
  text = text.replace(/QC-UNROUTEABLE:[^.]*\./gi, ' ');
  text = text.replace(/Failed QC \d+x[^.]*\./gi, ' ');
  text = text.replace(/\bscore \d+(\.\d+)?\/10[^.]*\./gi, ' ');
  // URLs + path tokens FIRST: extensions inside paths (deck.pptx) must not
  // count as types, and stripping them first lets the provenance sentence
  // patterns below match cleanly ("PRIOR STATE: concept deck at <path>
  // already produced" would otherwise leave "pptx already produced" behind
  // after the sentence cut at the path's first period).
  text = text.replace(/https?:\/\/\S+/gi, ' ');
  // QZ-001: which slash tokens are owner PROSE? QR-013 (9b3cbcf01) split every
  // single-slash token that was not obviously a path, so the halves of a mime
  // type or of a relative path reached the detector regexes below:
  // `image/png`, `outputs/deck`, `notes/slides` mint image/deck render gates
  // for a card whose owner named a transfer format or a folder (REVL-016-D1) —
  // measured 10.0 PASS -> 6.3/4.2 FAIL on legitimately delivered .md work.
  //
  // The measured class boundary is NOT the slash. Of every slash token the W36
  // lenses recorded, the only prose class whose halves are gate-bearing is the
  // resolution class (`1080/4k`, `hd/4k`, `hd/4k/render`); every other slash
  // prose (`and/or`, `N/A`, `24/7`) has gate-free halves, so splitting it and
  // dropping it derive byte-identical criteria (REVR-020 41-token matrix). So a
  // slash token is kept as prose only when it reads as a resolution phrase, and
  // dropped otherwise — which is gate-neutral for the prose it removes and is
  // the fix for the mime / relative-path class:
  //   · path shapes always drop: leading `/`, drive prefix, a `//` run, a `.`
  //     or `..` segment, an extension-bearing segment (`deck.pptx`,
  //     `shots/1080/hero.png`), a dotted path/host segment (`cdn.example.com`)
  //   · single slash: admit on ONE resolution word (`1080/4k.v2`, `1.5x/1080`,
  //     `v1.2/1080`, `x.com/4k`) — the dot no longer disqualifies prose
  //     (REVR-020-R1: it made slash prose 10.0 PASS where its spaced-out
  //     control scored 6.7 FAIL)
  //   · multi-slash chain: admit on TWO (`hd/4k/render`) — a lone resolution
  //     word inside a longer chain (`a/b/c/1080`) is path scaffolding
  // Measured scope of the symmetry this buys, stated precisely because the
  // broader claim is false: WITHIN the resolution-prose class the slash form and
  // its spaced-out control derive IDENTICAL criteria (28 of 41 fuzz tokens,
  // including `1080/4k`, `1080/4k.v2`, `1.5x/1080`, `v1.2/1080`, `x.com/4k`,
  // `hd/4k/render`, `render/1080`) — so for prose, a slash neither creates nor
  // deletes a render gate. For path and mime shapes the drop is DELIBERATE, and
  // the two forms are not the same input written two ways: `a/deck` drops the
  // deck gates that the spaced sentence "Deliver a deck asset." mints, and
  // `deck.pptx/1080` drops the gates "Deliver deck.pptx 1080 asset." mints — the
  // spaced forms name a deck in prose while the slash forms name a PATH. Those
  // 13 divergences are the requirement, not a residue.
  const RESOLUTION_WORD = /\b(high.?quality|large|high.?res|hd|4k|1080|resolution)\b/gi;
  const PATH_SEGMENT = /^\.{1,2}$|\.{2,}|\.(png|jpe?g|gif|svg|webp|bmp|tiff?|pdf|pptx?|docx?|xlsx?|key|md|txt|csv|mp[34]|mov|wav|zip|json|ya?ml|html?)$/i;
  text = text
    .split(/\s+/)
    .flatMap((tok) => {
      if (!tok) return [];
      if (!tok.includes('/')) return [tok];
      const probe = tok.replace(/[.,;:!?)"']+$/, '');
      if (!probe.includes('/')) return [tok];
      const slashes = (probe.match(/\//g) ?? []).length;
      const segments = probe.split('/').filter(Boolean);
      const pathShaped =
        probe.startsWith('/') ||
        /^[A-Za-z]:\//.test(probe) ||
        probe.includes('//') ||
        segments.some((s) => PATH_SEGMENT.test(s));
      const resolutionWords = (segments.join(' ').match(RESOLUTION_WORD) ?? []).length;
      if (pathShaped || resolutionWords < (slashes > 1 ? 2 : 1)) return [];
      const parts = segments.length > 0 ? segments : [probe];
      const tail = tok.slice(probe.length); // trailing punctuation, reattached
      parts[parts.length - 1] += tail;
      return parts;
    })
    .join(' ');
  // Prior-state history is provenance, never the current brief.
  text = text.replace(/\bPRIOR STATE:[^.]*\./gi, ' ');
  text = text.replace(/\bArtifacts?\s+already\s+(produced|delivered|shipped|completed|attached)[^.]*\./gi, ' ');
  // Rework-reuse trailer appended by the kickback path (`reuseInstruction`,
  // qc-scorer.ts:285) — names files the last attempt left, not new render
  // intent:
  //   "\n\nAlready delivered and STILL VALID[ —|-] do NOT regenerate: <paths>. ..."
  //
  // QR-016 / REVR-030 F1: the strip is anchored to the TRAILER SHAPE, never to
  // the words alone. The previous pattern was /\bAlready\s+(delivered|produced|
  // shipped|completed|attached)\b[^.]*\./i, which deleted OWNER sentences that
  // open the same way ("Already delivered a banner last week. Please update
  // it.") along with the render demand they carried — tip render 0 against the
  // base's 5/6/deck-2 on identical inputs. The trailer's own continuation
  // ("Re-register each one ...") goes with it; the strip stops at the sentence
  // that ends the instruction, so owner prose that follows survives.
  //
  // REVL-026-R2-F1: FAIL-OPEN at end of input. The `|$` alternative in the
  // original pattern let an UNTERMINATED occurrence swallow every character to
  // the end of the description — including a real render demand written after
  // it. Measured at the tip: "…STILL VALID - do NOT regenerate: /out/a.png.
  // Please add a 4k banner image." scored render 0 (demand eaten); the
  // terminated writer shape scored 6. The strip REQUIRES the declared trailer
  // terminator now, so it matches only the trailer the in-repo writer
  // (`reuseInstruction`, above) always emits in full. Unterminated owner prose
  // survives. Dropping the `|$` alternative was NOT the whole fix: the
  // `[\s\S]*?` span still ran from an opener to the NEXT terminator, so OWNER
  // prose sitting between an opener and a later terminator was deleted anyway
  // (REVL-026-R2-F2). Measured at the tip: an opener whose span reached a later
  // terminator collapsed 223 chars to 18 with the demand gone, and a SINGLE
  // opener sufficed — a second opener was never required.
  //
  // F-R4-1 / REVS-027 F-A: span is the writer's own block, byte-contiguous
  // with what `reuseInstruction` (above) appends, as that text reaches
  // this point in the pipeline: opener sentence (`Already delivered and
  // STILL VALID — do NOT regenerate:`), then the writer's continuation —
  // `Re-register each one for [this] attempt (POST [/api/tasks/<id>/
  // deliverables] with the same path) so it counts [as] this attempt's
  // output. Produce ONLY [what] the gaps above name.` — in writer order,
  // with NO content wildcard between parts (whitespace runs only). The
  // continuation's absolute paths have already been removed by the
  // URL/path-token stage above, so the text
  // here carries `(POST with the same path)`; the literal path form stays
  // admitted in case that stage ever stops stripping it.
  // Every part must appear in writer order, so nothing except a tail the
  // writer itself emitted can be consumed (over-retain only): a bare
  // "Re-register each one", a truncated continuation, a lone terminator,
  // an unterminated opener, and a demand sitting between opener and
  // terminator each leave every character in place. The genuine writer
  // block still strips whole, and two concatenated genuine blocks strip
  // both.
  text = text.replace(
    /\bAlready\s+(delivered|produced|shipped|completed|attached)(?:\s+and)?\s+STILL\s+VALID\b\s+[\u2014\u2013-]\s+do\s+NOT\s+regenerate:\s+Re-register\s+each\s+one\s+for(?:\s+this)?\s+attempt\s+\(POST\s+(?:\/api\/tasks\/[^)\s]+\/deliverables\s+)?with\s+the\s+same\s+path\)\s+so\s+it\s+counts(?:\s+as)?\s+(?:this\s+)?attempt['\u2019]s\s+output\.\s+Produce\s+ONLY(?:\s+what)?\s+the\s+gaps\s+above\s+name\./gi,
    ' ',
  );
  return text.replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// ART-001: select render gates from the SHIPPED artifact type, not the brief.
//
// deriveAcceptanceCriteria mints gates from request TEXT. Text lies: audit
// history, prior-state notes, paths and aspirational words ("deck", "slide",
// "render") mint valid_image / vision_match / AF-LANG / AF-NUM / AF-SPELL /
// pipeline_complete / coverage for a card whose only artifact is a .md
// concepts doc. Those gates fail closed on markdown, so the card burns its
// reroute budget on checks its artifact type can never answer (the
// badge-journey-week1-concepts shape: 2.8/10 QC-UNROUTEABLE loop).
//
// criteriaForManifest narrows text-derived criteria to the gates the manifest
// can answer: image-class gates stay only with a valid image item, deck-class
// gates only with a valid deck file (.pptx/.pdf/.key). Baseline
// (deliverable_registered) + existence always stay — a markdown artifact draws
// markdown-appropriate checks and keeps SOP-rubric content review (Mode A),
// never vision/slide-count gates. Genuine failures survive: no deck file on a
// deck card still fails content review, evidence, and cert gates; stripping a
// gate the artifact cannot answer is not passing it.
//
// ponytail: .pdf counts as deck-shaped (matches the AF-I14 convention); a pdf
// REPORT on a slide-mentioning card keeps deck gates. Split report-pdf from
// deck-pdf when a case proves it matters.
const IMAGE_GATE_TYPES: ReadonlySet<string> = new Set([
  'valid_image',
  'min_resolution',
  'vision_match',
  'language_match',
  'numeric_fidelity',
  'spelling_fidelity',
]);
const DECK_GATE_TYPES: ReadonlySet<string> = new Set(['pipeline_complete', 'coverage']);

/** True when the manifest holds a valid image artifact. File-local: the only
 * callers are the fail-closed guards in criteriaForManifest below. */
function manifestHasImageArtifact(manifest: DeliverableManifestItem[]): boolean {
  return manifest.some((m) => m.valid && m.type === 'image');
}

/** True when the manifest holds a valid deck file. File-local, as above. */
function manifestHasDeckArtifact(manifest: DeliverableManifestItem[]): boolean {
  return manifest.some((m) => m.valid && !!m.path && /\.(pptx|pdf|key)$/i.test(m.path));
}

/**
 * Narrow text-derived criteria to the gates the shipped artifacts can answer.
 * Pure. Null/empty manifest returns criteria unchanged (no evidence to select
 * from; invariant A owns that shape).
 *
 * QZ-001 MEASURED REACHABILITY. This function is IDENTITY on every derivable
 * criteria set — it never strips anything. Measured at the tip: an exhaustive
 * 12,282-combination sweep (all 2,047 non-empty subsets of the 11 criterion
 * types x 6 manifest shapes) produced 0 strip events, output always equal to
 * input. The reason is structural, not incidental: `demandsImage` and
 * `demandsDeck` are computed over the same array being filtered, so a criterion
 * can only reach a clause when its OWN type is in that set — which makes the
 * clause's `!demandsX` conjunct false by construction. Both clauses are
 * therefore unreachable-true, and the two `return false` lines below are
 * retained ONLY as fail-closed guards for a future derivation that re-opens an
 * existence-only residue; they are not live narrowing. Do not read them as
 * evidence that stripping happens here. The genuine narrowing this function was
 * built for now happens upstream, in deriveAcceptanceCriteria: detection runs on
 * KAN-003's cleaned text and QZ-001's resolution-only slash admission, so a
 * markdown card never derives render gates to strip in the first place. The
 * QR-010 hole (3dec3ac31) is closed on that side — an image-demanding card still
 * derives the full image set and still FAILs on `valid_image` when no image
 * shipped (measured 6.3 FALSE); do not "fix" this function by removing the
 * `!demandsImage` conjunct, which would re-open it.
 */
export function criteriaForManifest(
  criteria: AcceptanceCriterion[],
  manifest: DeliverableManifestItem[] | null,
): AcceptanceCriterion[] {
  if (!manifest || manifest.length === 0) return criteria;
  const hasImage = manifestHasImageArtifact(manifest);
  const hasDeck = manifestHasDeckArtifact(manifest);
  if (hasImage && hasDeck) return criteria;
  // QR-001: the DECK gates are never stripped. Deriving them from request text
  // already means the card demands a deck deliverable, so a missing deck file is
  // a genuine FAIL — not "a gate the artifact cannot answer". Stripping them
  // left a deck-class card with no deck file holding exactly
  // {deliverable_registered, existence}; `existence` is not
  // `deliverable_registered`, so the caller's render-gate test read that residue
  // as "real gates present" and the existence-only checklist passed a merely-
  // reachable .md 10/10 — where base adc4398b4543568f63de5514f2f094b7a42df5cc
  // FAILed the same case on the genuine deck gates (pipeline_complete /
  // coverage, both fail-closed with no deck artifact path). The narrowing must
  // not manufacture render-gate presence out of a set that stripping emptied.
  //
  // QZ-001: the clauses below are UNREACHABLE-TRUE, and the two comments that
  // used to sit here claimed narrowing this function cannot perform. Measured
  // at the tip: 12,282 combinations (all 2,047 non-empty subsets of the 11
  // criterion types x 6 manifest shapes) -> 0 strip events, output always equal
  // to input. `demandsDeck` / `demandsImage` are computed over the array being
  // filtered, so a criterion of type X only reaches its clause when X is in the
  // set, making `!demandsX` false by construction. The lines stay as
  // fail-closed guards for a future derivation that re-opens an existence-only
  // residue — they are NOT live narrowing and must not be cited as evidence that
  // stripping happens here. The genuine selection happens upstream:
  // deriveAcceptanceCriteria detects on KAN-003's cleaned text with QZ-001's
  // resolution-only slash admission, so the ART-001 markdown shape (a concepts
  // .md card, no image/deck word in the brief) derives the baseline criterion
  // alone and takes Mode A content review with the manifest attached — measured
  // score 10 pass=true on a reachable .md, where the tip scored 6.3 FALSE on the
  // full image set. QR-010 mirrors the rule to the image half: deriving image
  // gates from request text already means the card demands an image deliverable,
  // so a missing image is a genuine FAIL — not "a gate the artifact cannot
  // answer". Measured after this repair: an image-demanding card with no image
  // still derives all 7 image criteria and still FAILs 6.3 on `valid_image`.
  const demandsDeck = criteria.some((c) => DECK_GATE_TYPES.has(c.type));
  const demandsImage = criteria.some((c) => IMAGE_GATE_TYPES.has(c.type));
  return criteria.filter((c) => {
    if (IMAGE_GATE_TYPES.has(c.type) && !hasImage && !demandsImage) return false;
    if (DECK_GATE_TYPES.has(c.type) && !hasDeck && !demandsDeck) return false;
    return true;
  });
}

export function deriveAcceptanceCriteria(
  title: string,
  description?: string | null,
): AcceptanceCriterion[] {
  // KAN-003: detect on CLEANED text only. Raw descriptions accumulate audit
  // history (QC kickbacks, cap blocks, stale handbacks), URLs and filesystem
  // paths — all of which contain words the owner never wrote ("valid_image",
  // "language_match", "concept deck at <path>") that mint render gates for a
  // markdown-only card. The stored description is untouched; only detection
  // sees the cleaned text.
  const detectionSource = cleanDetectionText(title, description);
  const text = detectionSource.toLowerCase();

  // Detect image / deck tasks. Decks/presentations are artifact tasks too — they
  // ship rendered slide images + a .pptx and must carry the AF-LANG/AF-NUM/
  // AF-SPELL render gates AND (deck-only) the AF-PIPELINE-COMPLETE gate.
  //
  // QZ-001 / REVP-018-F1: the bare verb `render` is deliberately NOT in this
  // list. It names the ACTION, not the deliverable, and every real image brief
  // names its artifact (image / logo / banner / png / graphic / illustration /
  // thumbnail / duck / draw / "generate|create ... image"), all still here — so
  // dropping it costs no genuine image detection. What it cost was the ART-001
  // markdown shape: "Ops report render" / "Render the weekly ops report as a
  // markdown file for the team." matched on the verb alone, minted the full
  // image gate set, and — because hasRenderGates then reads true — skipped
  // Mode A content review and failed the legitimately-delivered .md 6.3 on
  // `valid_image`, burning qc_reroute_attempts to cap (measured tip c1633e799:
  // 6.3 FALSE; with `render` removed the card derives baseline only and takes
  // Mode A content review, which is ART-001's stated intent).
  const isImageTask =
    /\b(image|picture|photo|png|jpg|jpeg|gif|illustration|graphic|logo|banner|thumbnail|duck|draw|generate.*image|create.*image)\b/.test(text);
  const isDeckTask = describesDeckDeliverable(title, detectionSource);

  // ── BASELINE CRITERION — applies to EVERY task, no exceptions (T0-01) ──────
  // This function used to `return []` here for anything that was not an image
  // or a deck. That empty array was the defect. Its caller computes
  // `isArtifactTask = deriveAcceptanceCriteria(...).length > 0`, so empty
  // criteria meant "not an artifact task", which skipped the no-artifact
  // invariant, which dropped scoring into description-only mode — where the
  // judge read the prose the executing agent had itself written and could score
  // it ≥8.5. Document, book, manuscript, report, operations, VIDEO and
  // content-writer tasks all landed there, because none of them match the
  // image or deck regex. The exemption was never a decision about those task
  // types; it was the default that applied to everything nobody had enumerated.
  //
  // FAIL-CLOSED, and specifically NOT "derive semantic criteria per task type".
  // A derived per-type criterion has to be inferred from the same task text the
  // agent wrote, by the same class of model, which reintroduces the failure one
  // level up: a mis-derived criterion is an exemption wearing better clothes.
  // The baseline instead asserts something a model cannot argue with and did
  // not author — whether a deliverable was registered and is reachable. It also
  // needs no taxonomy, so it cannot be escaped by a task type nobody thought of,
  // which is precisely how video and content-writer tasks got out.
  //
  // This is not a new demand on agents: renderWriteBackInstructions()
  // (src/lib/mc-auth.ts) already tells every dispatched task, of every type,
  // "you MUST ... Register deliverable: POST /api/tasks/<id>/deliverables".
  // The instruction was always given. Only the enforcement was missing.
  const criteria: AcceptanceCriterion[] = [
    {
      id: 'deliverable_registered',
      description:
        'At least one deliverable is registered against this task and is reachable ' +
        '(a file that exists and is non-empty, or a valid http(s) URL for work that ' +
        'lives in another system)',
      type: 'deliverable_registered',
    },
  ];

  if (!isImageTask && !isDeckTask) {
    // Non-image / non-deck (document / report / operations / video / content)
    // task: the baseline evidence criterion is the whole checklist. Rendered-
    // pixel gates (vision/language/spelling/numeric) are meaningless for a
    // document and are deliberately not fabricated for it.
    return criteria;
  }

  criteria.push(
    {
      id: 'existence',
      description: 'Artifact file exists and is non-empty',
      type: 'existence',
    },
    {
      id: 'valid_image',
      description: 'File is a valid image (correct magic bytes, non-zero size)',
      type: 'valid_image',
    },
  );

  // High-quality / large mentions → min resolution
  if (/\b(high.?quality|large|high.?res|hd|4k|1080|resolution)\b/.test(text)) {
    criteria.push({
      id: 'min_resolution',
      description: 'Image meets minimum resolution (width ≥ 512, height ≥ 512)',
      type: 'min_resolution',
      params: { minWidth: 512, minHeight: 512 },
    });
  }

  // Vision match: does the image depict what was requested?
  const subjectText = detectionSource;
  criteria.push({
    id: 'vision_match',
    description: `Image depicts the requested subject: "${subjectText}"`,
    type: 'vision_match',
    params: { subject: subjectText },
  });

  // AF-LANG language gate (v4.45.0): rendered text must be legible and in the
  // expected script (Latin/English unless the request asks otherwise). This
  // catches the garbled-CJK / mojibake failure mode where an image "passes"
  // vision_match on subject but renders unreadable text on the slide.
  const langMatch = /\b(spanish|french|german|portuguese|italian|chinese|mandarin|japanese|korean|arabic|hebrew|russian|hindi|cyrillic|in\s+(?:[a-z]+ese|[a-z]+ian))\b/.exec(text);
  const expectedLanguage = langMatch ? langMatch[0] : 'english';
  criteria.push({
    id: 'language_match',
    description: `Rendered text is legible and in the expected language/script (${expectedLanguage}); no garbled, mojibake, or unintended non-Latin/CJK glyphs`,
    type: 'language_match',
    params: { expectedLanguage },
  });

  // AF-NUM numeric-fidelity gate (v4.46.0): every money/currency amount that the
  // RENDER shows must appear in (or be consistent with) the intended spec copy.
  // This catches the slide-39 failure mode where a deck rendered fabricated
  // per-line dollar figures ($1,197 / $1,197 / $1,097) that are NOT in the spec
  // copy and CONTRADICT sibling slides ($997 / $997 / $1,497) — yet AF-LANG
  // passed because the glyphs were perfectly legible English. The spec copy is
  // the full intended brief for the deliverable (title + description); the OCR'd
  // render money tokens are diffed against it. Any rendered money amount not in
  // the spec is a HARD FAIL. Carries the spec copy so the comparison is
  // self-contained (no extra plumbing through the manifest).
  // QR-007: the spec copy is the OWNER'S brief, so it is built from the raw
  // title+description — the same expression cleanDetectionText consumes — not
  // from its cleaned output. Cleaning exists to stop audit words MINTING gates
  // (KAN-003); it is not a licence to compare a render against a brief with the
  // owner's own lines deleted. On cleaned text, an owner line shaped like a
  // handback field ("Needs: update pricing to $997/mo") disappeared from the
  // spec, so a render printing exactly the owner's $997/$11,964 was reported
  // fabricated by AF-NUM (REVL-006 D2; measured base pass=true vs tip
  // pass=false). Detection still reads the cleaned text.
  const specCopy = [title, description].filter(Boolean).join('\n');
  criteria.push({
    id: 'numeric_fidelity',
    description:
      'Every money/currency amount shown in the render appears in (or is consistent with) the intended spec copy; no fabricated or contradictory dollar figures',
    type: 'numeric_fidelity',
    params: { specCopy },
  });

  // AF-SPELL spelling/acronym gate (v4.47.0): every WORD/acronym the render shows
  // must match the spec copy spelling, a known acronym, or a common word. Catches
  // the misspelled-acronym failure mode (spec ZHC rendered as ZCH) that AF-LANG
  // passed because the glyphs were legible English and AF-NUM ignores non-money
  // tokens. Carries the same spec copy as AF-NUM so the OCR'd render words can be
  // diffed against the brief without extra plumbing.
  criteria.push({
    id: 'spelling_fidelity',
    description:
      'Every word/acronym shown in the render matches the intended spec copy spelling (case/emphasis-insensitive), a known acronym, or a common dictionary word; no misspelled or garbled words/acronyms',
    type: 'spelling_fidelity',
    params: { specCopy },
  });

  // AF-PIPELINE-COMPLETE pipeline-completeness gate (v4.48.0): for DECK /
  // PRESENTATION deliverables only, require the Presentations-department
  // pipeline records that PROVE the deck went through the real flow (research →
  // copy → image QC → media-librarian GHL upload). This catches the operator
  // shortcut (hand-fed slides.json → build_deck.py → .pptx) that bypassed the
  // entire pipeline: no research brief, no copy/image QC log, and no GHL media
  // upload. The required records are looked up on disk at evaluation time
  // (the run dir is resolved from the deck artifact path); if any is absent the
  // deck is NOT done. Fail-closed: an unreadable/missing run dir blocks too.
  // KAN-003: deck-only gates key on the SAME cleaned-text verdict as the
  // image/deck split above (isDeckTask), never on raw description. Raw text
  // accumulates PRIOR-STATE already-produced notes ("concept deck at <path>")
  // that would otherwise mint pipeline_complete/coverage for a card the
  // cleaned split already ruled non-deck — including a genuine IMAGE task,
  // which must carry render gates but no deck-pipeline gates.
  if (isDeckTask) {
    criteria.push({
      id: 'pipeline_complete',
      description:
        'Deck pipeline records present on disk: a completed research brief, a copy/image QC log, and a GHL media-upload record (ghl_media_id / ghl_folder_id in media_library.json). Absent records ⇒ deck is NOT done',
      type: 'pipeline_complete',
    });

    // AF-COVERAGE coverage gate (v4.49.0): for DECK / PRESENTATION deliverables
    // only, the assembled deck must honor the Director's content-driven
    // slide_count_target — it must NOT silently compress/cap the client's
    // content. The target + any client_requested_slide_cap + the source size
    // are read on disk at evaluation time (the run dir is resolved from the deck
    // artifact path), and the deck's ACTUAL slide count is taken from the
    // manifest. A materially-undersized deck with no client cap on record is a
    // HARD FAIL. Fail-closed: an unreadable/missing run dir or absent target
    // blocks (a compressed deck cannot be PROVEN complete).
    criteria.push({
      id: 'coverage',
      description:
        "Deck slide count honors the Director's content-driven slide_count_target (≥ 90% of target) — the deck does NOT silently compress/cap the client's content. An undersized deck with no client_requested_slide_cap on record ⇒ deck is NOT done",
      type: 'coverage',
    });
  }

  return criteria;
}

// ---------------------------------------------------------------------------
// AF-NUM — numeric / currency copy-fidelity gate (v4.46.0)
// ---------------------------------------------------------------------------

/**
 * Extract the SET of money/currency amounts from a block of text.
 *
 * Recognises `$1,197`, `$5,000`, `$5000`, `$2,500.00`, and the endpoints of a
 * range like `$150-$300` / `$150–$300`. Normalises every match to a plain
 * integer-or-decimal cents-free number string so that `$5,000`, `5000`, and
 * `$5000` all collapse to the SAME canonical token `5000`. Trailing `.00` is
 * dropped; genuine cents (e.g. `$2.50`) are preserved.
 *
 * Carve-out (documented): we compare the SET of MONEY amounts only — bare
 * percentages, plain counts, and years are intentionally NOT gated here, because
 * decks legitimately render structural/decorative digits (slide numbers, dates,
 * "5 steps") that never appear verbatim in the brief. Money is the high-signal,
 * high-blast-radius token class (it is what a client pays), so AF-NUM gates money
 * and leaves the broader numeric classes to vision_match / human review. The
 * helper is exported so the gate is unit-provable without a live vision call.
 */
export function extractMoneyTokens(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  // $-prefixed amounts, with optional thousands separators and optional decimals.
  const re = /\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const intPart = m[1].replace(/,/g, '');
    const decPart = m[2];
    out.add(normalizeMoney(intPart, decPart));
  }
  return out;
}

/** Canonicalise a money amount: strip commas, drop a trailing `.00`, keep real cents. */
function normalizeMoney(intPart: string, decPart?: string): string {
  const intNorm = String(parseInt(intPart, 10)); // strips leading zeros
  if (!decPart) return intNorm;
  const dec = decPart.replace(/0+$/, ''); // "00" -> "", "50" -> "5", "5" -> "5"
  return dec.length === 0 ? intNorm : `${intNorm}.${dec}`;
}

export interface NumericFidelityResult {
  /** true = every rendered money amount is present in the spec copy. */
  pass: boolean;
  /** Money amounts shown in the render that are ABSENT from the spec copy. */
  fabricated: string[];
  /** Money amounts found in the render (normalised). */
  renderMoney: string[];
  /** Money amounts found in the spec copy (normalised). */
  specMoney: string[];
  /** Human-readable verdict (used as the criterion reason). */
  explanation: string;
}

/**
 * Compare the money amounts a render SHOWS against the intended spec copy.
 *
 * RULE: every money amount in the render MUST appear in the spec copy. Any
 * rendered money amount absent from the spec is a HARD FAIL (it was fabricated,
 * or it contradicts the spec — e.g. render shows $1,197 while the spec says
 * $997). Spec amounts the render omits are NOT a failure here (a slide need not
 * show every price in the brief). False positives on legitimate spec numbers are
 * avoided because a render amount that literally appears in the spec passes; and
 * formatting differences ($5,000 == 5000 == $5000) are normalised away before
 * the set comparison.
 *
 * Pure + deterministic (no I/O) so the gate is unit-testable with a slide-39
 * style fixture (render has $1,197, spec has $997 ⇒ FAIL) and a clean fixture
 * (every render amount present in spec ⇒ PASS).
 */
export function compareNumericFidelity(renderText: string, specText: string): NumericFidelityResult {
  const renderSet = extractMoneyTokens(renderText);
  const specSet = extractMoneyTokens(specText);
  const fabricated = Array.from(renderSet).filter((amt) => !specSet.has(amt));
  const pass = fabricated.length === 0;
  const fmt = (s: Set<string>) => (s.size ? Array.from(s).map((a) => `$${a}`).join(', ') : '(none)');
  const explanation = pass
    ? `AF-NUM: all rendered money amounts present in spec copy (render: ${fmt(renderSet)}; spec: ${fmt(specSet)})`
    : `AF-NUM FAIL: rendered money amount(s) ${fabricated.map((a) => `$${a}`).join(', ')} not present in spec copy (spec has: ${fmt(specSet)}). Fabricated or contradictory dollar figure on the render — re-render using ONLY the prices in the spec copy.`;
  return {
    pass,
    fabricated,
    renderMoney: Array.from(renderSet),
    specMoney: Array.from(specSet),
    explanation,
  };
}

// ---------------------------------------------------------------------------
// AF-SPELL — spelling / acronym copy-fidelity gate (v4.47.0)
// ---------------------------------------------------------------------------
//
// Closes the gap exposed by a rendered deck slide that MISSPELLED an acronym
// (spec `ZHC` rendered as `ZCH`) and still passed QC: AF-LANG only checks that
// glyphs are legible English (ZCH is perfectly legible), and AF-NUM only gates
// money. There was no gate asserting that the WORDS the render shows actually
// match the words the spec asked for.
//
// RULE (fail-closed, mirrors AF-NUM):
//   - OCR every slide's rendered overlay TEXT (reuse the AF-LANG vision path).
//   - The slide's intended SPEC COPY (title + description) is the source of
//     truth for spelling.
//   - Every word/token the RENDER shows must EITHER (a) match a spec-copy token
//     (case- and typographic-emphasis-insensitive), OR (b) be a real dictionary
//     word, OR (c) be a known/real acronym on the allowlist.
//   - A render token that is NONE of those is a HARD FAIL — this catches KIE
//     garbling like spec `ZHC` rendered as `ZCH` (ZCH is not in the spec, not a
//     dictionary word, and not a known acronym).
//   - Proper nouns / brand names that ARE in the spec copy never fail (rule a).
//   - Real acronyms (ZHC, ZHW, KIE, GHL, AI, CEO, SOP, CTA, VSL, ROI) never
//     fail even if absent from the spec (rule c); but a MANGLED acronym that
//     diverges from the spec still fails (it is not on the allowlist).

/**
 * Known, real acronyms that are valid even when not present verbatim in the
 * spec copy. A MANGLED variant of one of these (e.g. ZCH for ZHC) is NOT on the
 * list and therefore still fails — that is the slide-misspelled-acronym catch.
 * Stored upper-cased; the comparison upper-cases render tokens before lookup.
 */
export const AF_SPELL_KNOWN_ACRONYMS = new Set<string>([
  'ZHC', 'ZHW', 'KIE', 'GHL', 'AI', 'CEO', 'SOP', 'CTA', 'VSL', 'ROI',
]);

/**
 * A small, high-frequency English stop/function-word + common-word list used to
 * avoid flagging ordinary English the render legitimately shows but that may not
 * appear verbatim in a terse spec brief (e.g. "the", "and", "your"). This is a
 * deliberately conservative dictionary: AF-SPELL's PRIMARY source of truth is
 * the spec copy; this list only prevents false positives on common connective
 * words. It is NOT a full dictionary — an unknown garbled token (ZCH) is the
 * failure we want, and it is not in here.
 */
const AF_SPELL_COMMON_WORDS = new Set<string>([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'for', 'to', 'of',
  'in', 'on', 'at', 'by', 'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be',
  'been', 'being', 'this', 'that', 'these', 'those', 'it', 'its', 'we', 'you',
  'your', 'our', 'their', 'they', 'he', 'she', 'his', 'her', 'i', 'me', 'my',
  'us', 'them', 'all', 'any', 'each', 'every', 'no', 'not', 'so', 'than', 'too',
  'very', 'can', 'will', 'just', 'do', 'does', 'did', 'has', 'have', 'had',
  'how', 'what', 'when', 'where', 'who', 'why', 'which', 'get', 'got', 'more',
  'most', 'less', 'least', 'one', 'two', 'three', 'first', 'second', 'third',
  'new', 'now', 'here', 'there', 'up', 'down', 'out', 'over', 'under', 'into',
  'about', 'after', 'before', 'per', 'via', 'plus', 'free', 'best', 'top',
  'next', 'step', 'steps', 'page', 'slide', 'slides', 'yes', 'ok', 'okay',
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'time',
  'team', 'work', 'plan', 'plans', 'price', 'prices', 'pricing', 'start',
  'started', 'starter', 'pro', 'elite', 'annual', 'quarterly', 'monthly',
  'total', 'save', 'now', 'today', 'call', 'book', 'click', 'learn', 'see',
  'made', 'make', 'made', 'use', 'used', 'using', 'need', 'want', 'help',
]);

/**
 * Split a block of text into normalised word/token comparison keys.
 *
 * Normalisation:
 *   - lower-cased (case-insensitive comparison; AF-LANG already gates legibility)
 *   - typographic emphasis stripped: surrounding *, _, `, and matched quotes
 *   - trailing/leading punctuation removed (e.g. "ZHC." → "zhc", "(ROI)" → "roi")
 *   - internal apostrophes/hyphens kept so "client's" / "co-pilot" stay one token
 *   - purely numeric / money tokens are DROPPED (AF-NUM owns numbers)
 *
 * Tokens shorter than 2 characters (after normalisation) are dropped to avoid
 * noise on stray single letters.
 */
export function tokenizeForSpelling(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  // Split on whitespace first, then strip emphasis/punctuation per token so we
  // keep acronyms intact (ZHC) while dropping decoration.
  for (const rawTok of text.split(/\s+/)) {
    if (!rawTok) continue;
    // Strip leading/trailing non-alphanumeric (quotes, parens, *, _, `, punctuation).
    let t = rawTok.replace(/^[^A-Za-z0-9]+/, '').replace(/[^A-Za-z0-9]+$/, '');
    // Drop emphasis markers anywhere they wrap the token.
    t = t.replace(/^[*_`'"]+/, '').replace(/[*_`'"]+$/, '');
    if (!t) continue;
    // Skip money / pure-number tokens — AF-NUM owns numeric fidelity.
    if (/^\$?\d[\d,.\-–]*$/.test(t)) continue;
    // Must contain at least one letter to be a "word" we spell-check.
    if (!/[A-Za-z]/.test(t)) continue;
    const key = t.toLowerCase();
    if (key.length < 2) continue;
    out.push(key);
  }
  return out;
}

export interface SpellingFidelityResult {
  /** true = every rendered word token is justified (spec / dictionary / acronym). */
  pass: boolean;
  /** Render tokens that match NONE of: spec copy, common-word list, known acronym. */
  misspelled: string[];
  /** All render tokens (normalised). */
  renderTokens: string[];
  /** Human-readable verdict (used as the criterion reason). */
  explanation: string;
}

/**
 * Compare the words a render SHOWS against the intended spec copy.
 *
 * A render token PASSES when it is one of:
 *   (a) present in the spec copy tokens (case/emphasis-insensitive) — covers
 *       proper nouns, brand names, and real acronyms the spec actually used;
 *   (b) a known real acronym on AF_SPELL_KNOWN_ACRONYMS (case-insensitive);
 *   (c) a common English word on AF_SPELL_COMMON_WORDS.
 *
 * Otherwise the token is a misspelling/garble (HARD FAIL). This is exactly the
 * `ZHC`-rendered-as-`ZCH` case: ZCH is not in the spec, not a known acronym,
 * and not a common word → flagged. The spec acronym ZHC (rule a) and the broader
 * allowlist (rule b) ensure real acronyms are never false-flagged, while a
 * MANGLED acronym that diverges from the spec is caught.
 *
 * Pure + deterministic (no I/O) so the gate is unit-provable with a render-
 * misspells-vs-spec fixture (=> FAIL) and a clean fixture (=> PASS).
 */
export function compareSpellingFidelity(renderText: string, specText: string): SpellingFidelityResult {
  const renderTokens = tokenizeForSpelling(renderText);
  const specTokens = new Set(tokenizeForSpelling(specText));

  const misspelled: string[] = [];
  const seen = new Set<string>();
  for (const tok of renderTokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    if (specTokens.has(tok)) continue;                 // (a) in the spec copy
    if (AF_SPELL_KNOWN_ACRONYMS.has(tok.toUpperCase())) continue; // (b) known acronym
    if (AF_SPELL_COMMON_WORDS.has(tok)) continue;      // (c) common English word
    misspelled.push(tok);
  }

  const pass = misspelled.length === 0;
  const explanation = pass
    ? `AF-SPELL: every rendered word matches the spec copy, a known acronym, or a common word (render tokens: ${renderTokens.length}, spec tokens: ${specTokens.size})`
    : `AF-SPELL FAIL: rendered token(s) ${misspelled.map((m) => `"${m}"`).join(', ')} do not match the spec copy spelling, any known acronym (${Array.from(AF_SPELL_KNOWN_ACRONYMS).join(', ')}), or a common word. This is a misspelled/garbled word or acronym (e.g. spec ZHC rendered as ZCH) — re-render using the EXACT spelling from the spec copy.`;

  return { pass, misspelled, renderTokens, explanation };
}

// ---------------------------------------------------------------------------
// AF-PIPELINE-COMPLETE — deck pipeline-completeness gate (v4.48.0)
// ---------------------------------------------------------------------------
//
// Closes the gap exposed by the operator shortcut: a deck was shipped by
// hand-feeding a slides.json into build_deck.py, which is ONLY the Phase-4
// renderer + a stripped Phase-8 assembler. That path bypassed essentially the
// entire Presentations pipeline — no research, no copy/image QC gates, and no
// media-librarian GHL upload — yet a technically-valid .pptx landed on disk and
// could be moved review→Done. AF-LANG/AF-NUM/AF-SPELL inspect rendered PIXELS;
// none of them prove the deck went through the pipeline. This gate does.
//
// RULE (fail-closed):
//   - Resolve the run dir from the deck artifact path (the directory the .pptx /
//     slide assets were written into, walking up to find the canonical workdir).
//   - Require ALL THREE pipeline records to be present on disk:
//       (1) a COMPLETED research brief — working/research/brief-*.md with a
//           research_complete:true marker (Deep Research SOP 9.1/9.4;
//           AF-RESEARCH-GATE).
//       (2) a COPY or IMAGE QC log — working/qc/copy_qc_report.json OR
//           working/qc/image_qc_report.json (QC SOP 9.1 / 9.3 gates).
//       (3) a GHL MEDIA-UPLOAD record — media_library.json carrying a
//           ghl_media_id and/or ghl_folder_id (Media Librarian SOP 9.2–9.4).
//   - If the run dir cannot be located or read, or ANY record is absent, the
//     deck is NOT done (block). A keyless install cannot bypass this — it is a
//     pure filesystem-presence check, no vision/LLM call.

export interface PipelineRecords {
  /** A completed research brief exists (working/research/brief-*.md, research_complete:true). */
  researchBriefComplete: boolean;
  /** A copy or image QC log exists (working/qc/copy_qc_report.json | image_qc_report.json). */
  qcLogPresent: boolean;
  /** A GHL media-upload record exists (media_library.json with ghl_media_id / ghl_folder_id). */
  ghlMediaUploadRecorded: boolean;
}

export interface PipelineCompletenessResult {
  /** true = all three required pipeline records are present. */
  pass: boolean;
  /** The specific missing records (human-readable), empty when pass. */
  missing: string[];
  /** Human-readable verdict (used as the criterion reason). */
  explanation: string;
}

/**
 * Decide whether a deck's pipeline records prove it went through the real flow.
 *
 * PURE + deterministic (no I/O) so the gate is unit-provable: pass a
 * fully-present record set ⇒ PASS; drop any one record ⇒ FAIL naming the gap.
 * The fail-closed default (an all-false record set when the run dir is missing)
 * therefore also fails here, which is the desired block.
 */
export function checkPipelineCompleteness(records: PipelineRecords): PipelineCompletenessResult {
  const missing: string[] = [];
  if (!records.researchBriefComplete) {
    missing.push('a completed research brief (working/research/brief-*.md with research_complete:true)');
  }
  if (!records.qcLogPresent) {
    missing.push('a copy/image QC log (working/qc/copy_qc_report.json or image_qc_report.json)');
  }
  if (!records.ghlMediaUploadRecorded) {
    missing.push('a GHL media-upload record (ghl_media_id / ghl_folder_id in media_library.json)');
  }

  const pass = missing.length === 0;
  const explanation = pass
    ? 'AF-PIPELINE-COMPLETE: deck pipeline records present — research brief, copy/image QC log, and GHL media-upload record all found on disk'
    : `AF-PIPELINE-COMPLETE FAIL: the deck is NOT done — missing ${missing.join('; ')}. ` +
      'This is the build_deck.py shortcut failure mode (a .pptx assembled without going through research, the QC gates, and the media-librarian GHL upload). ' +
      'Run the deck through the canonical Presentations pipeline (single entry point: the Director-orchestrated flow), do NOT hand-feed slides.json into build_deck.py.';
  return { pass, missing, explanation };
}

/**
 * Walk upward from a deck artifact path to find the canonical run/workdir, then
 * collect the pipeline-completeness records from disk. Returns an all-false
 * record set (which fails the gate) when no run dir can be located — fail-closed.
 *
 * A canonical run dir is recognised by containing a `working/` subtree (the
 * Presentations workdir layout: working/research, working/qc, working/copy,
 * working/checkpoints). We also accept the run dir itself directly holding
 * `media_library.json` (its checkpoint), as some flows seed it at the root.
 */
/**
 * Run-root-agnostic fallback (2026-08-27): when the artifact-path walk-up
 * cannot find a run dir, probe every configured run root
 * (PRESENTATION_RUNS_DIRS — e.g. ~/webinar-decks/<client>/<deck>/<date>/)
 * for a directory carrying the Presentations workdir markers. First hit
 * wins; unreadable/missing roots are skipped and are NEVER treated as proof
 * a run does not exist (the caller keeps the all-false/all-null UNDETERMINED
 * posture). Returns null when nothing is found — UNDETERMINED, not "absent".
 */
function findRunDirFromConfiguredRoots(): string | null {
  for (const root of resolvePresentationRunRoots()) {
    try {
      if (!existsSync(root)) continue;
      for (const entry of safeReaddirNames(root)) {
        const candidate = path.join(root, entry);
        try {
          if (!statSync(candidate).isDirectory()) continue;
        } catch {
          continue;
        }
        if (
          existsSync(path.join(candidate, 'working')) ||
          existsSync(path.join(candidate, 'media_library.json')) ||
          existsSync(path.join(candidate, 'working', 'checkpoints', 'media_library.json')) ||
          existsSync(path.join(candidate, 'intake.json')) ||
          existsSync(path.join(candidate, 'mission_prd.json'))
        ) {
          return candidate;
        }
      }
    } catch {
      /* unreadable root — skip, never fatal */
    }
  }
  return null;
}

export function collectPipelineRecords(deckArtifactPath: string): PipelineRecords {
  const absent: PipelineRecords = {
    researchBriefComplete: false,
    qcLogPresent: false,
    ghlMediaUploadRecorded: false,
  };
  if (!deckArtifactPath) return absent;

  // Locate the run dir: walk up from the artifact's directory looking for a
  // `working/` subtree (or a media_library.json) within a bounded number of
  // parent hops, so we never escape to the filesystem root.
  let dir = path.dirname(path.resolve(deckArtifactPath));
  let runDir: string | null = null;
  for (let hops = 0; hops < 6; hops++) {
    try {
      if (
        existsSync(path.join(dir, 'working')) ||
        existsSync(path.join(dir, 'media_library.json')) ||
        existsSync(path.join(dir, 'working', 'checkpoints', 'media_library.json'))
      ) {
        runDir = dir;
        break;
      }
    } catch {
      /* ignore unreadable dir, keep walking up */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  // Run-root-agnostic fallback (2026-08-27): the walk-up failed, so probe the
  // configured run roots (PRESENTATION_RUNS_DIRS, e.g. ~/webinar-decks) for a
  // working/ subtree. A run living under an extra root is discovered here;
  // finding nothing anywhere stays UNDETERMINED (all-false record set) and
  // never reads as proof the run does not exist.
  if (!runDir) {
    runDir = findRunDirFromConfiguredRoots();
  }
  if (!runDir) return absent;

  const working = path.join(runDir, 'working');

  // (1) Completed research brief: any working/research/brief-*.md whose content
  //     carries a research_complete:true marker.
  let researchBriefComplete = false;
  try {
    const researchDir = path.join(working, 'research');
    // safeReaddirNames / safeReadFileUtf8 never block the sweep on a TCC-gated
    // artifact tree (returns [] / null instead of hanging forever).
    for (const f of safeReaddirNames(researchDir)) {
      if (/^brief-.*\.md$/i.test(f)) {
        const body = safeReadFileUtf8(path.join(researchDir, f));
        // tolerate whitespace / quoting variants: research_complete: true
        if (body && /research_complete["']?\s*[:=]\s*true/i.test(body)) {
          researchBriefComplete = true;
          break;
        }
      }
    }
  } catch { /* no research dir */ }

  // (2) Copy or image QC log present.
  let qcLogPresent = false;
  try {
    const qcDir = path.join(working, 'qc');
    qcLogPresent =
      existsSync(path.join(qcDir, 'copy_qc_report.json')) ||
      existsSync(path.join(qcDir, 'image_qc_report.json'));
  } catch { /* no qc dir */ }

  // (3) GHL media-upload record: media_library.json carrying a non-null/non-empty
  //     ghl_media_id and/or ghl_folder_id. Check both the checkpoint location and
  //     the run-dir root.
  let ghlMediaUploadRecorded = false;
  const mediaLibCandidates = [
    path.join(working, 'checkpoints', 'media_library.json'),
    path.join(runDir, 'media_library.json'),
  ];
  for (const candidate of mediaLibCandidates) {
    try {
      if (!existsSync(candidate)) continue;
      const raw = readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (hasGhlUpload(parsed)) {
        ghlMediaUploadRecorded = true;
        break;
      }
    } catch { /* missing/malformed media_library.json — treated as absent */ }
  }

  return { researchBriefComplete, qcLogPresent, ghlMediaUploadRecorded };
}

/**
 * True when a parsed media_library.json proves a GHL upload happened: a
 * top-level ghl_folder_id, or any ghl_media_id anywhere in the structure
 * (including the per-slide records array). A seed value of null / "" does NOT
 * count (that is the unset placeholder Media Librarian SOP 9.1 writes at Step 0).
 */
function hasGhlUpload(obj: unknown): boolean {
  if (obj === null || typeof obj !== 'object') return false;
  const rec = obj as Record<string, unknown>;
  const nonEmpty = (v: unknown): boolean =>
    v !== null && v !== undefined && v !== '' && !(typeof v === 'string' && v.trim() === '');
  if (nonEmpty(rec.ghl_folder_id) || nonEmpty(rec.ghl_media_id)) return true;
  // Recurse one level into arrays / nested objects (per-slide upload records).
  for (const value of Object.values(rec)) {
    if (Array.isArray(value)) {
      if (value.some((item) => hasGhlUpload(item))) return true;
    } else if (value !== null && typeof value === 'object') {
      if (hasGhlUpload(value)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// AF-COVERAGE — deck coverage / anti-compression gate (v4.49.0)
// ---------------------------------------------------------------------------
//
// Closes the gap exposed by a silently-COMPRESSED deck: a ~2800-line transcript
// that warranted ~30-62 slides was shortened to 12, yet the .pptx was
// technically valid, went through the pipeline, and rendered legible/correct
// text — so AF-LANG/AF-NUM/AF-SPELL/AF-PIPELINE-COMPLETE all passed and the deck
// could be moved review→Done. None of those gates count slides against the
// client's content. This gate does: it proves the deck did NOT under-cover the
// client's content versus the Director's content-driven target.
//
// RULE (fail-closed, objective, low-false-positive):
//   - Read the run dir's intake.json / mission_prd.json for the content-driven
//     `slide_count_target` and any `client_requested_slide_cap`.
//   - FAIL when the deck's ACTUAL slide count is materially BELOW the target
//     (< 90% of target) AND no client cap explains it (builder under-produced).
//   - FAIL when the target ITSELF is implausibly low for a LARGE source
//     (source > ~1500 lines AND target < 20 slides) with NO client cap on
//     record (suspected upstream compression of the target).
//   - PASS when actual ≥ 90% of target, OR when a client_requested_slide_cap is
//     on record and the actual count honors it (cap ≥ actual — an explicit
//     client limit is allowed).
//   - Fail-closed: an unreadable/missing run dir, or no target on record, blocks
//     (a compressed deck cannot be PROVEN to cover the content). No vision/LLM
//     call — a pure read of run-dir JSON + the manifest slide count.

/** Coverage inputs read from the run dir (Director's targets) + the deck. */
export interface CoverageInputs {
  /** Director's content-driven slide_count_target (intake/mission_prd). null = absent. */
  slideCountTarget: number | null;
  /** Explicit client_requested_slide_cap, when the client set one. null = none on record. */
  clientRequestedSlideCap: number | null;
  /** Source size signal (transcript/extract/brief line count). null = unknown. */
  sourceLineCount: number | null;
  /** The assembled deck's ACTUAL slide count. null = unknown (fail-closed). */
  actualSlideCount: number | null;
}

export interface CoverageResult {
  /** true = the deck honors its content-driven target (or an explicit client cap). */
  pass: boolean;
  /** Human-readable verdict (used as the criterion reason). */
  explanation: string;
}

/** Fraction of the target a deck must reach to NOT be a compression failure. */
export const AF_COVERAGE_MIN_RATIO = 0.9;
/** A source larger than this (lines) is treated as "long" for the implausible-target check. */
export const AF_COVERAGE_LARGE_SOURCE_LINES = 1500;
/** A content-driven target below this for a long source is suspected compression. */
export const AF_COVERAGE_MIN_PLAUSIBLE_TARGET = 20;

/**
 * Decide whether a deck's slide count honors the Director's content-driven
 * target (or an explicit client cap). PURE + deterministic (no I/O) so the gate
 * is unit-provable: a compressed deck (actual far below target, no cap) ⇒ FAIL;
 * a full-coverage deck (actual ≥ 90% of target) ⇒ PASS; a client-cap-honored
 * deck ⇒ PASS. Fail-closed when the target or actual count is unknown.
 */
export function checkCoverage(inputs: CoverageInputs): CoverageResult {
  const { slideCountTarget, clientRequestedSlideCap, sourceLineCount, actualSlideCount } = inputs;

  // Fail-closed: we cannot prove coverage without the deck's actual slide count.
  if (actualSlideCount === null || !Number.isFinite(actualSlideCount) || actualSlideCount <= 0) {
    return {
      pass: false,
      explanation:
        'AF-COVERAGE FAIL-CLOSED: cannot determine the assembled deck\'s actual slide count — ' +
        'the deck is NOT done (a compressed deck cannot be proven to cover the content).',
    };
  }

  // Explicit client cap on record: an intentional client limit is ALWAYS allowed,
  // provided the deck does not somehow exceed it. This is the sanctioned way a
  // deck may be smaller than its content-driven target.
  if (clientRequestedSlideCap !== null && Number.isFinite(clientRequestedSlideCap) && clientRequestedSlideCap > 0) {
    if (actualSlideCount <= clientRequestedSlideCap) {
      return {
        pass: true,
        explanation:
          `AF-COVERAGE: deck honors the client_requested_slide_cap (${actualSlideCount} slide(s) ≤ cap ${clientRequestedSlideCap}). ` +
          'Explicit client limit on record — allowed.',
      };
    }
    return {
      pass: false,
      explanation:
        `AF-COVERAGE FAIL: deck has ${actualSlideCount} slide(s), EXCEEDING the client_requested_slide_cap of ${clientRequestedSlideCap}. ` +
        'Rebuild to honor the client cap.',
    };
  }

  // Fail-closed: no content-driven target on record and no client cap ⇒ we cannot
  // prove the deck is not compressed. Block.
  if (slideCountTarget === null || !Number.isFinite(slideCountTarget) || slideCountTarget <= 0) {
    return {
      pass: false,
      explanation:
        'AF-COVERAGE FAIL-CLOSED: no content-driven slide_count_target on record (intake.json / mission_prd.json) ' +
        'and no client_requested_slide_cap — cannot prove the deck covers the client\'s content. The deck is NOT done.',
    };
  }

  // Suspected upstream compression of the TARGET: a long source but an
  // implausibly low content-driven target, with no client cap to explain it.
  if (
    sourceLineCount !== null &&
    Number.isFinite(sourceLineCount) &&
    sourceLineCount > AF_COVERAGE_LARGE_SOURCE_LINES &&
    slideCountTarget < AF_COVERAGE_MIN_PLAUSIBLE_TARGET
  ) {
    return {
      pass: false,
      explanation:
        `AF-COVERAGE FAIL: suspected compression — the source is large (${sourceLineCount} lines) yet the ` +
        `content-driven slide_count_target is only ${slideCountTarget} (< ${AF_COVERAGE_MIN_PLAUSIBLE_TARGET}) with no client_requested_slide_cap on record. ` +
        'A long transcript/brief warrants many more slides; re-derive the target from the full source and rebuild.',
    };
  }

  // Core anti-compression check: actual must be ≥ 90% of the content-driven target.
  const minRequired = Math.ceil(slideCountTarget * AF_COVERAGE_MIN_RATIO);
  if (actualSlideCount < minRequired) {
    const pct = ((actualSlideCount / slideCountTarget) * 100).toFixed(0);
    return {
      pass: false,
      explanation:
        `AF-COVERAGE FAIL: deck has ${actualSlideCount} slide(s) vs a content-driven slide_count_target of ${slideCountTarget} ` +
        `(${pct}% of target, below the ${(AF_COVERAGE_MIN_RATIO * 100).toFixed(0)}% floor of ${minRequired}) and NO client_requested_slide_cap on record. ` +
        "The builder silently compressed the client's content — rebuild to cover the full content-driven target " +
        '(or record an explicit client_requested_slide_cap if the client asked for fewer slides).',
    };
  }

  return {
    pass: true,
    explanation:
      `AF-COVERAGE: deck has ${actualSlideCount} slide(s), meeting/exceeding the content-driven slide_count_target of ${slideCountTarget} ` +
      `(≥ ${(AF_COVERAGE_MIN_RATIO * 100).toFixed(0)}% floor of ${minRequired}). No compression detected.`,
  };
}

/**
 * Resolve the canonical run dir from a deck artifact path and read the
 * coverage inputs (slide_count_target, client_requested_slide_cap, source size)
 * from intake.json / mission_prd.json. The actual slide count is supplied by the
 * caller (derived from the deck manifest). Returns all-null targets (which fail
 * the gate when no client cap is found) when no run dir can be located —
 * fail-closed.
 *
 * The target keys are looked up case-/style-tolerantly under several aliases so
 * a Director that writes `slide_count_target`, `slideCountTarget`, or a nested
 * `targets.slide_count_target` is all honored.
 */
export function collectCoverageInputs(
  deckArtifactPath: string,
  actualSlideCount: number | null,
): CoverageInputs {
  const absent: CoverageInputs = {
    slideCountTarget: null,
    clientRequestedSlideCap: null,
    sourceLineCount: null,
    actualSlideCount,
  };
  if (!deckArtifactPath) return absent;

  // Locate the run dir: walk up from the artifact's directory looking for a
  // run-dir marker (intake.json / mission_prd.json / a working/ subtree) within
  // a bounded number of parent hops, so we never escape to the filesystem root.
  let dir = path.dirname(path.resolve(deckArtifactPath));
  let runDir: string | null = null;
  for (let hops = 0; hops < 6; hops++) {
    try {
      if (
        existsSync(path.join(dir, 'intake.json')) ||
        existsSync(path.join(dir, 'mission_prd.json')) ||
        existsSync(path.join(dir, 'working'))
      ) {
        runDir = dir;
        break;
      }
    } catch {
      /* ignore unreadable dir, keep walking up */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  // Run-root-agnostic fallback (2026-08-27): same posture as
  // collectPipelineRecords — probe the configured run roots before giving up;
  // nothing found anywhere stays UNDETERMINED (all-null targets), never proof
  // of absence.
  if (!runDir) {
    runDir = findRunDirFromConfiguredRoots();
  }
  if (!runDir) return absent;

  // Read intake.json + mission_prd.json (mission_prd overrides/augments intake).
  let slideCountTarget: number | null = null;
  let clientRequestedSlideCap: number | null = null;
  let sourceLineCount: number | null = null;

  for (const fname of ['intake.json', 'mission_prd.json']) {
    const candidate = path.join(runDir, fname);
    try {
      const rawIntake = safeReadFileUtf8(candidate);
      if (rawIntake == null) continue;
      const parsed = JSON.parse(rawIntake) as Record<string, unknown>;
      const t = readNumericKey(parsed, ['slide_count_target', 'slideCountTarget', 'target_slide_count']);
      if (t !== null) slideCountTarget = t;
      const cap = readNumericKey(parsed, [
        'client_requested_slide_cap',
        'clientRequestedSlideCap',
        'slide_cap',
        'requested_slide_cap',
      ]);
      if (cap !== null) clientRequestedSlideCap = cap;
      const src = readNumericKey(parsed, [
        'source_line_count',
        'sourceLineCount',
        'transcript_line_count',
        'source_lines',
      ]);
      if (src !== null) sourceLineCount = src;
    } catch {
      /* missing/malformed file — treat its keys as absent */
    }
  }

  // Fallback source-size signal: measure a source transcript/extract on disk if
  // the JSON did not carry an explicit count. Best-effort, bounded to the run dir.
  if (sourceLineCount === null) {
    sourceLineCount = measureSourceLineCount(runDir);
  }

  return { slideCountTarget, clientRequestedSlideCap, sourceLineCount, actualSlideCount };
}

/**
 * Read the first present key from `parsed` (top-level OR nested one level under a
 * `targets`/`slides` object) that parses to a positive finite number. Tolerates
 * numeric strings ("30"). Returns null when no alias is present/usable.
 */
function readNumericKey(parsed: Record<string, unknown>, aliases: string[]): number | null {
  const toNum = (v: unknown): number | null => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    return null;
  };
  for (const key of aliases) {
    if (key in parsed) {
      const n = toNum(parsed[key]);
      if (n !== null) return n;
    }
  }
  // Look one level under common nesting containers.
  for (const container of ['targets', 'slides', 'plan', 'director']) {
    const nested = parsed[container];
    if (nested !== null && typeof nested === 'object' && !Array.isArray(nested)) {
      const rec = nested as Record<string, unknown>;
      for (const key of aliases) {
        if (key in rec) {
          const n = toNum(rec[key]);
          if (n !== null) return n;
        }
      }
    }
  }
  return null;
}

/**
 * Best-effort source-size signal: find the largest plausible source artifact in
 * the run dir (a transcript/extract/brief) and return its line count. Bounded to
 * a handful of well-known locations so it is cheap and never escapes the run dir.
 * Returns null when no source artifact is found/readable.
 */
function measureSourceLineCount(runDir: string): number | null {
  const candidates = [
    path.join(runDir, 'transcript.txt'),
    path.join(runDir, 'transcript.md'),
    path.join(runDir, 'source.txt'),
    path.join(runDir, 'extract.txt'),
    path.join(runDir, 'working', 'transcript.txt'),
    path.join(runDir, 'working', 'extract.txt'),
    path.join(runDir, 'working', 'research', 'transcript.txt'),
    path.join(runDir, 'working', 'source', 'transcript.txt'),
  ];
  let maxLines: number | null = null;
  for (const candidate of candidates) {
    const body = safeReadFileUtf8(candidate);
    if (body == null) continue;
    const lines = body.split('\n').length;
    if (maxLines === null || lines > maxLines) maxLines = lines;
  }
  return maxLines;
}

/**
 * Count the slides an assembled deck actually contains, from the deliverable
 * manifest. Heuristic + deterministic (no decode): each valid slide IMAGE in the
 * manifest counts as one slide; if no per-slide images are present we cannot
 * count (returns null → the gate fails closed). The .pptx itself is not a slide.
 */
export function countDeckSlides(manifest: DeliverableManifestItem[]): number | null {
  const slideImages = manifest.filter(
    (m) => m.valid && m.type === 'image' && m.path && /\.(png|jpe?g|webp)$/i.test(m.path),
  );
  if (slideImages.length > 0) return slideImages.length;
  return null;
}

/**
 * Evaluate acceptance criteria against actual file deliverables.
 *
 * Returns per-criterion pass/fail + an overall result.
 * The 8.5 bar applies to the criteria checklist:
 *   - All criteria pass → score 10.0 (PASS)
 *   - Some criteria fail → score proportional to passing count (may FAIL)
 *   - vision_match skipped when no LLM key → non-blocking (still passes checklist)
 *
 * Vision model check is a best-effort call to the same LLM used for QC.
 * On no-key or error: vision_match is skipped (not failed).
 */
export interface CriterionResult {
  id: string;
  description: string;
  pass: boolean;
  reason: string;
  /**
   * True when this criterion could NOT be evaluated on this box because no
   * vision-capable key is configured (a vision-dependent render gate on a
   * keyless install). A skipped criterion is EXCLUDED from the aggregate score
   * — it is neither a pass nor a counted failure — so a keyless box is judged on
   * the deterministic checks instead of silently failing QC on every image/deck.
   * `pass` stays false (the criterion was not verified), but it does not drag the
   * score below the gate. A vision key that IS present but errors still FAILS
   * CLOSED (skipped stays false) so a configured box is never passed blind.
   */
  skipped?: boolean;
}

export interface CriteriaCheckResult {
  score: number;
  pass: boolean;
  results: CriterionResult[];
  /** Whether vision match was skipped due to no LLM key */
  visionSkipped: boolean;
}

export async function evaluateCriteria(
  criteria: AcceptanceCriterion[],
  manifest: DeliverableManifestItem[],
): Promise<CriteriaCheckResult> {
  if (criteria.length === 0 || manifest.length === 0) {
    return { score: 7.5, pass: false, results: [], visionSkipped: false };
  }

  const results: CriterionResult[] = [];
  let visionSkipped = false;

  // Whether ANY vision-capable key is configured on this box. When none is, the
  // vision-dependent render gates (language / numeric / spelling fidelity) cannot
  // run here, so they are SKIPPED (excluded from the score) instead of counted as
  // failures — otherwise a keyless install silently fails artifact QC on every
  // image/deck. When a key IS present but a call errors, those gates still FAIL
  // CLOSED below (never passed blind).
  const hasVisionKey = !!(
    process.env.OPENAI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY
  );

  for (const c of criteria) {
    switch (c.type) {
      case 'deliverable_registered': {
        // The universal baseline (T0-01). Reaching evaluateCriteria at all means
        // the manifest was non-empty, and the manifest is built only from
        // registered, evidence-bearing deliverable rows — so this asserts that
        // at least one of them actually resolved to something reachable
        // (an existing non-empty file, or a well-formed URL).
        const anyReachable = manifest.some((m) => m.valid);
        results.push({
          id: c.id,
          description: c.description,
          pass: anyReachable,
          reason: anyReachable
            ? `Registered deliverable is reachable (${manifest.filter((m) => m.valid).length}/${manifest.length} usable)`
            : `No registered deliverable is reachable: ${manifest
                .map((m) => m.invalidReason ?? `unusable: ${m.path}`)
                .join('; ')}`,
        });
        break;
      }

      case 'existence': {
        // `sizeBytes === null` means the size is UNKNOWN, not zero. Coercing it
        // to 0 here failed every url deliverable — whose content is never
        // stat()able — as an empty artifact. A deliverable that resolved (valid)
        // but whose size could not be measured is UNDETERMINED, and UNDETERMINED
        // never fails this gate: the emptiness was never established.
        const nonEmpty = manifest.filter((m) => m.valid && (m.sizeBytes ?? 1) > 0);
        const anyValid = nonEmpty.length > 0;
        const unmeasured = nonEmpty.filter((m) => m.sizeBytes === null);
        results.push({
          id: c.id,
          description: c.description,
          pass: anyValid,
          reason: anyValid
            ? unmeasured.length === nonEmpty.length
              ? `Deliverable resolved but its size could not be measured (${unmeasured.map((m) => m.path).join('; ')}) — UNDETERMINED, not empty`
              : 'File exists and is non-empty'
            : 'No valid non-empty artifact found',
        });
        break;
      }

      case 'valid_image': {
        const anyValidImage = manifest.some((m) => m.valid && m.type === 'image');
        results.push({
          id: c.id,
          description: c.description,
          pass: anyValidImage,
          reason: anyValidImage ? 'Valid image artifact found' : 'No valid image artifact (bad magic bytes or missing)',
        });
        break;
      }

      case 'min_resolution': {
        // We don't decode image dimensions in the current manifest (no heavy decoder).
        // Pass through: if file is valid image and size is reasonable (>1KB), accept.
        const minSizeHeuristic = 1024; // 1KB — smallest valid non-trivial PNG
        // Same rule as `existence`: an unmeasured size is UNKNOWN, not zero, so
        // it can never be the thing that proves an artifact "too small".
        const meetsSize = manifest.some((m) => m.valid && (m.sizeBytes === null || m.sizeBytes >= minSizeHeuristic));
        results.push({
          id: c.id,
          description: c.description,
          pass: meetsSize,
          reason: meetsSize
            ? 'Artifact size suggests sufficient resolution'
            : `Artifact too small (< ${minSizeHeuristic} bytes) — likely below minimum resolution`,
        });
        break;
      }

      case 'vision_match': {
        const subject = typeof c.params?.subject === 'string' ? c.params.subject : '';
        const visionResult = await visionMatchCheck(manifest, subject);
        if (visionResult === null) {
          // Not applicable / NO vision key configured — neutral skip (do NOT
          // penalise). This is the keyless-heuristic path, not an error.
          visionSkipped = true;
          results.push({
            id: c.id,
            description: c.description,
            pass: true, // skip = neutral (don't penalise)
            reason: 'Vision check skipped (no LLM key available) — criterion treated as pass',
          });
        } else if ('unverifiable' in visionResult) {
          // QC-05 FAIL-CLOSED: a vision key IS configured but the check errored,
          // so the subject match is UNVERIFIED. Block the criterion (this drops
          // the aggregate score below the 8.5 gate — see evaluateCriteria) rather
          // than passing blind. Distinct from the no-key neutral skip above, and
          // consistent with the fail-closed AF-LANG / AF-NUM / AF-SPELL gates.
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            reason:
              'AF-VISION FAIL-CLOSED: a vision key is configured but the vision-model check could not be ' +
              `completed (${visionResult.reason}), so the subject match is unverified. Blocking until a vision ` +
              'pass confirms the artifact depicts the required subject (auto-retries once the vision provider is reachable).',
          });
        } else {
          results.push({
            id: c.id,
            description: c.description,
            pass: visionResult.yes,
            reason: `Vision check: ${visionResult.yes ? 'YES' : 'NO'} (confidence ${(visionResult.confidence * 100).toFixed(0)}%) — ${visionResult.explanation}`,
          });
        }
        break;
      }

      case 'language_match': {
        // AF-LANG language gate (v4.45.0). FAIL-CLOSED, unlike vision_match:
        //   - Strongest feasible check is a vision pass that reads the rendered
        //     text and confirms it is legible + in the expected language/script.
        //   - If NO vision key is available, we do NOT pass blind. We block the
        //     criterion (pass=false) with a re-render gap so a keyless install
        //     cannot auto-advance an image with garbled CJK/mojibake text.
        const expectedLanguage =
          typeof c.params?.expectedLanguage === 'string' ? c.params.expectedLanguage : 'english';
        const langResult = await visionLanguageCheck(manifest, expectedLanguage);
        if (langResult === null && !hasVisionKey) {
          // NO vision key on this box → the render-text gate cannot run here.
          // SKIP it (excluded from the score) so a keyless install is not silently
          // failed on every image/deck. pass stays false (unverified), but a
          // skipped criterion is not counted as a failure toward the 8.5 gate.
          visionSkipped = true;
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            skipped: true,
            reason:
              `AF-LANG skipped: no vision key configured, so rendered-text legibility/${expectedLanguage} ` +
              'could not be verified on this box — not counted toward the artifact score. Configure a ' +
              'vision-capable LLM key (OPENAI_API_KEY / GOOGLE_API_KEY) for QC to enforce this gate.',
          });
        } else if (langResult === null) {
          // A vision key IS configured but every call errored → FAIL CLOSED
          // (block until a vision pass confirms legible expected-language text).
          // This is the AF-LANG contract: never pass an unverifiable text deliverable.
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            reason:
              'AF-LANG FAIL-CLOSED: a vision key is configured but the vision-model check could not be ' +
              `completed, so rendered-text legibility/${expectedLanguage} is unverified. Blocking until a ` +
              'vision pass confirms the text is legible and in the expected language (auto-retries once the ' +
              'vision provider is reachable).',
          });
        } else {
          results.push({
            id: c.id,
            description: c.description,
            pass: langResult.legible,
            reason: langResult.legible
              ? `AF-LANG: rendered text legible and in ${expectedLanguage} (confidence ${(langResult.confidence * 100).toFixed(0)}%) — ${langResult.explanation}`
              : `AF-LANG FAIL: rendered text is NOT legible/expected-language (${langResult.explanation}). Re-render the deck/image with correct, legible ${expectedLanguage} text (no garbled glyphs, mojibake, or unintended CJK).`,
          });
        }
        break;
      }

      case 'numeric_fidelity': {
        // AF-NUM numeric-fidelity gate (v4.46.0). FAIL-CLOSED, like AF-LANG:
        //   - OCR every rendered slide and collect the money amounts shown.
        //   - Diff that set against the intended spec copy (carried in params).
        //   - Any rendered money amount NOT in the spec copy is a HARD FAIL
        //     (fabricated/contradictory — the slide-39 failure mode).
        //   - If NO vision key is available or every OCR call errored, we do NOT
        //     pass blind: the criterion fails (block) so a keyless install cannot
        //     auto-advance a deck whose numbers were never read.
        const specCopy = typeof c.params?.specCopy === 'string' ? c.params.specCopy : '';
        const ocr = await visionMoneyOCR(manifest);
        if (ocr === null && !hasVisionKey) {
          // NO vision key on this box → the numeric-fidelity gate cannot run.
          // SKIP it (excluded from the score); pass stays false (unverified).
          visionSkipped = true;
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            skipped: true,
            reason:
              'AF-NUM skipped: no vision key configured, so the rendered money amounts could not be read/verified ' +
              'on this box — not counted toward the artifact score. Configure a vision-capable LLM key ' +
              '(OPENAI_API_KEY / GOOGLE_API_KEY) for QC to enforce this gate.',
          });
        } else if (ocr === null) {
          // A vision key IS configured but every OCR call errored → FAIL CLOSED.
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            reason:
              'AF-NUM FAIL-CLOSED: a vision key is configured but the rendered numbers could not be read ' +
              '(every OCR call errored), so they are unverified against the spec copy. Blocking until a vision ' +
              'pass can read the rendered money amounts (auto-retries once the vision provider is reachable).',
          });
        } else {
          const cmp = compareNumericFidelity(ocr.renderText, specCopy);
          results.push({
            id: c.id,
            description: c.description,
            pass: cmp.pass,
            reason: cmp.pass
              ? cmp.explanation
              : `${cmp.explanation} (slide(s) read: ${ocr.slidesRead}).`,
          });
        }
        break;
      }

      case 'spelling_fidelity': {
        // AF-SPELL spelling/acronym gate (v4.47.0). FAIL-CLOSED, like AF-LANG/AF-NUM:
        //   - OCR every rendered slide and collect the literal overlay TEXT.
        //   - Diff the words in it against the intended spec copy (in params)
        //     via the pure compareSpellingFidelity(): any render word that is not
        //     in the spec, not a known acronym, and not a common word is a HARD
        //     FAIL (a misspelled/garbled word or acronym — the ZHC→ZCH case).
        //   - If NO vision key is available or every OCR call errored, we do NOT
        //     pass blind: the criterion fails (block) so a keyless install cannot
        //     auto-advance a deck whose rendered text was never read.
        const specCopy = typeof c.params?.specCopy === 'string' ? c.params.specCopy : '';
        const ocr = await visionTextOCR(manifest);
        if (ocr === null && !hasVisionKey) {
          // NO vision key on this box → the spelling-fidelity gate cannot run.
          // SKIP it (excluded from the score); pass stays false (unverified).
          visionSkipped = true;
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            skipped: true,
            reason:
              'AF-SPELL skipped: no vision key configured, so the rendered words could not be read/verified ' +
              'on this box — not counted toward the artifact score. Configure a vision-capable LLM key ' +
              '(OPENAI_API_KEY / GOOGLE_API_KEY) for QC to enforce this gate.',
          });
        } else if (ocr === null) {
          // A vision key IS configured but every OCR call errored → FAIL CLOSED.
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            reason:
              'AF-SPELL FAIL-CLOSED: a vision key is configured but the rendered text could not be read ' +
              '(every OCR call errored), so its spelling is unverified against the spec copy. Blocking until a ' +
              'vision pass can read the rendered words (auto-retries once the vision provider is reachable).',
          });
        } else {
          const cmp = compareSpellingFidelity(ocr.renderText, specCopy);
          results.push({
            id: c.id,
            description: c.description,
            pass: cmp.pass,
            reason: cmp.pass
              ? cmp.explanation
              : `${cmp.explanation} (slide(s) read: ${ocr.slidesRead}).`,
          });
        }
        break;
      }

      case 'pipeline_complete': {
        // AF-PIPELINE-COMPLETE pipeline-completeness gate (v4.48.0). FAIL-CLOSED,
        // no vision call: a pure filesystem-presence check that the deck went
        // through the real Presentations pipeline (research → copy/image QC →
        // media-librarian GHL upload). Resolve the run dir from the FIRST deck
        // artifact (.pptx/.pdf preferred, else any valid artifact) and collect
        // the three required records. Absent records ⇒ the deck is NOT done.
        const deckItem =
          manifest.find(
            (m) => m.valid && m.path && /\.(pptx|pdf|key)$/i.test(m.path),
          ) ?? manifest.find((m) => m.valid && m.path);
        if (!deckItem?.path) {
          // No locatable artifact path to anchor the run-dir search → block.
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            reason:
              'AF-PIPELINE-COMPLETE FAIL-CLOSED: no deck artifact path available to locate the pipeline run dir. ' +
              'Cannot prove the deck went through research / QC / GHL-upload — the deck is NOT done.',
          });
        } else {
          const records = collectPipelineRecords(deckItem.path);
          const cmp = checkPipelineCompleteness(records);
          results.push({
            id: c.id,
            description: c.description,
            pass: cmp.pass,
            reason: cmp.pass ? cmp.explanation : `${cmp.explanation} (run dir resolved from: ${deckItem.path}).`,
          });
        }
        break;
      }

      case 'coverage': {
        // AF-COVERAGE coverage / anti-compression gate (v4.49.0). FAIL-CLOSED,
        // no vision call: a pure read of the run-dir targets (intake.json /
        // mission_prd.json) + the deck's actual slide count from the manifest.
        // The deck must honor the Director's content-driven slide_count_target
        // (≥ 90%) OR an explicit client_requested_slide_cap; an undersized deck
        // with no cap on record is the silent-compression failure mode. Resolve
        // the run dir from the FIRST deck artifact (.pptx/.pdf preferred, else
        // any valid artifact). An absent target / unreadable run dir blocks.
        const deckItem =
          manifest.find(
            (m) => m.valid && m.path && /\.(pptx|pdf|key)$/i.test(m.path),
          ) ?? manifest.find((m) => m.valid && m.path);
        if (!deckItem?.path) {
          results.push({
            id: c.id,
            description: c.description,
            pass: false,
            reason:
              'AF-COVERAGE FAIL-CLOSED: no deck artifact path available to locate the pipeline run dir / read the ' +
              'slide_count_target. Cannot prove the deck covers the client\'s content — the deck is NOT done.',
          });
        } else {
          const actualSlideCount = countDeckSlides(manifest);
          const inputs = collectCoverageInputs(deckItem.path, actualSlideCount);
          const cmp = checkCoverage(inputs);
          results.push({
            id: c.id,
            description: c.description,
            pass: cmp.pass,
            reason: cmp.pass ? cmp.explanation : `${cmp.explanation} (run dir resolved from: ${deckItem.path}).`,
          });
        }
        break;
      }

      default: {
        // Custom criterion: always pass (unimplemented custom criteria should not block)
        results.push({
          id: c.id,
          description: c.description,
          pass: true,
          reason: 'Custom criterion — treated as pass (not yet implemented)',
        });
      }
    }
  }

  // Score over the SCORED criteria only — vision gates skipped for lack of a key
  // are excluded so a keyless box is judged on its deterministic checks
  // (existence / valid_image / pipeline_complete / coverage) rather than silently
  // failing on every unverifiable render gate. Skipped criteria stay in `results`
  // (pass=false) for transparency; they are neither a pass nor a counted failure.
  const scored = results.filter((r) => !r.skipped);
  const passCount = scored.filter((r) => r.pass).length;
  const total = scored.length;
  const ratio = total > 0 ? passCount / total : 1;

  // Score: 10.0 for all (scored) pass, scales down proportionally.
  // Gate: all scored criteria must pass for ≥ 8.5 (the one "fail" criterion blocks).
  const allPass = scored.every((r) => r.pass);
  const score = allPass ? 10.0 : Math.max(2.0, ratio * 8.4); // cap at 8.4 if any fail

  return {
    score,
    pass: score >= QC_PASS_THRESHOLD,
    results,
    visionSkipped,
  };
}

/**
 * Call the LLM with a vision prompt: "Does this image depict X?"
 *
 * Three-way return (QC-05 discriminates no-key from an errored call):
 *   - { yes, confidence, explanation } — a real vision verdict.
 *   - null                             — the check is NOT APPLICABLE / cannot run
 *                                        for a benign reason (no subject, NO vision
 *                                        key configured, or no image to inspect).
 *                                        The caller treats this as a NEUTRAL SKIP —
 *                                        this is the keyless-heuristic path, not an
 *                                        error.
 *   - { unverifiable: true, reason }   — a vision key IS configured but the call
 *                                        errored (unreadable artifact / provider
 *                                        error / non-200). The caller FAILS CLOSED
 *                                        (never passes an unverified subject match),
 *                                        mirroring AF-LANG / AF-NUM / AF-SPELL.
 */
async function visionMatchCheck(
  manifest: DeliverableManifestItem[],
  subject: string,
): Promise<{ yes: boolean; confidence: number; explanation: string } | { unverifiable: true; reason: string } | null> {
  if (!subject.trim()) return null; // criterion not applicable — neutral skip

  const openAiKey = process.env.OPENAI_API_KEY;
  const googleKey =
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY;

  // NO-KEY path: a keyless box cannot run a vision check. This is a separate
  // heuristic, NOT an error — return null so the caller treats it as a neutral
  // skip. Fail-closed (below) applies ONLY when a key IS configured.
  if (!openAiKey && !googleKey) return null;

  // A vision key IS configured from here on. Any FAILURE below is an error that
  // must fail closed (QC-05) — never a silent pass of an unverified subject.

  // Find first valid image in manifest
  const imageItem = manifest.find((m) => m.valid && m.type === 'image' && m.path);
  if (!imageItem?.path) return null; // no image to inspect — existence criterion covers this; neutral

  // Read file as base64. safeReadFileBuffer never blocks on a TCC-gated artifact
  // path (returns null instead of hanging the sweep forever).
  const buf = safeReadFileBuffer(imageItem.path);
  if (!buf) {
    return {
      unverifiable: true,
      reason: `the artifact could not be read for subject verification (${imageItem.path})`,
    };
  }
  const b64: string = buf.toString('base64');

  const prompt = `Look at this image. Does it depict: "${subject}"?
Reply with ONLY this JSON (no other text):
{"yes": <boolean>, "confidence": <0.0-1.0>, "explanation": "<one sentence>"}`;

  // Try OpenAI vision (gpt-4o-mini supports vision)
  if (openAiKey) {
    try {
      const ext = imageItem.path.slice(imageItem.path.lastIndexOf('.') + 1).toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openAiKey}` },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}`, detail: 'low' } },
            ],
          }],
          max_tokens: 100,
          temperature: 0,
        }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
        const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
        const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const parsed = JSON.parse(cleaned) as { yes: boolean; confidence: number; explanation: string };
        return { yes: !!parsed.yes, confidence: Number(parsed.confidence) || 0.5, explanation: parsed.explanation ?? '' };
      }
    } catch { /* fall through to Google */ }
  }

  // Google Gemini vision fallback
  if (googleKey) {
    try {
      const model = process.env.QC_SCORER_MODEL || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${googleKey}`;
      const ext = imageItem.path.slice(imageItem.path.lastIndexOf('.') + 1).toLowerCase();
      const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inline_data: { mime_type: mime, data: b64 } },
            ],
          }],
          generationConfig: { temperature: 0, maxOutputTokens: 200 },
        }),
      });
      if (resp.ok) {
        const data = (await resp.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
        const raw = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
        const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const parsed = JSON.parse(cleaned) as { yes: boolean; confidence: number; explanation: string };
        return { yes: !!parsed.yes, confidence: Number(parsed.confidence) || 0.5, explanation: parsed.explanation ?? '' };
      }
    } catch { /* no vision key or error */ }
  }

  // A vision key was configured but EVERY call failed / returned non-200.
  // Fail closed (QC-05): the subject match is unverified, so the caller must
  // NOT pass it blind.
  return {
    unverifiable: true,
    reason: 'every configured vision-model call failed (provider error / non-200 response)',
  };
}

/**
 * AF-LANG vision check (v4.45.0).
 *
 * Reads the rendered text in an image/deck deliverable and asks the vision LLM
 * whether ALL visible text is (a) legible (not garbled, not mojibake, no broken
 * glyphs / tofu boxes) and (b) in the expected language/script. Used for the
 * `language_match` criterion.
 *
 * Checks EVERY valid image in the manifest (a deck has many slides); if ANY
 * slide fails the legibility/language test, the whole criterion fails so the
 * deck is re-rendered.
 *
 * Returns:
 *   { legible: boolean, confidence, explanation }  — a real vision verdict, OR
 *   null  — when NO vision key is available or every call errored. The caller
 *           treats null as FAIL-CLOSED (block until verifiable), never as pass.
 *
 * Uses detail:'high' (OpenAI) / full-res inline data (Gemini) because reading
 * small slide text reliably needs the high-detail path.
 */
async function visionLanguageCheck(
  manifest: DeliverableManifestItem[],
  expectedLanguage: string,
): Promise<{ legible: boolean; confidence: number; explanation: string } | null> {
  const openAiKey = process.env.OPENAI_API_KEY;
  const googleKey =
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY;

  if (!openAiKey && !googleKey) return null;

  const imageItems = manifest.filter((m) => m.valid && m.type === 'image' && m.path);
  if (imageItems.length === 0) return null;

  const prompt = `You are checking the RENDERED TEXT in this image (e.g. a presentation slide).
Expected language/script: ${expectedLanguage} (Latin script unless the expected language uses another script).
Answer these questions about ALL visible text in the image:
  1. Is every piece of visible text legible — NOT garbled, NOT mojibake, NO broken/placeholder glyphs (tofu boxes □), NO random Unicode noise?
  2. Is the text in the expected language/script (no UNINTENDED Chinese/Japanese/Korean/other non-expected characters)?
"legible" must be true ONLY if BOTH are satisfied.
Reply with ONLY this JSON (no other text):
{"legible": <boolean>, "confidence": <0.0-1.0>, "explanation": "<one sentence naming any garbled/wrong-script text you saw>"}`;

  // Track whether at least one provider actually answered (so we can tell
  // "all calls errored" (→ null, fail-closed) from "a slide genuinely failed".
  let anyAnswered = false;
  let worst: { legible: boolean; confidence: number; explanation: string } | null = null;

  const recordVerdict = (v: { legible: boolean; confidence: number; explanation: string }) => {
    anyAnswered = true;
    // Worst-wins: any illegible slide fails the whole deck.
    if (worst === null || (worst.legible && !v.legible)) worst = v;
  };

  for (const imageItem of imageItems) {
    if (!imageItem.path) continue;
    // safeReadFileBuffer never blocks on a TCC-gated artifact path.
    const _imgBuf = safeReadFileBuffer(imageItem.path);
    if (!_imgBuf) continue;
    const b64: string = _imgBuf.toString('base64');
    const ext = imageItem.path.slice(imageItem.path.lastIndexOf('.') + 1).toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';

    let verdict: { legible: boolean; confidence: number; explanation: string } | null = null;

    // Try OpenAI vision first (gpt-4o-mini supports vision).
    if (openAiKey) {
      try {
        const resp = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openAiKey}` },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}`, detail: 'high' } },
              ],
            }],
            max_tokens: 120,
            temperature: 0,
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
          const raw = data.choices?.[0]?.message?.content?.trim() ?? '';
          const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
          const parsed = JSON.parse(cleaned) as { legible: boolean; confidence: number; explanation: string };
          verdict = { legible: !!parsed.legible, confidence: Number(parsed.confidence) || 0.5, explanation: parsed.explanation ?? '' };
        }
      } catch { /* fall through to Google for this slide */ }
    }

    // Google Gemini vision fallback for this slide.
    if (!verdict && googleKey) {
      try {
        const model = process.env.QC_SCORER_MODEL || 'gemini-2.5-flash';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${googleKey}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mime, data: b64 } },
              ],
            }],
            generationConfig: { temperature: 0, maxOutputTokens: 200 },
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
          const raw = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
          const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
          const parsed = JSON.parse(cleaned) as { legible: boolean; confidence: number; explanation: string };
          verdict = { legible: !!parsed.legible, confidence: Number(parsed.confidence) || 0.5, explanation: parsed.explanation ?? '' };
        }
      } catch { /* slide errored on both providers */ }
    }

    if (verdict) {
      recordVerdict(verdict);
      // Short-circuit: a single illegible slide fails the whole deck.
      if (!verdict.legible) return verdict;
    }
  }

  // If no provider ever answered, fail-closed (null). Otherwise return the
  // worst verdict observed (all legible → legible:true).
  return anyAnswered ? worst : null;
}

/**
 * AF-NUM money OCR (v4.46.0).
 *
 * Reads EVERY valid image in the manifest and asks the vision LLM to transcribe
 * the literal currency/dollar amounts it can see on each slide. The transcribed
 * text from all slides is concatenated and returned; the caller diffs the money
 * tokens in it against the intended spec copy via compareNumericFidelity().
 *
 * The prompt asks ONLY for verbatim dollar amounts (not interpretation) so the
 * model behaves as an OCR pass, not a judge — the pass/fail decision is made
 * deterministically in compareNumericFidelity().
 *
 * Returns:
 *   { renderText, slidesRead } — the concatenated dollar amounts read, OR
 *   null — when NO vision key is available or every call errored. The caller
 *          treats null as FAIL-CLOSED (block until verifiable), never as pass.
 */
async function visionMoneyOCR(
  manifest: DeliverableManifestItem[],
): Promise<{ renderText: string; slidesRead: number } | null> {
  const openAiKey = process.env.OPENAI_API_KEY;
  const googleKey =
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY;

  if (!openAiKey && !googleKey) return null;

  const imageItems = manifest.filter((m) => m.valid && m.type === 'image' && m.path);
  if (imageItems.length === 0) return null;

  const prompt = `Transcribe EVERY currency / dollar amount that is VISIBLE in this image (e.g. a presentation slide).
List the amounts EXACTLY as printed (keep the $ sign, commas, decimals, and ranges like $150-$300).
Do NOT infer, calculate, or add amounts that are not literally shown. If none are visible, reply with an empty list.
Reply with ONLY this JSON (no other text):
{"amounts": ["$1,197", "$997"]}`;

  let anyAnswered = false;
  const collected: string[] = [];
  let slidesRead = 0;

  const parseAmounts = (raw: string): string[] | null => {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try {
      const parsed = JSON.parse(cleaned) as { amounts?: unknown };
      if (Array.isArray(parsed.amounts)) {
        return parsed.amounts.filter((a): a is string => typeof a === 'string');
      }
      return [];
    } catch {
      return null;
    }
  };

  for (const imageItem of imageItems) {
    if (!imageItem.path) continue;
    // safeReadFileBuffer never blocks on a TCC-gated artifact path.
    const _imgBuf = safeReadFileBuffer(imageItem.path);
    if (!_imgBuf) continue;
    const b64: string = _imgBuf.toString('base64');
    const ext = imageItem.path.slice(imageItem.path.lastIndexOf('.') + 1).toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';

    let amounts: string[] | null = null;

    if (openAiKey) {
      try {
        const resp = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openAiKey}` },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}`, detail: 'high' } },
              ],
            }],
            max_tokens: 200,
            temperature: 0,
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
          amounts = parseAmounts(data.choices?.[0]?.message?.content?.trim() ?? '');
        }
      } catch { /* fall through to Google for this slide */ }
    }

    if (amounts === null && googleKey) {
      try {
        const model = process.env.QC_SCORER_MODEL || 'gemini-2.5-flash';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${googleKey}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mime, data: b64 } },
              ],
            }],
            generationConfig: { temperature: 0, maxOutputTokens: 256 },
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
          amounts = parseAmounts(data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '');
        }
      } catch { /* slide errored on both providers */ }
    }

    if (amounts !== null) {
      anyAnswered = true;
      slidesRead += 1;
      collected.push(...amounts);
    }
  }

  // No provider ever answered ⇒ fail-closed (null). Otherwise return the
  // concatenated amounts (may be empty string = render showed no money).
  return anyAnswered ? { renderText: collected.join(' '), slidesRead } : null;
}

/**
 * AF-SPELL text OCR (v4.47.0).
 *
 * Reads EVERY valid image in the manifest and asks the vision LLM to transcribe
 * the literal overlay TEXT it can see on each slide, verbatim, including any
 * acronyms. The transcribed text from all slides is concatenated and returned;
 * the caller diffs the word tokens in it against the intended spec copy via
 * compareSpellingFidelity().
 *
 * The prompt asks ONLY for verbatim transcription (not interpretation or
 * correction) so the model behaves as an OCR pass, not a judge — critically it
 * MUST transcribe a misspelling exactly as printed (ZCH, not "corrected" to ZHC),
 * otherwise the gate could never see the garble. The pass/fail decision is made
 * deterministically in compareSpellingFidelity().
 *
 * Reuses the same dual-provider vision path as AF-LANG / AF-NUM (OpenAI gpt-4o-mini
 * vision first, Gemini fallback), detail:'high' for reliable small-text reads.
 *
 * Returns:
 *   { renderText, slidesRead } — the concatenated transcribed text, OR
 *   null — when NO vision key is available or every call errored. The caller
 *          treats null as FAIL-CLOSED (block until verifiable), never as pass.
 */
async function visionTextOCR(
  manifest: DeliverableManifestItem[],
): Promise<{ renderText: string; slidesRead: number } | null> {
  const openAiKey = process.env.OPENAI_API_KEY;
  const googleKey =
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY;

  if (!openAiKey && !googleKey) return null;

  const imageItems = manifest.filter((m) => m.valid && m.type === 'image' && m.path);
  if (imageItems.length === 0) return null;

  const prompt = `Transcribe ALL text that is VISIBLE in this image (e.g. a presentation slide), EXACTLY as printed.
Copy every word, heading, label, and acronym LETTER-FOR-LETTER. Do NOT correct spelling, do NOT expand or fix acronyms, do NOT paraphrase — if a word is misspelled on the slide, transcribe the misspelling verbatim.
Reply with ONLY this JSON (no other text):
{"text": "<all visible text, space-separated, verbatim>"}`;

  let anyAnswered = false;
  const collected: string[] = [];
  let slidesRead = 0;

  const parseText = (raw: string): string | null => {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try {
      const parsed = JSON.parse(cleaned) as { text?: unknown };
      return typeof parsed.text === 'string' ? parsed.text : '';
    } catch {
      return null;
    }
  };

  for (const imageItem of imageItems) {
    if (!imageItem.path) continue;
    // safeReadFileBuffer never blocks on a TCC-gated artifact path.
    const _imgBuf = safeReadFileBuffer(imageItem.path);
    if (!_imgBuf) continue;
    const b64: string = _imgBuf.toString('base64');
    const ext = imageItem.path.slice(imageItem.path.lastIndexOf('.') + 1).toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';

    let text: string | null = null;

    if (openAiKey) {
      try {
        const resp = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openAiKey}` },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}`, detail: 'high' } },
              ],
            }],
            max_tokens: 600,
            temperature: 0,
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
          text = parseText(data.choices?.[0]?.message?.content?.trim() ?? '');
        }
      } catch { /* fall through to Google for this slide */ }
    }

    if (text === null && googleKey) {
      try {
        const model = process.env.QC_SCORER_MODEL || 'gemini-2.5-flash';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${googleKey}`;
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { inline_data: { mime_type: mime, data: b64 } },
              ],
            }],
            generationConfig: { temperature: 0, maxOutputTokens: 800 },
          }),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
          text = parseText(data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '');
        }
      } catch { /* slide errored on both providers */ }
    }

    if (text !== null) {
      anyAnswered = true;
      slidesRead += 1;
      if (text) collected.push(text);
    }
  }

  // No provider ever answered ⇒ fail-closed (null). Otherwise return the
  // concatenated text (may be empty string = render showed no text).
  return anyAnswered ? { renderText: collected.join(' '), slidesRead } : null;
}

// ---------------------------------------------------------------------------
// §4 — Un-reroutable failure detection
// ---------------------------------------------------------------------------

/**
 * Determine whether a QC failure is un-reroutable (i.e., caused by a factor
 * the executor cannot fix: brief wording, missing metadata, no SOP assigned).
 *
 * Un-reroutable failures MUST NOT trigger the reroute loop (never sent back to
 * `backlog` for another attempt — re-running cannot fix what the executor
 * cannot influence).
 *
 * LOOP-FIX-20260827: this used to mean the task sat in `review` with an
 * explanatory event and NOTHING further ever acted on it — the qc-review-sweep
 * would rescore it again in ~10 minutes, forever, since the verdict never
 * changes on unchanged content. Task 9102529d did exactly that for 8h44m
 * (11+ identical rescores). The caller (runQCOnReview) now transitions the
 * task to `blocked` IMMEDIATELY on an unrouteable verdict — see
 * blockTaskForQC() — instead of waiting for QC_MAX_REROUTES.
 *
 * Returns { unrouteable: true, reason } if un-reroutable, else { unrouteable: false }.
 */
export function classifyFailure(result: QCResult): { unrouteable: boolean; reason?: string } {
  if (result.pass) return { unrouteable: false };

  // no-criteria path: the SOP is missing — executor cannot fix this
  if (result.scoringPath === 'no-criteria') {
    return {
      unrouteable: true,
      reason: `QC cannot evaluate: no SOP or acceptance criteria assigned. Human review required. (Reason: ${result.reason})`,
    };
  }

  // Gap analysis: look for un-reroutable signals in the gap list
  const allGapsText = [...result.gaps, result.reason].join(' ').toLowerCase();
  const unrouteableSignals = [
    /brief.*wording/,
    /request.*too.*vague/,
    /missing.*metadata/,
    /no.*sop.*assigned/,
    /no.*criteria/,
    /cannot.*verify.*completion/,
    /description.*too.*brief.*to.*verify/,
    /terse.*brief/,
  ];

  for (const pattern of unrouteableSignals) {
    if (pattern.test(allGapsText)) {
      return {
        unrouteable: true,
        reason: `QC failure is un-reroutable (executor cannot influence: ${result.gaps.slice(0, 2).join('; ')}). Human review required.`,
      };
    }
  }

  return { unrouteable: false };
}

// ---------------------------------------------------------------------------
// §4 — Owner-approval lane helpers
// ---------------------------------------------------------------------------

/**
 * Check if a task is source=owner (for the owner-approval lane).
 * We check the description for the provenance marker injected by the ingest route.
 */
export function isOwnerTask(description: string | null | undefined): boolean {
  if (!description) return false;
  // ingest route writes "Source: owner" into description
  return /\bsource:\s*owner\b/i.test(description);
}

/**
 * Emit the owner-approval event (A13 / E4).
 *
 * §4: when source=owner AND artifact passes criteria, the terminal step is
 * "deliver to owner for approval" via Telegram — NOT autonomous gating.
 *
 * E4: the notice is a QUESTION, not a web request. It opens the card's
 * `owner_block` question and pushes it once through the store, so the client
 * reads a code and can answer YES in chat (owner-questions applies it), instead
 * of reading `PATCH <address> {"status":"done"}` — a web request, not a human
 * action. The board event keeps the audit trail and carries the code too.
 *
 * The store's `owner_block` answer completes a review card with a YES
 * (answerOwnerQuestion applies review→done through transition()) and resumes a
 * BLOCKED card, so the same one record answers both shapes of ask. This path
 * leaves the card in `review` when the question is opened (decision: owner
 * decides); the owner's YES is what moves it to done.
 */
export function emitOwnerApprovalPending(
  taskId: string,
  taskTitle: string,
  artifactPath: string | null | undefined,
  // Kept in the signature: every caller passes it, and a later lane may put the
  // board link in the notice. E4's notice carries no web address on purpose.
  _missionControlUrl: string,
): void {
  const now = new Date().toISOString();

  const artifactNote = artifactPath ? ` The file is called "${path.basename(artifactPath)}".` : '';
  const question =
    `"${taskTitle.trim()}" passed our quality check and is ready for you to look at.${artifactNote} ` +
    `Nothing further goes out until you say yes.`;
  const recommendation =
    `I recommend: approve it as it stands. Reply YES and I will mark "${taskTitle.trim()}" done. ` +
    `If you want changes instead, say what to change in your own words.`;

  // The one record: an owner question. `openOwnerQuestion` refuses a blank
  // recommendation and an operator/archived card; a refusal falls through to
  // the plain notice below rather than going silent.
  let code: string | null = null;
  try {
    const opened = openOwnerQuestion({ taskId, kind: 'owner_block', question, recommendation });
    if (opened.ok) {
      code = opened.row.short_code;
      pushOwnerQuestion(opened.row.id);
    }
  } catch (err) {
    console.error('[QCScorer] owner-approval question failed (non-fatal):', (err as Error).message);
  }
  const codeLine = code ? ` (ref ${code})` : '';

  run(
    `INSERT INTO events (id, type, task_id, message, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      uuidv4(),
      'qc_owner_approval_pending',
      taskId,
      `[QC-OWNER-APPROVAL] Task "${taskTitle}" passed artifact criteria and is awaiting owner approval.${artifactNote}${codeLine}`,
      now,
    ],
  );

  // Also write a task_status_changed event so the board timeline shows it
  run(
    `INSERT INTO events (id, type, task_id, message, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      uuidv4(),
      'task_status_changed',
      taskId,
      `[QC-OWNER-APPROVAL] "${taskTitle}" criteria passed — awaiting the owner's yes${codeLine}`,
      now,
    ],
  );

  // ── OWNER NOTIFICATION (OWNER-APPROVAL PENDING) ───────────────────────
  // The store push above IS the notice. Only when the store refused (operator
  // card, archived card, no table) does the plain owner send run, so the client
  // still hears once — never twice. Neither branch carries a web request.
  if (!code) {
    try {
      notifyOwner(
        `👀 Review needed: "${taskTitle}" passed our quality check and is waiting for your yes.${artifactNote} ` +
        `Reply YES to approve it, or tell me what to change.`,
      );
    } catch (notifyErr) {
      console.error('[QCScorer] owner-approval notify error (non-fatal):', (notifyErr as Error).message);
    }
  }
  // ── End OWNER NOTIFICATION (OWNER-APPROVAL PENDING) ──────────────────
}

// ---------------------------------------------------------------------------
// B-U12 / U26 — producer-scorecard contract (QC-contract fix)
// ---------------------------------------------------------------------------

/** The producer-posted QC verdict, read off the newest `completed` activity. */
interface ProducerScorecard {
  activityId: string;
  qcGate: string | null;
  qcScore: number | null;
  qcPassed: boolean | null;
  scorecardPath: string | null;
  /** B-U11 (Page-QC v2) extension fields — read now, populated later. */
  pageQcScore: number | null;
  pageQcPassed: boolean | null;
  /**
   * U117 (E6-3/G9) extension fields — the ONB `grade_comms_conformance()`
   * verdict, posted as additive fields on this SAME row (never a second
   * activity — see `isCommsQcConformanceEnabled`'s docstring).
   * `commsQcPassed === null` covers BOTH "no producer ever ran the comms
   * check" and the ONB SKIP shape (`applicable:false` / no-judge-key) —
   * both must never block (SKIP-never-blocks); only an explicit `false`
   * blocks.
   */
  commsQcPassed: boolean | null;
  commsHardMisses: string[] | null;
}

/**
 * Read the newest `completed` task_activities row for a review card and, ONLY
 * when it carries the producer-scorecard contract (`qc_gate` present in its
 * metadata — the exact shape `cc_board.py:post_qc_score()` posts), return the
 * parsed verdict. Returns null when the newest completed activity carries no
 * such metadata (nothing posted, or the newest completed activity is
 * unrelated to QC) — the caller falls back to today's fully-independent scoring.
 */
function resolveProducerScorecard(taskId: string): ProducerScorecard | null {
  const row = queryOne<{ id: string; metadata: string | null }>(
    `SELECT id, metadata FROM task_activities
     WHERE task_id = ? AND activity_type = 'completed' AND metadata IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [taskId],
  );
  if (!row || !row.metadata) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.metadata) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !('qc_gate' in parsed)) return null;

  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const strArr = (v: unknown): string[] | null =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : null;

  return {
    activityId: row.id,
    qcGate: str(parsed.qc_gate),
    qcScore: num(parsed.qc_score),
    qcPassed: bool(parsed.qc_passed),
    scorecardPath: str(parsed.scorecard_path),
    pageQcScore: num(parsed.page_qc_score),
    pageQcPassed: bool(parsed.page_qc_passed),
    // U117 (E6-3/G9) — additive fields, same row (see interface docstring).
    commsQcPassed: bool(parsed.comms_qc_passed),
    commsHardMisses: strArr(parsed.comms_hard_misses),
  };
}

/**
 * Fail-closed verification for a producer-posted `scorecard_path`: the file
 * must exist and be readable so the CC side can re-parse the verdict rather
 * than trust an unreadable/vanished path. Returns false on ANY problem — the
 * caller then falls back to today's independent-scoring behavior unchanged
 * (regression-safe: an unreadable scorecard never blocks or misroutes a card).
 */
function verifyProducerScorecardFile(scorecardPath: string): boolean {
  try {
    const resolved = scorecardPath.replace(/^~/, process.env.HOME || '');
    const raw = safeReadFileUtf8(resolved);
    if (!raw || raw.trim().length === 0) return false;
    // Best-effort re-parse: most scorecards are JSON (fab-qc.json / page-qc.json).
    // A parse failure does NOT fail the read — the contract only requires the
    // file exist + be readable; downstream comparison uses the metadata fields
    // already posted alongside it, not the file's internal structure.
    try {
      JSON.parse(raw);
    } catch {
      /* non-JSON scorecard body is still an honest, readable file */
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Run QC scoring for a task that just entered `review` status.
 *
 * Per-department: resolves the task's OWN department QC agent (role_type='qc')
 * and uses that agent's persona and model for the scoring LLM call + event.
 * Falls back to heuristic when no QC agent is found or no API key is set.
 *
 * Side effects:
 *   - Writes a `qc_review` event to the events table (always), including the
 *     QC agent's name when resolved (audit trail shows WHICH specialist scored)
 *   - If PASS: moves task to `done` (writes another `task_completed` event)
 *   - If FAIL: moves task back to `in_progress` with gap notes
 *
 * INDEPENDENT QC (v4.45.0): this function is the SOLE authority that scores a
 * task and advances it review→done. It ALWAYS re-scores from scratch against the
 * actual deliverables/criteria; it NEVER reads or trusts any builder-written
 * "qc-report" / self-asserted score. (No self-score is even ingested: the task
 * PATCH schema accepts no qc_score field, and task_qc_results is analytics-only,
 * read solely by grading.ts — never to gate the advance.) The builder is gated
 * out of the review→done transition at the PATCH route. So a builder that writes
 * its own grade has zero effect: the independent pass below is what runs.
 *
 * BEST-EFFORT: any error is logged; the task stays in `review` if we can't score.
 * Designed to be called fire-and-forget after the PATCH route responds.
 *
 * @returns QCResult | null (null = QC was disabled or errored)
 */
// ---------------------------------------------------------------------------
// FIX 7 — engine-owned deck-parent QC lane (deterministic artifact checklist)
// ---------------------------------------------------------------------------

interface EngineOwnedDeckRow {
  id: string;
  title: string;
  description: string | null;
  department: string | null;
  source: string | null;
  status: string;
  qc_reroute_attempts: number | null;
}

/**
 * FIX 7 — score an engine-owned deck PARENT card on the deterministic artifact
 * checklist ONLY, and on a pass with a registered process certificate promote
 * review→done with actor `qc-scorer`.
 *
 * Called from runQCOnReview AFTER the build_deck_phase child skip and BEFORE
 * any LLM-judge machinery. The generic lanes stay untouched for every other
 * card; this lane exists because the judge has never passed a deck (260
 * scored, average 2.8, zero pass) and the fix's HOW names the deterministic
 * artifact path (`hasRenderGates` criteria through evaluateCriteria) as the
 * promotion path for engine-owned cards.
 *
 * Manifest: built the same way the generic invariant-A block builds it —
 * registered deliverables of evidence-bearing types, each probed (bundle
 * re-verification included) so a decoy cannot ride the checklist. Zero
 * registered deliverables is the engine's own failure to register, not the
 * judge's: fail the pass with an explicit [QC-DECK-NO-EVIDENCE] event and
 * reroute-or-block like any artifact miss (never silently hold).
 *
 * Promotion: requiresRegisteredCertificate() pre-check (U031 contract) —
 * without the registered certificate the card is HELD in review with a loud
 * event (the same F14 posture the generic path uses). With it, transition()
 * performs the CAS'd review→done; a CAS conflict is a lost race, not an error.
 *
 * Task status is only ever touched through transition() — never a raw UPDATE.
 */
export async function runEngineOwnedDeckQC(
  task: EngineOwnedDeckRow,
  taskId: string,
  now: string,
): Promise<QCResult> {
  // ── 1. Build the deliverable manifest (generic-path semantics) ────────────
  interface DeliverableRow7 {
    id: string;
    title: string;
    path: string | null;
    deliverable_type: string;
  }
  let deliverableManifest: DeliverableManifestItem[] | null = null;
  let noEvidence = false;
  try {
    const delivRows = queryAll<DeliverableRow7>(
      `SELECT id, title, path, deliverable_type FROM task_deliverables WHERE task_id = ?`,
      [taskId],
    );
    const fileRows = delivRows.filter(
      (d) => EVIDENCE_DELIVERABLE_TYPES.has(d.deliverable_type) && d.path,
    );
    if (fileRows.length === 0) {
      noEvidence = true;
    } else {
      deliverableManifest = await Promise.all(fileRows.map(buildDeliverableManifestItem));

      const allInvalid = deliverableManifest.every((d) => !d.valid);
      const allIoDeferred =
        allInvalid && deliverableManifest.every((d) => d.ioDeferred === true);
      if (allIoDeferred) {
        // Transient I/O — same hold-in-review posture as the generic path.
        const deferredReasons = deliverableManifest.map(
          (d) => d.invalidReason ?? `unreadable: ${d.path}`,
        );
        run(
          `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
          [
            uuidv4(),
            'qc_review',
            taskId,
            `[QC-DEFERRED-IO] Deck deliverable(s) exist but could not be read (transient I/O). Held in review; will retry — NOT a quality fail. Paths: ${deferredReasons.join('; ')}`,
            now,
          ],
        );
        return {
          score: 0,
          pass: false,
          reason: `Deliverable I/O deferred — file(s) exist but could not be read: ${deferredReasons.join('; ')}`,
          gaps: deferredReasons,
          scoringPath: 'llm',
        };
      }
      if (allInvalid) {
        noEvidence = true;
      }
    }
  } catch (manifestErr) {
    console.warn(
      '[QCScorer] FIX 7 deck manifest build failed (non-fatal, treated as no-evidence):',
      (manifestErr as Error).message,
    );
    deliverableManifest = null;
    noEvidence = true;
  }

  if (noEvidence || !deliverableManifest) {
    // Engine registered nothing reachable — a structural miss on the producer
    // side. Same increment-then-decide contract as the generic instant-fail.
    const noEvReason =
      'No reachable deck artifact registered: the engine closed to review without a valid deliverable on the card (bundle re-verification failed or nothing registered).';
    run(
      `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        'qc_review',
        taskId,
        `[QC-DECK-NO-EVIDENCE] Score: 2.0/10 | FAIL | ${noEvReason}`,
        now,
      ],
    );
    const newAttempts = (task.qc_reroute_attempts ?? 0) + 1;
    await rerouteOrBlock({
      taskId,
      taskTitle: task.title,
      taskDescription: task.description,
      attempts: newAttempts,
      cap: QC_MAX_REROUTES,
      score: 2.0,
      reason: noEvReason,
      gaps: ['no reachable deck artifact registered'],
      kickbackNote: `[QC-FAIL] Score 2.0/10 (attempt ${newAttempts}/${QC_MAX_REROUTES}). ${noEvReason}`,
    });
    return {
      score: 2.0,
      pass: false,
      reason: noEvReason,
      gaps: ['no reachable deck artifact registered'],
      scoringPath: 'llm',
    };
  }

  // ── 2. Deterministic artifact checklist ONLY ───────────────────────────────
  // ART-001: narrow to the gates the SHIPPED artifacts can answer. Text minting
  // render gates for a markdown-only card is the badge-journey misclassification;
  // the deck-cert and pipeline content gates below stay untouched.
  const criteria = criteriaForManifest(
    deriveAcceptanceCriteria(task.title, task.description),
    deliverableManifest,
  );
  const criteriaResult = await evaluateCriteria(criteria, deliverableManifest);
  const failedCriteria = criteriaResult.results.filter((r) => !r.pass && !r.skipped);
  const failReasons = failedCriteria.map((r) => `${r.id}: ${r.reason}`);
  const passReasons = criteriaResult.results.filter((r) => r.pass).map((r) => r.id);

  const result: QCResult = {
    score: criteriaResult.score,
    pass: criteriaResult.pass,
    reason: criteriaResult.pass
      ? `FIX 7 deterministic artifact checklist PASS (${passReasons.join(', ')})${criteriaResult.visionSkipped ? ' [vision-check skipped: no LLM key]' : ''}`
      : `FIX 7 deterministic artifact checklist FAIL: ${failReasons.join('; ')}`,
    gaps: failReasons,
    scoringPath: 'llm',
  };
  console.log(
    `[QCScorer] Task "${task.title}" (${taskId}): FIX 7 engine-owned deck checklist ${criteriaResult.score.toFixed(1)}/10 (${criteriaResult.pass ? 'PASS' : 'FAIL'})`,
  );

  throwIfJobLeaseLost();
  // ── 3. Persist the QC result row (same table the grading module reads) ─────
  try {
    let deptSlug: string | null = task.department ?? null;
    if (deptSlug) deptSlug = canonicalDeptSlug(deptSlug) || deptSlug;
    const attemptNum = (task.qc_reroute_attempts ?? 0) + 1;
    // ONE verdict, not two. This used to re-derive the verdict from the score
    // alone, so every gate that can turn a PASS into a FAIL (persona
    // conformance, comms conformance, the producer/judge both-gates rule) was
    // invisible here: the durable row said passed=1 while the qc_review event
    // said FAIL and the card was re-routed. `result.pass` IS the verdict.
    const passed = result.scoringPath === 'llm' && result.pass ? 1 : 0;
    // QC-VERDICT-RECORD-20260922: the WHY rides with the score (migration 160).
    // Without it a card that failed twice at 9.5 and 9.0 against an 8.5 bar was
    // unanswerable from the database and from both pm2 logs.
    run(
      `INSERT INTO task_qc_results
         (id, task_id, workspace_id, department_slug, score, passed, scoring_path, attempt, scored_at, reason, gaps)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [uuidv4(), taskId, deptSlug, result.score, passed, result.scoringPath, attemptNum, now,
        result.reason ?? null, JSON.stringify(result.gaps ?? [])],
    );
  } catch (qcPersistErr) {
    console.warn('[QCScorer] FIX 7 task_qc_results INSERT failed (non-fatal):', (qcPersistErr as Error).message);
  }

  // ── 4. FAIL → increment-then-decide reroute/block, same as generic path ────
  if (!result.pass) {
    const newAttempts = (task.qc_reroute_attempts ?? 0) + 1;
    const kickbackNote = `[QC-FAIL] ${qcScoreVerdictClause(result.score)} (attempt ${newAttempts}/${QC_MAX_REROUTES}). `
      + `Rework needed: ${qcGapSummary(result.gaps, result.reason)}`
      + reuseInstruction(taskId);
    await rerouteOrBlock({
      taskId,
      taskTitle: task.title,
      taskDescription: task.description,
      attempts: newAttempts,
      cap: QC_MAX_REROUTES,
      score: result.score,
      reason: result.reason,
      gaps: result.gaps,
      kickbackNote,
    });
    return result;
  }

  // ── 5. PASS → registered certificate + VERIFIED completion proof required, then review→done ──
  // PRES-022: requiresRegisteredProof composes the legacy registration check
  // with the verification-receipt registry leg — a stored sha alone no longer
  // promotes; the ACTIVE, CURRENT receipt must be on record.
  //
  // QC-SONNET-R1 (PRES-022 repair — bootstrap): NO production path registered
  // receipts before this scorer ran (the engine PATCHes an identifier only,
  // and the registry's trusted-QC leg reads the scorer's own verdict events),
  // so without this step every passing deck would hold in review forever.
  // The scorer is the same trust level as the qc_review events the registry
  // reads (both are server-side), so on a PASS it records its verdict event
  // FIRST, then registers the recomputed proof for this revision, then the
  // proof check below decides. FAILs never reach here (step 4 returned), so a
  // failed QC can never seed proof (R-CC2 enforces PASS-only at read time too).
  const passVerdictAt = new Date().toISOString();
  run(
    `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
    [uuidv4(), 'qc_review', taskId,
      `[QC-AUTO] Score: ${result.score.toFixed(1)}/10 | PASS → moved to Done (FIX 7 deterministic deck lane) | ${result.reason} [path:llm][scorer:qc-scorer]`,
      passVerdictAt],
  );
  const bootstrap = bootstrapProofForPass(taskId);
  if (!bootstrap.ok) {
    console.warn(
      `[QCScorer] Task "${task.title}" (${taskId}): FIX 7 checklist PASS but proof registration refused (${bootstrap.code}: ${bootstrap.error}) — held in review`,
    );
  }
  const certReg = requiresRegisteredProof({
    taskId,
    department: task.department,
    source: task.source,
    currentStatus: task.status,
    targetStatus: 'done',
    storedCert:
      queryOne<{ process_certificate_sha: string | null }>(
        'SELECT process_certificate_sha FROM tasks WHERE id = ?',
        [taskId],
      )?.process_certificate_sha ?? null,
    sopAuthoringForTaskId: null,
  });
  if (certReg.applies && !certReg.ok) {
    const holdMsg =
      `[QC-AUTO] Score ${result.score.toFixed(1)}/10 PASS but held in review: ` +
      `${certReg.error} ${certReg.remediation ?? ''}`.trim();
    run(
      `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
      [uuidv4(), 'qc_review', taskId, holdMsg, now],
    );
    console.warn(
      `[QCScorer] Task "${task.title}" (${taskId}): FIX 7 checklist PASS but held in review — process certificate not registered`,
    );
    return result;
  }

  // (The PASS verdict event was already recorded above at bootstrap time —
  // this block writes no second copy.)

  try {
    await transition(taskId, 'done', {
      actor: 'qc-scorer',
      reason: `FIX 7: deterministic artifact checklist PASS (${result.score.toFixed(1)}/10 ≥ ${QC_PASS_THRESHOLD}) with registered process certificate`,
      expectedFrom: 'review',
    });
  } catch (txErr) {
    if (txErr instanceof TransitionError && txErr.code === 'CAS_CONFLICT') {
      console.warn(
        `[QCScorer] Task ${taskId}: FIX 7 review→done CAS conflict (already advanced) — skipping done write`,
      );
      return result;
    }
    throw txErr;
  }
  console.log(
    `[QCScorer] Task "${task.title}" (${taskId}): FIX 7 deck parent PASS ${result.score.toFixed(1)}/10 → done (actor qc-scorer)`,
  );
  return result;
}

/**
 * A40: the declared blueprint sections for a task's root persona bundle, read
 * through the SAME reader the load-evidence capture uses (requiredSectionsOf)
 * so the judge prompt and the load check can never name different contracts.
 * Returns [] when the task has no bundle, the table is absent (pre-migration
 * box), or the bundle declares nothing — the caller renders "none declared".
 */
function blueprintSectionsForJudge(taskId: string): string[] {
  try {
    const row = queryOne<{ bundle_json: string }>(
      'SELECT bundle_json FROM task_persona_bundle WHERE task_id=?',
      [taskId],
    );
    if (!row) return [];
    return requiredSectionsOf(JSON.parse(row.bundle_json));
  } catch {
    return [];
  }
}

export async function runQCOnReview(taskId: string): Promise<QCResult | null> {
  if (DISABLE_QC_SCORER) {
    console.log('[QCScorer] DISABLE_QC_AUTO_SCORER is set, skipping auto-QC');
    return null;
  }

  // CC-fixture-003 — the second of the two residuals left open by v6.0.62.
  //
  // runQCOnReview is a DURABLE path end to end. It writes the `task_qc_results`
  // row the grading module reads back as qcPassRate evidence, writes `events`
  // rows the board renders as QC history, and flips `tasks.status` (review →
  // done / backlog / blocked). With QC_FIXTURE_JSON_PATH set, scoreTaskForQC
  // returns whatever score the canned file names on the `llm` scoring path —
  // the exact path the grading module filters FOR — and QC_SIMULATE_PROVIDER_DOWN
  // forges an outage that persists as genuine judge history. Neither leaves a
  // mark on the row, so a canned verdict is indistinguishable from a real one.
  //
  // scoreTaskForQC already calls assertNoFixtureEnvInProduction(), but that is a
  // deliberate no-op outside NODE_ENV=production and therefore not containment:
  // a `next dev` box writes to the SAME mission-control.db as a live one. The
  // marker-keyed guard refuses at every NODE_ENV inside the real server process,
  // while leaving fixture mode fully usable for offline tests and smoke scripts
  // (which never set __CC_SERVER_ENTRYPOINT__) — that is exactly why
  // tests/unit/prd-2.10-qc-results-persistence.test.ts keeps passing unmodified.
  //
  // Placed here DELIBERATELY, before the try below and before the first `events`
  // write, for two reasons: that catch swallows everything into a console.error
  // and returns null, which would hide the refusal; and the earliest durable
  // write in this function is an `events` INSERT well above the task_qc_results
  // INSERT, so guarding at the task_qc_results site alone would be too late.
  assertNoFixtureDerivedServerWrite('a task_qc_results row and its QC events');

  try {
    const task = queryOne<TaskRowForQC>(
      `SELECT id, title, description, sop_id, department, source, workspace_id,
              assigned_agent_id, persona_id, status, qc_reroute_attempts
       FROM tasks WHERE id = ?`,
      [taskId],
    );

    if (!task) {
      console.warn(`[QCScorer] Task ${taskId} not found — cannot QC`);
      return null;
    }

    // Only QC tasks in review status
    if (task.status !== 'review') {
      console.log(`[QCScorer] Task ${taskId} is not in review (status: ${task.status}) — skipping`);
      return null;
    }

    // FIX 39 — ENGINE-OWNED SKIP: a `build_deck_phase` card is one phase of a
    // Presentations deck owned by the engine pipeline, not by a free agent.
    // The engine writes its own phase attestations and re-dispatches its own
    // phases; QC judging it (and failing it) can only produce [QC-AF-I14]
    // false-fails, reroute loops, and blocks the engine never asked for.
    // Skip BEFORE any deliverable/manifest logic: write one loud
    // [QC-ENGINE-OWNED] event (idempotent per pass — only when absent for this
    // pass), leave status untouched, and return without scoring.
    // K01: `funnel-campaign` joins the engine-owned sources. K01's board writer
    // (src/lib/funnel-board.ts) is the one owner of a campaign's cards; QC must
    // never quality-score, re-route or message the owner about one.
    if (task.source === 'build_deck_phase' || task.source === 'funnel-campaign' || task.source === 'ad-to-text-system') {
      const recentEngineOwned = queryOne<{ id: string }>(
        `SELECT id FROM events
         WHERE task_id = ? AND type = 'qc_review' AND message LIKE '%[QC-ENGINE-OWNED]%'
           AND ${sqlTime('created_at')} >= datetime('now', '-11 minutes')`,
        [taskId],
      );
      if (!recentEngineOwned) {
        const ownerNote = task.source === 'funnel-campaign'
          ? 'The Ultimate Funnel campaign board writer owns its cards; independent QC does not judge it.'
          : task.source === 'ad-to-text-system'
            ? 'Ad to Text manages its own campaign cards and checks their status.'
            : 'The deck pipeline owns phase attestations and re-dispatch; independent QC does not judge it.';
        console.warn(`[QCScorer] Task "${task.title}" (${taskId}): engine-owned card (source=${task.source}) — QC skips it, status unchanged`);
        run(
          `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
          [
            uuidv4(),
            'qc_review',
            taskId,
            `[QC-ENGINE-OWNED] Skipped QC: this card is engine-owned (source=${task.source}). ${ownerNote}`,
            new Date().toISOString(),
          ],
        );
      }
      return null;
    }

    // ── FIX 7 — ENGINE-OWNED PARENT: deterministic artifact checklist lane ─────
    // A `build_deck` (or legacy `presentations`) PARENT card is minted by the
    // deck engine's own ingest (cc_board.py ingest_deck_task, payload.source
    // "build_deck") and is closed to `review` by the engine's close() with the
    // run's process certificate registered (phases.py _board_register_close →
    // PATCH /api/tasks/{id} {status:"review", process_certificate_sha}).
    //
    // THE DEFECT: the generic lanes below score a review card with the LLM
    // judge (Mode A rubric / Mode B description text). The board scorer has
    // never passed a deck through those lanes (260 scored, average 2.8, zero
    // pass — the judge reads prose, never the ten-file bundle), so the parent
    // card parked in review forever and the pipeline never produced a done.
    //
    // THE LANE (per FIX 7's HOW): for an engine-owned parent, run ONLY the
    // deterministic artifact checklist — deriveAcceptanceCriteria's deck gates
    // (existence / valid_image / AF-LANG / AF-NUM / AF-SPELL skipped-by-key,
    // pipeline_complete and coverage which are pure filesystem reads) through
    // evaluateCriteria() against the deliverable manifest the engine
    // registered. No Mode B, no producer-confirmation detour, no AF-I14
    // session-trace demand keyed on a run the board cannot see.
    //
    // CERT + PROMOTION: on a checklist PASS, review→done additionally requires
    // the registered process certificate (requiresRegisteredCertificate — the
    // U031 registration gate transition() itself enforces on done). A missing
    // certificate HOLDS the card in review with an explicit event (never a
    // throw, mirroring the generic path's F14 pre-check). On a pass WITH the
    // certificate, transition review→done with actor `qc-scorer` — the same
    // one-authoritative-lifecycle-path the generic promote uses.
    //
    // The fix's contract: "the board promotes engine-owned cards on the
    // deterministic artifact path". Children stay excluded (FIX 39 skip above
    // + Fix 39's sweep exclusion); this branch covers the PARENT only.
    const deptCanon7 = task.department
      ? (canonicalDeptSlug(task.department) || task.department)
      : null;
    const isEngineOwnedDeck =
      task.source === 'build_deck' ||
      task.source === 'presentations' ||
      (deptCanon7 === 'presentations' && task.source === null);
    if (isEngineOwnedDeck) {
      return await runEngineOwnedDeckQC(task, taskId, new Date().toISOString());
    }

    // Resolve per-department QC agent (name-agnostic, canonical-slug-safe)
    const qcAgent = resolveQCAgent(task);
    if (qcAgent) {
      console.log(`[QCScorer] Resolved QC agent: "${qcAgent.name}" (id: ${qcAgent.id}) for task "${task.title}"`);
    } else {
      console.log(`[QCScorer] No dept QC agent found for task "${task.title}" — using global heuristic fallback`);
    }

    // QC-08: resolve the WRITER model (the content author's model) so the scorer
    // can enforce JUDGE != WRITER. Best-effort — null when the writer is unknown.
    const writerModel = task.assigned_agent_id
      ? (queryOne<{ model: string | null }>('SELECT model FROM agents WHERE id = ?', [task.assigned_agent_id])?.model ?? null)
      : null;

    // Fetch SOP if assigned
    let sopRow: SOPRowForQC | null = null;
    if (task.sop_id) {
      sopRow = queryOne<SOPRowForQC>(
        'SELECT id, name, success_criteria, steps, department FROM sops WHERE id = ? AND deleted_at IS NULL',
        [task.sop_id],
      ) ?? null;
    }

    // ── AF-I14 KIE.ai image-path guardrail ──────────────────────────────────────
    // MOVED: this gate now runs AFTER the artifact-registration checks below
    // (invariant A + the missing/invalid-file instant-fail), never before them.
    // It previously ran here, keyed on the TASK TITLE (describesImageOrDeckDeliverable),
    // so a task that shipped NOTHING (zero deliverables) or an unreachable file was
    // still reported as having "shipped an image/deck deliverable but no trace" —
    // a false claim that masked the real, structural gap (no artifact registered /
    // file not found). See the AF-I14 invocation after the manifest build.

    // ── Artifact-aware QC: build deliverable manifest (root-cause fix #10) ──────
    // Artifact-fulfillment is MANDATORY for artifact tasks.
    //
    // Design item #10 root-cause: the OLD path treated zero registered deliverables
    // as "no manifest → fall through to Mode-B (description text re-score)".
    // Mode-B grades the task DESCRIPTION against success_criteria, and a terse
    // brief ("create a picture of a blue duck") reliably scores below 8.5 → fail
    // → reroute loop → blocked after QC_MAX_REROUTES attempts.  The delivered
    // artifact was never inspected.
    //
    // THE FIX (two new invariants):
    //   A. If a task is an artifact task (detected via deriveAcceptanceCriteria)
    //      AND it reaches review with ZERO registered deliverables, that is a
    //      structural failure ("no artifact registered") — the agent forgot to
    //      register its output.  Return-to-orchestrator immediately; do NOT
    //      score the description and do NOT park in Blocked.
    //   B. If deliverables ARE registered, score the ARTIFACT against criteria.
    //      Mode-B (description-text scoring) is only reached for confirmed
    //      non-artifact (text/work) tasks.
    //
    // Fetch all file deliverables for this task and probe each one.
    interface DeliverableRow {
      id: string;
      title: string;
      path: string | null;
      deliverable_type: string;
    }
    let deliverableManifest: DeliverableManifestItem[] | null = null;
    // Detect artifact intent BEFORE manifest build so we can enforce invariant A.
    const artifactCriteriaForTitle = deriveAcceptanceCriteria(task.title, task.description);
    // ── Scope of the invariant-A HANDBACK, deliberately unchanged (T0-01) ─────
    // Every task now derives at least the baseline `deliverable_registered`
    // criterion, so `criteria.length > 0` no longer distinguishes an
    // artifact-PRODUCING task (image/deck) from any other. Invariant A below is
    // a specific REMEDY — bounce the card to backlog with a "register your
    // output" handback — and it must keep its original scope: firing it for
    // every task type would pre-empt the judge-availability machinery
    // (no-key parking, provider-down deferral, the bounded escalation hatch)
    // that a task with no deliverable still has to pass through on a keyless
    // box. Widening the CRITERIA is the fix; widening this handback would just
    // move the disruption somewhere it was never designed for.
    //
    // The universal stop is not here — it is the completion-evidence gate on
    // `done` itself (transition() + the PATCH route), which no scoring lane can
    // route around. This decides only WHICH lane a no-deliverable task takes.
    const isArtifactTask = artifactCriteriaForTitle.some((c) => c.type !== 'deliverable_registered');

    try {
      const delivRows = queryAll<DeliverableRow>(
        `SELECT id, title, path, deliverable_type FROM task_deliverables WHERE task_id = ?`,
        [taskId],
      );
      // Accept every file-backed deliverable type the dispatcher actually
      // registers. The auto-dispatch prompt (task-dispatcher.ts) tells agents to
      // POST image/media deliverables as type 'artifact', not 'file', so filtering
      // on 'file' alone dropped them — the manifest came back empty and QC fell
      // back to the heuristic (capped at 8.0, never clears the 8.5 gate), parking
      // every image/file task in `review` forever. 'image' is included defensively.
      // T0-01: `url` joins the set. It was previously excluded, which meant an
      // agent that did the RIGHT thing for artifact-free work — registering a
      // link to where the decision/record/resource landed — still presented an
      // empty manifest and fell through to description-only scoring. Excluding
      // the one deliverable type that fits non-file work is what made "there is
      // no file" and "there is no evidence" look like the same thing.
      // EVIDENCE_DELIVERABLE_TYPES is the shared definition (completion-evidence.ts)
      // so this manifest and the lifecycle gate can never drift apart on what counts.
      const fileRows = delivRows.filter((d) => EVIDENCE_DELIVERABLE_TYPES.has(d.deliverable_type) && d.path);

      // ── Invariant A: artifact task with zero registered deliverables ─────────
      // Return-to-orchestrator: the agent completed execution without registering
      // any output file.  This is NOT a reroute loop increment — it is a
      // structural handback so the orchestrator can re-assign or request
      // artifact registration from the worker.
      if (isArtifactTask && fileRows.length === 0) {
        const noArtifactReason = 'No artifact registered: task reached review with no reachable deliverable in task_deliverables. The executing agent must register its output before submitting for QC — a file/artifact/image deliverable for produced work, or a url deliverable pointing at where the work landed (a decision, a review, a record changed in another system).';
        console.warn(`[QCScorer] Task "${task.title}" (${taskId}): artifact task with zero registered deliverables — return-to-orchestrator (NOT blocked)`);

        const now = new Date().toISOString();
        run(
          `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
          [
            uuidv4(),
            'qc_review',
            taskId,
            `[QC-NO-ARTIFACT] No artifact registered — returning task to orchestrator. ${noArtifactReason} [path:artifact-mandatory]`,
            now,
          ],
        );

        // Call return-to-orchestrator endpoint internally (mirrors what worker agents
        // should call).  Sets status=backlog with structured handback note so the
        // ceo-delegation-sweep re-assigns correctly.  Does NOT increment the
        // QC reroute counter — this is an agent registration failure, not a
        // quality failure.
        // QC-09: the handback endpoint URL defaults to http://localhost:4000 when
        // MISSION_CONTROL_URL is unset. On a production box that default is almost
        // never reachable, so the fetch fails and the SQL fallback runs. Warn so
        // the misconfig is visible, and make the fallback write the SAME structured
        // handback (multi-line Problem/Tried/Needs/Suggested-dept note + a
        // task_returned audit event + a last_progress_at bump) the endpoint writes,
        // so the ceo-delegation-sweep can re-route correctly either way — instead
        // of the old degraded one-line `[QC-NO-ARTIFACT] <reason>` note.
        //
        // NOTE (cross-lane): the return-to-orchestrator endpoint ALSO increments
        // qc_reroute_attempts. This QC-scorer path is documented (above) as a
        // registration failure that must NOT consume a quality-reroute attempt, so
        // the SQL fallback deliberately leaves qc_reroute_attempts UNCHANGED. That
        // endpoint-increments-vs-scorer-does-not discrepancy predates this fix and
        // belongs to the return-to-orchestrator route owner to reconcile.
        const baseUrl = getMissionControlUrl();
        if (!process.env.MISSION_CONTROL_URL && process.env.NODE_ENV === 'production') {
          console.warn(
            `[QCScorer] MISSION_CONTROL_URL is unset in production — the return-to-orchestrator handback ` +
            `endpoint defaults to ${baseUrl}, which is likely unreachable; using the in-process SQL handback ` +
            `fallback (set MISSION_CONTROL_URL to silence this).`,
          );
        }

        // Structured handback note mirroring the return-to-orchestrator endpoint
        // format so the ceo-delegation-sweep reads the same diagnosis fields.
        const structuredHandbackNote = [
          `[QC-NO-ARTIFACT HANDBACK] ${now}`,
          `Problem: ${noArtifactReason}`,
          'Tried: QC auto-scorer attempted to evaluate the artifact but found zero registered deliverables in task_deliverables.',
          'Needs: The executing agent must register the output file via POST /api/tasks/[id]/deliverables before transitioning to review status.',
          task.department ? `Suggested dept: ${task.department}` : null,
        ]
          .filter(Boolean)
          .join('\n');

        const writeStructuredHandbackFallback = async (): Promise<void> => {
          // MR-04: route through transition() with extraColumns so the description
          // + last_progress_at land atomically AND the legal-transition guard +
          // preconditions + CAS run (review→backlog is legal).
          // Build the new description (prepend handback note to existing).
          const desc = task.description && task.description !== ''
            ? `${structuredHandbackNote}\n\n---\n\n${task.description}`
            : structuredHandbackNote;
          // fix2(MR-04): AWAIT the transition and gate the task_returned event +
          // broadcast on it landing. The fire-and-forget form ran the event
          // INSERT below regardless of outcome, so a lost CAS race (task no
          // longer in review) left an orphan [RETURN] event recording a handback
          // that never landed.
          let landed = false;
          try {
            await transition(taskId, 'backlog', {
              actor: 'qc-scorer',
              reason: `no-artifact handback fallback: ${noArtifactReason}`,
              expectedFrom: 'review',
              extraColumns: {
                description: desc,
                last_progress_at: now,
              },
            });
            landed = true;
          } catch (err) {
            if (err instanceof Error && !err.message.includes('CAS_CONFLICT')) {
              console.warn('[QCScorer] handback fallback transition failed:', err);
            }
          }
          if (!landed) return;
          run(
            `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
            [
              uuidv4(),
              'task_returned',
              taskId,
              `[RETURN] ${noArtifactReason} — suggests: ${task.department ?? 'general'}`,
              now,
            ],
          );
          // MR-02: broadcast so board card moves immediately.
          broadcastQCUpdate(taskId);
        };

        try {
          const handbackBody = {
            problem: noArtifactReason,
            what_i_tried: 'QC auto-scorer attempted to evaluate the artifact but found zero registered deliverables in task_deliverables.',
            what_i_think_it_needs: 'The executing agent must register the output file via POST /api/tasks/[id]/deliverables before transitioning to review status.',
            suggested_department: task.department ?? null,
            returned_by_agent_id: null,
          };
          // AUTH (SWEEP-401): server-side loopback to our own /api — no same-origin
          // Origin, so middleware Gate B 401s a POST without the bearer. Present it,
          // else this ALWAYS fell through to writeStructuredHandbackFallback() (below)
          // on a 401 rather than a genuine failure. Same class as stale-task-sweep.
          const returnResp = await fetch(`${baseUrl}/api/tasks/${taskId}/return-to-orchestrator`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...missionControlAuthHeaders() },
            body: JSON.stringify(handbackBody),
          });
          if (!returnResp.ok) {
            // Endpoint reachable but rejected/failed — write the structured handback directly.
            await writeStructuredHandbackFallback();
            console.warn(`[QCScorer] return-to-orchestrator returned ${returnResp.status} — wrote structured handback directly`);
          }
        } catch (returnErr) {
          // Endpoint unreachable — write the structured handback directly.
          await writeStructuredHandbackFallback();
          console.warn('[QCScorer] return-to-orchestrator call failed (non-fatal) — wrote structured handback directly:', (returnErr as Error).message);
        }

        return {
          score: 0,
          pass: false,
          reason: noArtifactReason,
          gaps: ['no artifact registered'],
          scoringPath: 'llm',
        };
      }
      // ── End invariant A ──────────────────────────────────────────────────────

      if (fileRows.length > 0) {
        deliverableManifest = await Promise.all(fileRows.map(buildDeliverableManifestItem));

        // Early-exit: if ALL deliverables are missing/invalid, fail immediately
        // without spending an LLM call — the reason is structural, not qualitative.
        // FIX 45 — UNREADABLE ≠ FAILED: when every invalid item is ioDeferred
        // (the file exists with bytes but could not be READ — permission-000,
        // TCC gate, EBUSY), that is a TRANSIENT I/O condition, not a quality
        // verdict. Failing it wrote "File unreadable" bounces and burned reroute
        // attempts on 34 live cards whose deliverables sat in a TCC-protected
        // directory. Instead: write ONE [QC-DEFERRED-IO] event, leave the card
        // in review, touch NO counter, and return — the qc-review-sweep's
        // standard 10-minute window re-scores it and a later read that lands
        // (permission granted, file moved out of the gated dir, mount back)
        // proceeds to a real verdict. A later pass that still cannot read
        // re-writes the deferral marker, which is the same short-cadence
        // retry-and-hold contract the [QC-DEFERRED-PROVIDER-DOWN] lane uses.
        const allInvalid = deliverableManifest.every((d) => !d.valid);
        const allIoDeferred = allInvalid && deliverableManifest.every((d) => d.ioDeferred === true);
        if (allIoDeferred) {
          const deferredReasons = deliverableManifest.map((d) => d.invalidReason ?? `unreadable: ${d.path}`);
          console.warn(
            `[QCScorer] Task "${task.title}" (${taskId}): deliverable(s) exist but unreadable (I/O) — DEFERRED in review, no transition, no counter bump: ${deferredReasons.join('; ')}`,
          );
          run(
            `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
            [
              uuidv4(),
              'qc_review',
              taskId,
              `[QC-DEFERRED-IO] Deliverable(s) exist but could not be read (transient I/O — permission or TCC gate). Held in review; will retry — NOT a quality fail, qc_reroute_attempts unchanged (${task.qc_reroute_attempts ?? 0}). Paths: ${deferredReasons.join('; ')}`,
              new Date().toISOString(),
            ],
          );
          return {
            score: 0,
            pass: false,
            reason: `Deliverable I/O deferred — file(s) exist but could not be read: ${deferredReasons.join('; ')}`,
            gaps: deferredReasons,
            scoringPath: 'llm',
          };
        }
        if (allInvalid) {
          const missingReasons = deliverableManifest.map((d) => d.invalidReason ?? `missing: ${d.path}`);
          console.warn(`[QCScorer] Task "${task.title}" (${taskId}): all deliverables missing/invalid — instant fail`);
          const failResult: QCResult = {
            score: 2.0,
            pass: false,
            reason: `All file deliverables are missing or invalid: ${missingReasons.join('; ')}`,
            gaps: missingReasons,
            scoringPath: 'llm',
          };
          const now = new Date().toISOString();
          run(
            `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
            [
              uuidv4(),
              'qc_review',
              taskId,
              `[QC-AUTO] Score: 2.0/10 | FAIL → returned to Backlog | All deliverables missing/invalid: ${missingReasons.join('; ')} [path:llm]`,
              now,
            ],
          );
          const newAttempts = (task.qc_reroute_attempts ?? 0) + 1;
          const kickbackNote = `[QC-FAIL] Score 2.0/10 (attempt ${newAttempts}/${QC_MAX_REROUTES}). Missing deliverables: ${missingReasons.join('; ')}`;
          // FIX 42: this instant-fail path must make the SAME increments-then-
          // decide call as the ordinary llm-fail cap branch — rerouteOrBlock()
          // reroutes review→backlog atomically (description + qc_reroute_attempts
          // via transition()'s extraColumns) when sub-cap, and BLOCKS through
          // blockTaskForQC() with the scorer's classified audience when
          // attempts >= cap. Before this rewire a capped card failing here was
          // rerouted a 4th time and left for intake-advance's task_capped prose
          // path — exactly the FIX 42 failure shape. The [QC-AUTO] verdict event
          // above is this path's caller-owned audit; a lost CAS race is the
          // caller's "return the fail result without a duplicate broadcast"
          // contract — identical to what this block replaced.
          await rerouteOrBlock({
            taskId,
            taskTitle: task.title,
            taskDescription: task.description,
            attempts: newAttempts,
            cap: QC_MAX_REROUTES,
            score: failResult.score,
            reason: failResult.reason,
            gaps: failResult.gaps,
            kickbackNote,
          });
          return failResult;
        }
      }
    } catch (manifestErr) {
      // Non-fatal: if manifest building errors, fall back to text-only scoring.
      console.warn('[QCScorer] Deliverable manifest build failed (non-fatal):', (manifestErr as Error).message);
      deliverableManifest = null;
    }
    // ── End artifact manifest ─────────────────────────────────────────────────

    // ── AF-I14: KIE.ai image-path guardrail (fleet-wide for image/deck work) ─────
    // Runs AFTER the artifact-registration checks above (invariant A + the
    // missing/invalid instant-fail), so it only ever fires for a task that
    // ACTUALLY shipped a valid image/deck deliverable — never for a zero- or
    // missing-deliverable task (those are already handled with their own,
    // truthful gaps). Auto-fails the image phase when the session trace shows the
    // builder used the native image_generate tool (openai-image-gen skill) instead
    // of the mandated kie_generate.py script, or called the dead endpoint
    // /api/v1/image/gpt-image, or produced no KIE.ai API activity at all.
    //
    // Scope: the KIE.ai mandate is fleet-wide for image/deck DELIVERABLES, so
    // VIOLATION-A/B/C are detected whenever such a deliverable ships AND a session
    // trace exists. The fail-CLOSED "no trace found ⇒ VIOLATION-C" branch, however,
    // only applies where an exec trace is actually expected/recorded — the
    // Presentations KIE.ai pipeline. On any other box the absence of a trace is not
    // evidence of a violation (the runtime may not record OpenClaw sessions at all),
    // so a legitimate, independently-QC'd artifact is not blocked by fail-close.
    const hasImageOrDeckIntent = describesImageOrDeckDeliverable(task.title, task.description);
    // FIX 43 (AF-I14): the guardrail fires on a REAL image or deck artifact only —
    // a valid manifest item whose type is 'image', or whose extension is a deck
    // format (.pptx/.pdf). A .json/.md/data sidecar no longer counts as an
    // image/deck ship, so a card whose only deliverable is .json is scored with
    // no [QC-AF-I14] event; a valid .pptx (or image) still triggers it.
    const afi14ImageOrDeckRe = /\.(pptx|pdf)$/i;
    const shippedValidImageOrDeck =
      !!deliverableManifest &&
      deliverableManifest.some(
        (m) => m.valid && (m.type === 'image' || afi14ImageOrDeckRe.test(m.path)),
      );
    if (hasImageOrDeckIntent && shippedValidImageOrDeck) {
      const deptCanon = task.department
        ? canonicalDeptSlug(task.department) || task.department.toLowerCase()
        : null;
      const isPresScope =
        (deptCanon ? AF_I14_DEPTS.has(deptCanon) : false) ||
        (task.assigned_agent_id ? AF_I14_AGENT_IDS.has(task.assigned_agent_id) : false);
      const afi14 = runAFI14Guardrail(
        taskId,
        task.assigned_agent_id,
        task.department,
        true, // an image/deck deliverable was actually shipped
        isPresScope, // fail-CLOSED on a missing trace only inside the pipeline scope
      );
      if (afi14.violated) {
        const afi14Msg = `[QC-AF-I14] AF-I14 image-path guardrail FAIL — ${afi14.violations.length} violation(s) in session ${afi14.sessionId ?? 'unknown'}. Violations: ${afi14.violations.join(' | ')}`;
        console.warn(`[QCScorer] Task "${task.title}" (${taskId}): AF-I14 violation — instant fail`);

        const nowAf = new Date().toISOString();
        run(
          `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
          [uuidv4(), 'qc_review', taskId, afi14Msg, nowAf],
        );

        // FIX 42: increment-then-decide via the shared rerouteOrBlock() helper —
        // sub-cap reroutes review→backlog atomically (description +
        // qc_reroute_attempts via transition()'s extraColumns, legal-transition
        // guard + CAS run); at/over the cap it BLOCKS through blockTaskForQC()
        // with the scorer's classified audience instead of rerouting a 4th time
        // and leaving the card to intake-advance's task_capped prose path. The
        // [QC-AF-I14] verdict event above is this path's caller-owned audit; a
        // lost CAS race is this path's pre-existing "return the fail result
        // without a duplicate broadcast" contract.
        const newAttempts = (task.qc_reroute_attempts ?? 0) + 1;
        const kickbackNote = `[QC-AF-I14 FAIL] AF-I14 violations (attempt ${newAttempts}/${QC_MAX_REROUTES}): ${afi14.violations.join('; ')}`;
        const afi14FailResult: QCResult = {
          score: 1.0,
          pass: false,
          reason: `AF-I14 guardrail: ${afi14.violations.length} image-path mandate violation(s) detected in session trace.`,
          gaps: afi14.violations,
          scoringPath: 'llm',
        };
        await rerouteOrBlock({
          taskId,
          taskTitle: task.title,
          taskDescription: task.description,
          attempts: newAttempts,
          cap: QC_MAX_REROUTES,
          score: afi14FailResult.score,
          reason: afi14FailResult.reason,
          gaps: afi14FailResult.gaps,
          kickbackNote,
        });

        return afi14FailResult;
      }
      if (afi14.traceFound) {
        console.log(`[QCScorer] AF-I14 guardrail PASS for task "${task.title}" (session: ${afi14.sessionId ?? 'unknown'}) — KIE.ai path confirmed, no native image_generate calls detected`);
      }
    }
    // ── End AF-I14 guardrail ──────────────────────────────────────────────────

    // §4 Criteria-based scoring for artifact tasks.
    // Invariant B: if deliverableManifest is non-empty, score the ARTIFACT.
    // Mode-B (description text re-score) is only reached for confirmed
    // non-artifact (text/work) tasks where isArtifactTask=false.
    let result: QCResult;
    const now = new Date().toISOString();

    // ── B-U12 / U26: resolve a producer-posted scorecard up front ─────────────
    // Fail-closed: a `scorecard_path` that exists in the metadata but is
    // unreadable disables the branch entirely for this pass — todays fully
    // independent scoring runs unchanged (regression-safe fallback).
    const producerScorecard = isQCProducerScorecardEnabled() ? resolveProducerScorecard(taskId) : null;
    let useProducerConfirmation = false;
    if (producerScorecard) {
      if (producerScorecard.scorecardPath) {
        useProducerConfirmation = verifyProducerScorecardFile(producerScorecard.scorecardPath);
        if (!useProducerConfirmation) {
          console.warn(
            `[QCScorer] Task "${task.title}" (${taskId}): producer scorecard_path unreadable ` +
            `(${producerScorecard.scorecardPath}) — falling back to independent scoring for this pass.`,
          );
        }
      } else {
        // Score/gate posted with no attached scorecard file — still a valid
        // producer verdict (post_qc_score allows a passed-only emission).
        useProducerConfirmation = true;
      }
    }

    // ── T0-01: a producer verdict is a CLAIM ABOUT a deliverable, not one ────
    // The producer-confirmation path takes the build side's posted verdict as
    // read and skips independent re-scoring. That is defensible when something
    // was actually built — but the verdict is metadata on a task_activities row
    // that the producing agent wrote itself, so with no deliverable behind it,
    // `{"qc_gate":"...","qc_passed":true}` is a self-issued pass certificate,
    // and honouring it promoted a task to done with nothing delivered.
    //
    // Normal flow no longer reaches here without evidence (invariant A returns
    // first), but the manifest build has a catch that nulls the manifest, so a
    // transient DB error could still land here. Re-check evidence directly
    // rather than inferring it from a variable an error path can reset:
    // "we failed to look" must not read as "there was nothing to find".
    if (useProducerConfirmation) {
      const producerEvidence = collectCompletionEvidence(taskId);
      if (!producerEvidence.hasEvidence) {
        console.warn(
          `[QCScorer] Task "${task.title}" (${taskId}): producer scorecard present but NO ` +
          'reachable deliverable is registered — the verdict cannot confirm work that ' +
          'has no evidence. Falling through to the no-evidence floor.',
        );
        useProducerConfirmation = false;
      }
    }

    if (deliverableManifest && deliverableManifest.length > 0) {
      // Artifact mode: use the pre-computed criteria (derived above for invariant A).
      //
      // QZ-001: this used to read "narrowed (ART-001) to the gates the SHIPPED
      // artifacts can answer ... a .md concepts doc draws baseline + existence".
      // That claim is measurably false and is corrected here rather than left to
      // mislead the next reader. Measured at the tip: criteriaForManifest is
      // IDENTITY (12,282-combination sweep, 0 strip events), and a .md concepts
      // card draws the baseline criterion ALONE — not "baseline + existence" —
      // when its brief names no image/deck word (measured: full=[deliverable_
      // registered], hasRenderGates=false, Mode A content review, 10 pass). A
      // brief that does name an image or deck word keeps its full gate set and
      // correctly fails closed on the missing artifact (measured: `valid_image`
      // plus the AF gates, 6.3 FALSE). That selection is made upstream, in
      // deriveAcceptanceCriteria, by KAN-003's cleaned-text detection with
      // QZ-001's resolution-only slash admission — not by narrowing here.
      const criteria = criteriaForManifest(artifactCriteriaForTitle, deliverableManifest);

      // ── Which checklist can actually JUDGE this deliverable? (T0-01) ────────
      // Branch on the RENDER gates, not on `criteria.length`. Every task now
      // derives the baseline `deliverable_registered` criterion, so a length
      // test would send document/report/ops tasks down the checklist path —
      // where the only criterion is "a reachable file exists" and any non-empty
      // file scores 10/10. That would have replaced content review with an
      // existence check: a one-byte file passing QC. Fixing a
      // self-certification hole by installing a rubber stamp is not a fix.
      //
      // So: image/deck deliverables (which carry real render gates —
      // valid_image / vision_match / language / numeric / spelling / pipeline /
      // coverage) go to the checklist. Everything else keeps the SOP-rubric
      // judgement it always had, with the manifest attached so the judge is
      // looking at the DELIVERABLE (Mode A) and not at the description (Mode B).
      // Evidence is already guaranteed here: the all-invalid instant-fail above
      // returns before this point.
      const hasRenderGates = criteria.some((c) => c.type !== 'deliverable_registered');

      if (hasRenderGates) {
        // Evaluate criteria checklist
        const criteriaResult = await evaluateCriteria(criteria, deliverableManifest);

        // Skipped criteria (vision gates with no key) are neither passes nor
        // counted failures, so they are excluded from the gap list — they must not
        // appear as blocking gaps on an otherwise-passing keyless artifact.
        const failedCriteria = criteriaResult.results.filter((r) => !r.pass && !r.skipped);
        const failReasons = failedCriteria.map((r) => `${r.id}: ${r.reason}`);
        const passReasons = criteriaResult.results.filter((r) => r.pass).map((r) => r.id);

        result = {
          score: criteriaResult.score,
          pass: criteriaResult.pass,
          reason: criteriaResult.pass
            ? `Artifact criteria checklist PASS (${passReasons.join(', ')})${criteriaResult.visionSkipped ? ' [vision-check skipped: no LLM key]' : ''}`
            : `Artifact criteria checklist FAIL: ${failReasons.join('; ')}`,
          gaps: failReasons,
          scoringPath: 'llm',
        };

        console.log(`[QCScorer] Task "${task.title}" (${taskId}): artifact-mode criteria score ${criteriaResult.score.toFixed(1)}/10 (${criteriaResult.pass ? 'PASS' : 'FAIL'})`);
      } else {
        // Non-image/deck artifact (document, report, operations, video, content):
        // score against the SOP rubric with the manifest attached — the Mode A
        // "artifact-fulfillment" prompt, which judges the DELIVERABLE. This is
        // the path that keeps real content review in place for these task types;
        // the baseline evidence criterion has already been satisfied by the
        // manifest reaching here with at least one reachable item.
        const input: QCScorerInput = {
          taskId: task.id,
          taskTitle: task.title,
          taskDescription: task.description,
          sopSuccessCriteria: sopRow?.success_criteria ?? null,
          sopName: sopRow?.name ?? null,
          sopSteps: sopRow?.steps ?? null,
          departmentSlug: task.department ?? task.workspace_id ?? null,
          qcAgentId: qcAgent?.id ?? null,
          qcAgentName: qcAgent?.name ?? null,
          qcAgentModel: qcAgent?.model ?? null,
          writerModel,
          deliverableManifest: deliverableManifest,
          blueprintSections: blueprintSectionsForJudge(task.id),
        };
        result = await scoreTaskForQC(input);
      }
    } else if (useProducerConfirmation && producerScorecard) {
      // ── B-U12 / U26: producer-scorecard confirmation (no evidence tree) ──────
      // A non-artifact / no-manifest task with a producer scorecard already
      // posted: per the ratified contract fix, this does NOT run "a fresh
      // description-based rubric" (Mode-B) — the description-only heuristic adds
      // no signal beyond what the producer's own gate already scored. The
      // producer's posted verdict IS the build-side evidence; it is taken as
      // read (never independently re-derived from the task description here).
      const producerVal = producerScorecard.qcScore;
      const producerPass =
        producerScorecard.qcPassed ?? (producerVal !== null ? producerVal >= QC_PASS_THRESHOLD : null);
      result = {
        score: producerVal ?? (producerPass ? QC_PASS_THRESHOLD : 0),
        pass: producerPass ?? false,
        reason:
          `Producer scorecard read directly (gate=${producerScorecard.qcGate ?? 'unknown'}` +
          `${producerVal !== null ? `, score=${producerVal.toFixed(1)}/10` : ''}) — ` +
          `no independent evidence tree for this task; description-rubric re-score skipped per B-U12.`,
        gaps: producerPass ? [] : [`producer gate "${producerScorecard.qcGate ?? 'unknown'}" reported FAIL`],
        scoringPath: 'llm',
      };
      console.log(
        `[QCScorer] Task "${task.title}" (${taskId}): producer-scorecard confirmation path (gate=` +
        `${producerScorecard.qcGate ?? 'unknown'}) — score ${result.score.toFixed(1)}/10 (${result.pass ? 'PASS' : 'FAIL'})`,
      );
    } else {
      // ── Mode B: NO EVIDENCE — cannot pass, by construction (T0-01) ───────────
      // Mode B used to score the task DESCRIPTION against the SOP rubric with no
      // deliverable attached (buildQCPrompt's "brief-completeness" branch). That
      // is self-certification: the executing agent writes the description, and
      // the judge then grades that prose as though it were the delivered work.
      // A well-written brief scored ≥8.5 and promoted a task whose deliverable
      // did not exist. Nothing in that loop ever touched an artifact.
      //
      // With the baseline criterion in place this branch is now unreachable in
      // normal flow: every task derives at least one criterion, so a task with
      // no reachable deliverable is caught by invariant A above and handed back.
      // The branch is kept as a fail-closed floor rather than deleted, because
      // "unreachable" is a claim about today's call graph, and the whole defect
      // was an unreachable-by-assumption path that turned out to be the default.
      // If control ever arrives here, the honest verdict is that there was
      // nothing to judge — so it returns a NON-PASSING result and the task stays
      // in review for a human, instead of being graded on its own description.
      const input: QCScorerInput = {
        taskId: task.id,
        taskTitle: task.title,
        taskDescription: task.description,
        sopSuccessCriteria: sopRow?.success_criteria ?? null,
        sopName: sopRow?.name ?? null,
        sopSteps: sopRow?.steps ?? null,
        departmentSlug: task.department ?? task.workspace_id ?? null,
        qcAgentId: qcAgent?.id ?? null,
        qcAgentName: qcAgent?.name ?? null,
        qcAgentModel: qcAgent?.model ?? null,
        writerModel,
        deliverableManifest: null,
      };
      result = await scoreTaskForQC(input);

      // ── The clamp: description-only scoring may DIAGNOSE, never APPROVE ─────
      // scoreTaskForQC is still called because its NON-verdict output is load-
      // bearing: scoringPath and heuristicReason drive the no-key park, the
      // provider-down deferral and the bounded escalation hatch, and a task with
      // no deliverable still has to be routed correctly on a keyless or
      // judge-down box. What must not survive is the VERDICT. In this branch
      // the only thing the judge saw was the task description — prose the
      // executing agent wrote — so a PASS here is the agent certifying itself,
      // which is the whole of T0-01. Diagnosis is kept; approval is removed.
      if (result.pass) {
        console.warn(
          `[QCScorer] Task "${task.title}" (${taskId}): description-only score ` +
          `${result.score.toFixed(1)}/10 would have PASSED with no deliverable registered — ` +
          'clamped to FAIL (self-certification guard).',
        );
        result = {
          ...result,
          pass: false,
          reason:
            `${result.reason} — WITHHELD: this score was derived from the task description ` +
            'alone, with no deliverable registered against the task. A task cannot be ' +
            'approved on its own account of itself. Register the output (file/artifact/image), ' +
            'or a url deliverable pointing at where the work landed, then resubmit for QC.',
          gaps: [...result.gaps, 'no deliverable registered — nothing to judge but the description'],
        };
      }
    }

    // ── B-U12 / U26: producer/judge agreement check + both-gates rule ─────────
    // Only meaningful when a producer scorecard was resolved AND the CC side
    // produced a real evidence-grounded score ('llm' — Mode A's evaluateCriteria/
    // scoreTaskForQC-with-manifest, or the producer-confirmation branch just
    // above). Heuristic/no-criteria paths have no independent score to compare.
    if (useProducerConfirmation && producerScorecard && result.scoringPath === 'llm') {
      const producerVal = producerScorecard.qcScore;
      const producerPass = producerScorecard.qcPassed;
      let disagreement = false;
      let diffNote = '';

      if (producerVal !== null) {
        const diff = Math.abs(result.score - producerVal);
        diffNote = ` (producer=${producerVal.toFixed(1)}, judge=${result.score.toFixed(1)}, diff=${diff.toFixed(1)})`;
        if (diff > QC_DISAGREEMENT_THRESHOLD) disagreement = true;
      } else if (producerPass !== null && producerPass !== result.pass) {
        diffNote = ` (producer=${producerPass ? 'PASS' : 'FAIL'}, judge=${result.pass ? 'PASS' : 'FAIL'})`;
        disagreement = true;
      }

      if (disagreement) {
        // HOLD, never a silent kickback: write exactly one qc_disagreement
        // event and return WITHOUT touching task status — the card stays
        // visibly in `review` for a human to resolve.
        const disagreementMsg =
          `[QC-DISAGREEMENT] Producer scorecard (gate=${producerScorecard.qcGate ?? 'unknown'}) and the ` +
          `Command Center judge disagree${diffNote} — HELD in review for human resolution.`;
        run(
          `INSERT INTO events (id, type, task_id, message, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            uuidv4(),
            'qc_disagreement',
            taskId,
            disagreementMsg,
            JSON.stringify({
              qc_gate: producerScorecard.qcGate,
              producer_score: producerVal,
              producer_passed: producerPass,
              judge_score: result.score,
              judge_passed: result.pass,
            }),
            now,
          ],
        );
        console.warn(`[QCScorer] Task "${task.title}" (${taskId}): qc_disagreement — HELD in review${diffNote}`);
        return {
          ...result,
          pass: false,
          reason: disagreementMsg,
          gaps: [...result.gaps, `qc_disagreement: producer/judge verdict mismatch${diffNote}`],
        };
      }

      // Agreement (or nothing to disagree on) — tag the confirmation path so
      // the downstream [QC-AUTO] event carries proof this was NOT a fresh
      // description-rubric re-score.
      result = {
        ...result,
        reason: `[producer-confirmed gate=${producerScorecard.qcGate ?? 'unknown'}${diffNote}] ${result.reason}`,
      };

      // Comms both-gates rule: for a funnel/web-development source card, a
      // Page-QC FAIL (once B-U11 ships and posts page_qc_passed) blocks
      // promotion even when the producer's own gate (FAB-QC) PASSED. Inert
      // today — no producer posts page_qc_passed yet — additive + ready.
      const deptSlug = task.department ? (canonicalDeptSlug(task.department) || task.department) : null;
      if (
        result.pass &&
        deptSlug &&
        QC_BOTH_GATES_DEPARTMENTS.has(deptSlug) &&
        producerScorecard.pageQcPassed === false
      ) {
        result = {
          ...result,
          pass: false,
          reason:
            `${result.reason} — both-gates rule: Page-QC FAILED ` +
            `(page_qc_score=${producerScorecard.pageQcScore ?? 'n/a'}); FAB-QC PASS alone is insufficient ` +
            `for a ${deptSlug} card.`,
          gaps: [...result.gaps, 'page_qc_failed'],
        };
      }

      // ── U117 (E6-3/G9): comms-artifact QC + per-part-governance / audience- ──
      // prompt conformance gate. Sibling of the page_qc both-gates rule above,
      // independently flag-gated ($COMMS_QC_CONFORMANCE — this unit's OWN
      // revert switch, never requires the page_qc-specific department set):
      // when a producer has posted a comms-conformance verdict
      // (`comms_qc_passed`, the ONB `grade_comms_conformance()` result folded
      // additively onto this SAME row), review→done additionally requires it
      // to PASS. Can only turn an existing PASS into a FAIL (mirrors the
      // `result.pass &&` guard above) — never rescues an already-failing
      // card, never runs a fresh re-score. `commsQcPassed === null` (no
      // producer ever ran the check, OR the ONB SKIP shape) never blocks —
      // SKIP-never-blocks, same doctrine `grade_comms_conformance()` itself
      // uses. Inert today: no ONB producer call site posts `comms_qc_passed`
      // yet (the same "consumer wired ahead of the producer" posture as the
      // page_qc_passed both-gates rule immediately above — see this unit's
      // PR description for the open producer-wiring gap).
      if (
        isCommsQcConformanceEnabled() &&
        result.pass &&
        producerScorecard.commsQcPassed === false
      ) {
        const misses = producerScorecard.commsHardMisses ?? [];
        const missNote = misses.length > 0 ? ` (${misses.join(', ')})` : '';
        result = {
          ...result,
          pass: false,
          reason:
            `${result.reason} — comms conformance FAILED${missNote}: per-part governance / ` +
            `topic-considered / audience-confirmed / blend-actually-used did not all pass (U117).`,
          gaps: [...result.gaps, 'comms_qc_conformance_failed', ...misses],
        };
        console.warn(
          `[QCScorer] Task "${task.title}" (${taskId}): U117 comms-conformance gate FAILED${missNote} — blocked review→done.`,
        );
      }
      // ── End U117 comms-artifact QC conformance gate ──────────────────────────
    }
    // ── End producer/judge agreement check + both-gates rule ──────────────────

    // ── PRD 2.10: Persist QC result to task_qc_results for grading module ─────
    throwIfJobLeaseLost();
    const personaConformance=requirePersonaConformanceForCompletion(taskId);
    if(result.pass && !personaConformance.pass) result={...result,pass:false,
      reason:`${result.reason} — ${personaConformance.reason}`,gaps:[...result.gaps,personaConformance.reason]};
    // A40: the judge's OWN adherence verdict (same reply as the score) is
    // authoritative when it is false. A well-formed artifact that does not
    // follow the brief must not pass on file-existence alone — this is the
    // in-scorer half of the door clause in task-lifecycle; null never blocks.
    if(result.pass && result.contentAdherence === false) result={...result,pass:false,
      reason:`${result.reason} — content_adherence:false (the artifact does not follow the task brief/persona; identity alone is not adherence)`,
      gaps:[...result.gaps,'content_adherence_failed']};

    // CC-FIXTURE-003: the personable/QC fixture write guard — refuse a durable
    // task_qc_results row when the verdict came from a fixture (merged from
    // agent/cc-fixture-003-persona-qc-residuals).
    assertNoFixtureDerivedServerWrite('a task_qc_results row and its QC events');
    // Fire-and-forget: wrap in try/catch so any DB error never breaks the scorer.
    // All paths (llm, heuristic, no-criteria) write a row so the grading module
    // can surface the "awaiting LLM key" insufficient-data state.
    // The grading module itself filters to scoring_path='llm' for qcPassRate.
    try {
      // Resolve workspace_id and department_slug from the task + workspaces table.
      const wsId: string | null = task.workspace_id ?? null;
      let deptSlug: string | null = task.department ?? null;
      if (!deptSlug && wsId) {
        try {
          const ws = queryOne<{ slug: string }>('SELECT slug FROM workspaces WHERE id = ?', [wsId]);
          deptSlug = ws?.slug ?? wsId;
        } catch { /* no workspace row — use workspace_id as fallback */ }
      }
      if (deptSlug) {
        deptSlug = canonicalDeptSlug(deptSlug) || deptSlug;
      }
      const attemptNum = (task.qc_reroute_attempts ?? 0) + 1;
      // ONE verdict, not two — see the FIX 7 lane above. Re-deriving from the
      // score alone is what wrote passed=1 next to a FAIL verdict on a live box
      // (2026-09-21): the score was 10.0, a fail-soft persona gap had flipped
      // result.pass to false, and the two records disagreed.
      const passed = result.scoringPath === 'llm' && result.pass ? 1 : 0;

      // QC-VERDICT-RECORD-20260922: the WHY rides with the score (migration 160).
      run(
        `INSERT INTO task_qc_results
           (id, task_id, workspace_id, department_slug, score, passed, scoring_path, qc_agent_id, attempt, scored_at, reason, gaps, content_adherence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          taskId,
          wsId,
          deptSlug,
          result.score,
          passed,
          result.scoringPath,
          qcAgent?.id ?? null,
          attemptNum,
          now,
          result.reason ?? null,
          JSON.stringify(result.gaps ?? []),
          // A40 (migration 164): the judge's adherence verdict, from the SAME
          // reply as the score. NULL = not judged (never blocks the door).
          result.contentAdherence === true ? 1 : result.contentAdherence === false ? 0 : null,
        ],
      );
    } catch (qcPersistErr) {
      console.warn('[QCScorer] task_qc_results INSERT failed (non-fatal):', (qcPersistErr as Error).message);
    }
    // ── End of PRD 2.10 QC persistence ───────────────────────────────────────

    // ── PRD 2.4: heuristic mode guard ─────────────────────────────────────────
    // When the scorer runs in heuristic mode (no LLM key / LLM error), the task
    // STAYS in `review`. We write an explanatory event and return WITHOUT
    // triggering the auto-reroute loop. Reroutes must only fire on a real LLM
    // score below the 8.5 gate. This prevents keyless installs from churning
    // every task through QC_MAX_REROUTES and landing in `blocked`.
    if (result.scoringPath === 'heuristic') {
      const scoredBy = qcAgent ? ` [scorer:${qcAgent.name}]` : ' [scorer:global-heuristic]';
      const gapNote = result.gaps.length > 0 ? ` Gaps: ${result.gaps.join('; ')}` : '';

      // ── Judge-failure deferral (Point 6 fix 1) ────────────────────────────
      // A scoring key IS configured but the judge produced no verdict → hold in
      // `review` with a DISTINCT [QC-DEFERRED-PROVIDER-DOWN] marker (never
      // [QC-HEURISTIC]) so the task is NOT presented as human-required. The
      // qc-review-sweep retries deferred tasks on a short cadence and auto-
      // rescores them the moment the judge works again (an `llm` score then
      // drives the normal pass / fail / reroute path). This is what prevents a
      // human-escalation storm on a genuine blip.
      //
      // NOTE the marker token is a LEGACY LANE KEY, not a diagnosis. It is kept
      // verbatim because live boards already carry these rows and the sweep /
      // stale-sweep / promote read-paths all key off it. The DIAGNOSIS lives in
      // the message text and comes from result.heuristicReason, which now tells
      // the truth (unreachable vs empty vs malformed).
      if (isJudgeFailureReason(result.heuristicReason)) {
        // ── BOUNDED RETRY + ESCALATION HATCH ──────────────────────────────
        // The deferral above is correct for a BLIP. It was catastrophic for a
        // PERMANENT fault: "the provider will come back" is an assumption, and
        // when it is wrong it is wrong FOREVER. On the real incident the judge
        // was a REASONING model starved by a 300-token completion budget: it
        // answered, its content came back empty, and the code called that
        // "provider-down" and re-deferred every 5 minutes for SIX DAYS (~1,700
        // silent retries) while exempting itself from every escalation path.
        // A permanent failure wore the costume of a transient one.
        //
        // The no-key branch below already solved this exact shape (QC-02):
        // bounded passes → ONE terminal marker → permanently excluded from the
        // sweep → visible to a human. This is the SAME hatch, deliberately
        // mirroring it (marker naming, LIKE-counting, idempotent re-entry,
        // console.warn, terminal-then-stop) rather than inventing a new one.
        //
        // Bound arithmetic: qc-review-sweep retries deferred tasks every
        // QC_DEFERRED_RETRY_MINUTES (default 5), so the default 12 passes ≈ 1
        // hour of UNBROKEN failure before we stop calling it transient. A real
        // blip recovers long before that and never sees this code; an hour of
        // continuous failure is not a blip, it is a fault a human must see.
        const judgeFailureMaxPasses = Math.max(
          1,
          parseInt(process.env.QC_JUDGE_FAILURE_MAX_PASSES || '12', 10) || 12,
        );

        // Already escalated? Idempotent no-op — mirrors the no-key `alreadyFinal`
        // guard. The sweep should already exclude this task permanently; this is
        // the defensive second line so we never write a second alarm or re-enter
        // the retry loop through another caller (webhook, watcher).
        const alreadyJudgeFinal = queryOne<{ one: number }>(
          `SELECT 1 AS one FROM events
           WHERE task_id = ? AND type = 'qc_review'
             AND message LIKE '%[QC-JUDGE-FAILED-FINAL]%'
           LIMIT 1`,
          [taskId],
        );
        if (alreadyJudgeFinal) {
          console.log(
            `[QCScorer] Task "${task.title}" (${taskId}): already [QC-JUDGE-FAILED-FINAL] (judge needs a human) — no re-score, stays in review`,
          );
          return result;
        }

        // Count prior deferrals. SQLite LIKE treats '[' / ']' literally, so
        // '%[QC-DEFERRED-PROVIDER-DOWN]%' matches ONLY the per-pass marker and
        // NOT the terminal '[QC-JUDGE-FAILED-FINAL]' (a different token
        // entirely) — the same bracket discipline the no-key counter relies on.
        const priorDeferralsRow = queryOne<{ c: number }>(
          `SELECT COUNT(*) AS c FROM events
           WHERE task_id = ? AND type = 'qc_review'
             AND message LIKE '%[QC-DEFERRED-PROVIDER-DOWN]%'`,
          [taskId],
        );
        const thisDeferral = (priorDeferralsRow?.c ?? 0) + 1;

        // WHAT failed and WHERE — the six-day questions. Every field below is
        // OBSERVED, never inferred: the kind comes from the call site that saw
        // the failure, the endpoint from the same resolver the judge call used.
        const judgeEndpoint = result.judgeEndpoint ?? getOllamaCloudChatEndpoint();
        const judgeModelName = result.judgeModel ?? '(unresolved judge model)';
        const failureLabel = judgeFailureLabel(result.heuristicReason);
        const failureDetail = result.judgeFailureDetail ?? '(no detail captured)';
        const providerIsUp = result.heuristicReason !== 'provider-down';

        if (thisDeferral >= judgeFailureMaxPasses) {
          // Terminal escalation — written ONCE. Two rules this message obeys, both
          // paid for in days:
          //   1. It does NOT reuse the deferral's "NOT human-required" language.
          //      This IS human-required.
          //   2. It reports the OBSERVED failure and prescribes a fix that matches
          //      it. The previous draft of this alarm told every reader to "CHECK
          //      THE ADDRESS FIRST" — which, for the failure that actually
          //      happened (a starved reasoning-model budget), would have been the
          //      same wrong lead that burned three analyses. An escalation that
          //      guesses a category rebuilds the exact defect one layer up.
          // DETAIL above already states the observed facts and that the provider
          // is UP; this is the ACTION only. Keep them non-overlapping — an alarm
          // nobody finishes reading is another way of saying nothing.
          const nextStep = providerIsUp
            ? result.heuristicReason === 'judge-empty-response'
              ? `FIX: raise QC_JUDGE_MAX_TOKENS (default ${QC_JUDGE_MAX_TOKENS_DEFAULT}), or configure a ` +
                `non-reasoning judge model.`
              : `FIX: if finish_reason=length the reply was truncated — raise QC_JUDGE_MAX_TOKENS (default ` +
                `${QC_JUDGE_MAX_TOKENS_DEFAULT}). If the reply is complete but simply not JSON, the judge ` +
                `model is not honouring the JSON contract — change the judge model.`
            : `FIX: check that ${judgeEndpoint} is reachable from this box, that OLLAMA_CLOUD_BASE_URL has ` +
              `no typo, and that OLLAMA_CLOUD_API_KEY is valid for that address.`;

          const finalMsg =
            `[QC-JUDGE-FAILED-FINAL]${result.judgeModelGone ? ' [JUDGE-MODEL-GONE]' : ''} Score: ${result.score.toFixed(1)}/10 | QC judge FAILED ${thisDeferral} ` +
            `consecutive times — this is NOT a transient blip. OBSERVED FAILURE: ${failureLabel}. ` +
            `Judge model "${judgeModelName}" called at ${judgeEndpoint}. DETAIL: ${failureDetail} ${nextStep} ` +
            `MANUAL REVIEW REQUIRED: this task can no longer auto-advance review→done — promote it manually, or ` +
            `fix the judge and clear this marker to re-enable scoring. It is now excluded from the QC review ` +
            `sweep permanently. ${result.reason}${gapNote} [path:heuristic]${scoredBy}`;

          run(
            `INSERT INTO events (id, type, task_id, message, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [uuidv4(), 'qc_review', taskId, finalMsg, now],
          );

          console.warn(
            `[QCScorer] Task "${task.title}" (${taskId}): QC judge failed ${thisDeferral}/${judgeFailureMaxPasses} consecutive times — ` +
              `${failureLabel} (model="${judgeModelName}" endpoint=${judgeEndpoint}) — escalated ONCE to ` +
              `[QC-JUDGE-FAILED-FINAL]; permanently excluded from qc-review-sweep. ${failureDetail}`,
          );

          return result;
        }

        // Per-pass deferral. The marker token stays [QC-DEFERRED-PROVIDER-DOWN]
        // (legacy lane key — live rows and every read-path depend on it), but the
        // TEXT no longer claims the provider is down unless it actually is.
        const deferredMsg =
          `[QC-DEFERRED-PROVIDER-DOWN] Score: ${result.score.toFixed(1)}/10 | QC judge produced no verdict — ` +
          `${failureLabel}; holding in review and auto-rescoring (NOT human-required; attempt ` +
          `${thisDeferral}/${judgeFailureMaxPasses}, judge "${judgeModelName}" at ${judgeEndpoint}). ` +
          `${failureDetail} ${result.reason}${gapNote} [path:heuristic]${scoredBy}`;

        run(
          `INSERT INTO events (id, type, task_id, message, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          [uuidv4(), 'qc_review', taskId, deferredMsg, now],
        );

        console.log(
          `[QCScorer] Task "${task.title}" (${taskId}): judge failure — ${failureLabel} — DEFERRED in review (attempt ${thisDeferral}/${judgeFailureMaxPasses}), will auto-rescore (qc_reroute_attempts unchanged at ${task.qc_reroute_attempts ?? 0})`,
        );

        return result;
      }
      // ── End judge-failure deferral + escalation hatch ─────────────────────

      // ── No-key heuristic (keyless install by design) ─────────────────────
      // QC-02: a keyless box can NEVER auto-advance review→done, so without an
      // escape hatch the qc-review-sweep re-scores this task every ~10 min
      // FOREVER — each pass writing a fresh [QC-HEURISTIC] event while the card
      // rots in Review with no terminal signal (the second "nothing moves" trap).
      // Fix: after N passes, escalate ONCE to a TERMINAL [QC-HEURISTIC-FINAL]
      // "needs-key / manually promote" state that the sweep excludes PERMANENTLY.
      // This is kept strictly DISTINCT from the provider-down deferral above,
      // which KEEPS retrying on the short cadence (a key exists; the provider is
      // expected to return). The card stays in `review` — the board's
      // manual-review lane — now flagged terminally instead of silently churning.
      const noKeyMaxPasses = Math.max(
        1,
        parseInt(process.env.QC_HEURISTIC_NO_KEY_MAX_PASSES || '3', 10) || 3,
      );

      // Already escalated? Idempotent no-op (defensive — the sweep should already
      // be permanently excluding this task once the -FINAL marker exists).
      const alreadyFinal = queryOne<{ one: number }>(
        `SELECT 1 AS one FROM events
         WHERE task_id = ? AND type = 'qc_review' AND message LIKE '%[QC-HEURISTIC-FINAL]%'
         LIMIT 1`,
        [taskId],
      );
      if (alreadyFinal) {
        console.log(
          `[QCScorer] Task "${task.title}" (${taskId}): already [QC-HEURISTIC-FINAL] (needs-key / manual-promote) — no re-score, stays in review`,
        );
        return result;
      }

      // Count prior no-key heuristic passes. NOTE: SQLite LIKE treats '[' / ']'
      // literally (no bracket classes), so '%[QC-HEURISTIC]%' matches ONLY the
      // per-pass marker and NOT '[QC-HEURISTIC-FINAL]' or '[QC-DEFERRED-PROVIDER-DOWN]'.
      const priorPassesRow = queryOne<{ c: number }>(
        `SELECT COUNT(*) AS c FROM events
         WHERE task_id = ? AND type = 'qc_review' AND message LIKE '%[QC-HEURISTIC]%'`,
        [taskId],
      );
      const thisPass = (priorPassesRow?.c ?? 0) + 1;

      if (thisPass >= noKeyMaxPasses) {
        // Terminal escalation — write the [QC-HEURISTIC-FINAL] marker ONCE. The
        // qc-review-sweep excludes tasks carrying it permanently, so no more
        // re-scores. Task remains board-visible in the Review / QC (manual-review)
        // column awaiting a manual promotion or an LLM key.
        const finalMsg =
          `[QC-HEURISTIC-FINAL] Score: ${result.score.toFixed(1)}/10 | QC ran in heuristic mode ${thisPass} time(s) ` +
          `with NO client Ollama Cloud judge configured — this box cannot auto-advance review→done. MANUAL REVIEW ` +
          `REQUIRED: promote this task to done manually, or configure a client Ollama Cloud judge model (set the ` +
          `department QC agent's model, or QC_JUDGE_MODEL, to an ollama-cloud / :cloud model ≠ the writer, called via ` +
          `OLLAMA_CLOUD_API_KEY) and it will be re-scored. It is now excluded from the QC review sweep permanently. ` +
          `${result.reason}${gapNote} [path:heuristic]${scoredBy}`;

        run(
          `INSERT INTO events (id, type, task_id, message, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          [uuidv4(), 'qc_review', taskId, finalMsg, now],
        );

        console.warn(
          `[QCScorer] Task "${task.title}" (${taskId}): no-key heuristic reached pass ${thisPass}/${noKeyMaxPasses} — ` +
            `escalated ONCE to [QC-HEURISTIC-FINAL] (manual-promote); permanently excluded from qc-review-sweep`,
        );

        // MR-25: the terminal [QC-HEURISTIC-FINAL] park writes an event but never
        // called notifySystem(), so the operator got no alert when cards accumulated
        // in Review/QC with no LLM judge key. Now fires once per escalation, same
        // pattern as intake-advance-sweep's QC-cap notification.
        notifySystem(
          `[qc-heuristic-park] Task "${task.title}" (${taskId}) reached the no-key ` +
          `heuristic cap (${thisPass}/${noKeyMaxPasses} passes) and is now ` +
          `PERMANENTLY excluded from the QC review sweep. This box has NO client ` +
          `Ollama Cloud judge configured — tasks cannot auto-advance review→done. ` +
          `MANUAL REVIEW REQUIRED: promote the task to done manually, or configure ` +
          `a judge model and clear the marker to re-enable scoring.`,
          { agent: 'qc-scorer', action: 'escalate' },
        );

        return result;
      }

      const heuristicEventMsg =
        `[QC-HEURISTIC] Score: ${result.score.toFixed(1)}/10 | QC ran in heuristic mode (no LLM key); human review required (pass ${thisPass}/${noKeyMaxPasses}). ${result.reason}${gapNote} [path:heuristic]${scoredBy}`;

      run(
        `INSERT INTO events (id, type, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [uuidv4(), 'qc_review', taskId, heuristicEventMsg, now],
      );

      console.log(
        `[QCScorer] Task "${task.title}" (${taskId}): heuristic mode — task stays in review, human review required (score ${result.score.toFixed(1)}/10, pass ${thisPass}/${noKeyMaxPasses}, qc_reroute_attempts unchanged at ${task.qc_reroute_attempts ?? 0})`,
      );

      return result;
    }
    // ── End of heuristic guard ────────────────────────────────────────────────

    // Write QC event — include QC agent identity so audit trail shows who scored
    const scoredBy = qcAgent ? ` [scorer:${qcAgent.name}]` : ' [scorer:global-heuristic]';
    const gapNote = result.gaps.length > 0 ? ` Gaps: ${result.gaps.join('; ')}` : '';
    const eventMessage =
      `[QC-AUTO] Score: ${result.score.toFixed(1)}/10 | ${result.pass ? 'PASS → moved to Done' : 'FAIL → returned to Backlog for re-route'} | ${result.reason}${gapNote} [path:${result.scoringPath}]${scoredBy}`;

    run(
      `INSERT INTO events (id, type, task_id, message, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [uuidv4(), 'qc_review', taskId, eventMessage, now],
    );

    if (result.pass) {
      // §4 Owner-approval lane: source=owner creative tasks that pass criteria
      // go to "deliver to owner for approval" instead of autonomous done-gating.
      const ownerTask = isOwnerTask(task.description);
      const hasArtifacts = deliverableManifest && deliverableManifest.length > 0;

      if (ownerTask && hasArtifacts) {
        // Emit owner-approval event (Telegram + approve/redo buttons via OpenClaw)
        const firstArtifactPath = deliverableManifest!.find((m) => m.valid)?.path ?? null;
        const mcu = getMissionControlUrl();
        emitOwnerApprovalPending(taskId, task.title, firstArtifactPath, mcu);
        // Task STAYS in `review` — owner decides; do not autonomously mark done.
        console.log(`[QCScorer] Task "${task.title}" (${taskId}): PASS ${result.score.toFixed(1)}/10 → owner-approval pending (source=owner + artifact)`);
        return result;
      }

      // Auto-approve: move review → done through the ONE authoritative lifecycle
      // path (DISP-10). transition() performs the review→done compare-and-swap,
      // writes the structured `task_events` audit row AND the legacy
      // `task_completed` event atomically, broadcasts `task_updated`, and fires
      // the 5-field DONE owner report (notifyOwnerDone) — replacing the raw
      // UPDATE + hand-rolled event + separate notify that bypassed the audit sink.
      //
      // F14 (presentations no-skip proof): transition()'s registration gate would
      // throw PRECONDITION_PROCESS_CERTIFICATE for a presentations task with no
      // registered process_certificate_sha — and this scorer only caught
      // CAS_CONFLICT, so every passing presentations deck stalled in review
      // forever with an unhandled throw. Pre-check the SAME pure gate here: when
      // the cert is missing, hold the card in review with an explicit event
      // naming exactly what is missing instead of throwing. Registration itself
      // happens at the PATCH route (the only presented-cert match point).
      //
      // QC-SONNET-R1 (PRES-022 repair — bootstrap, generic lane): same story as
      // the FIX 7 lane above — on a presentations PASS with NO active receipt,
      // record this verdict event first, then register the recomputed proof, so
      // the proof check below (and transition()'s) can pass. Non-presentations
      // tasks skip this (their gate needs no receipt). FAILs never reach here.
      {
        const deptCanonGeneric = canonicalDeptSlug(task.department || '') || (task.department ?? '');
        if (deptCanonGeneric === 'presentations') {
          const verdictAt = new Date().toISOString();
          run(
            `INSERT INTO events (id, type, task_id, message, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [uuidv4(), 'qc_review', taskId,
              `[QC-AUTO] Score: ${result.score.toFixed(1)}/10 | PASS → moved to Done (generic lane) | ${result.reason} [path:${result.scoringPath}]`,
              verdictAt],
          );
          const boot = bootstrapProofForPass(taskId);
          if (!boot.ok) {
            console.warn(
              `[QCScorer] Task "${task.title}" (${taskId}): generic-lane PASS but proof registration refused (${boot.code}: ${boot.error}) — held in review`,
            );
          }
        }
        const certReg = requiresRegisteredProof({
          taskId,
          department: task.department,
          source: task.source,
          currentStatus: task.status,
          targetStatus: 'done',
          storedCert:
            queryOne<{ process_certificate_sha: string | null }>(
              'SELECT process_certificate_sha FROM tasks WHERE id = ?',
              [taskId],
            )?.process_certificate_sha ?? null,
          sopAuthoringForTaskId: null,
        });
        if (certReg.applies && !certReg.ok) {
          const holdMsg =
            `[QC-AUTO] Score ${result.score.toFixed(1)}/10 PASS but held in review: ` +
            `${certReg.error} ${certReg.remediation ?? ''}`.trim();
          run(
            `INSERT INTO events (id, type, task_id, message, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            [uuidv4(), 'qc_review', taskId, holdMsg, now],
          );
          console.warn(`[QCScorer] Task "${task.title}" (${taskId}): PASS but held in review — process certificate not registered`);
          return result;
        }
      }
      try {
        await transition(taskId, 'done', {
          actor: 'qc-auto-scorer',
          reason: `QC auto-approved (score ${result.score.toFixed(1)}/10 ≥ ${QC_PASS_THRESHOLD})`,
          expectedFrom: 'review',
        });
      } catch (txErr) {
        if (txErr instanceof TransitionError && txErr.code === 'CAS_CONFLICT') {
          // Another writer already advanced the task out of `review` in the
          // score→write window — do not double-complete or double-report.
          console.warn(
            `[QCScorer] Task ${taskId}: review→done CAS conflict (already advanced) — skipping done write`,
          );
          return result;
        }
        throw txErr;
      }
      console.log(`[QCScorer] Task "${task.title}" (${taskId}): PASS ${result.score.toFixed(1)}/10 → done`);

      // ── Persona completion feedback loop (PRD 1.4) ─────────────────────
      // Spawn record-completion async so persona_performance accumulates.
      // Skip when persona_id is null (task never had a persona assigned).
      if (task.persona_id) {
        // PRD 2.9(f): when task.department is null, resolve the workspace slug
        // from the DB rather than passing workspace_id raw (which may be a UUID
        // for UI-created workspaces). department_id in persona_selection_log must
        // always be a canonical slug, never a UUID.
        let deptSlug: string | null = task.department ?? null;
        if (!deptSlug && task.workspace_id) {
          try {
            const ws = queryOne<{ slug: string }>(
              'SELECT slug FROM workspaces WHERE id = ?',
              [task.workspace_id],
            );
            deptSlug = ws?.slug ?? task.workspace_id;
          } catch {
            deptSlug = task.workspace_id;
          }
        }
        // Apply canonical normalization so the slug is always in the ZHC set.
        if (deptSlug) deptSlug = canonicalDeptSlug(deptSlug) || deptSlug;
        // Pass task title + description as --task-output so the Python
        // record_completion() function can write the persona_performance row.
        // D7: credit EVERY blended persona (voice + topic + any subtask-decomposition
        // personas), not just the primary voice mirror — see recordPersonaCompletions.
        // Dynamic import: qc-scorer.ts is statically imported by task-dispatcher.ts,
        // which is statically imported by tasks.ts — a static import here would close
        // a tasks.ts <-> qc-scorer.ts cycle (same reasoning as the dynamic imports
        // already used elsewhere in tasks.ts/task-dispatcher.ts for this same pair).
        const taskOutput = [task.title, task.description].filter(Boolean).join(' — ');
        try {
          const { recordPersonaCompletions } = await import('@/lib/tasks');
          recordPersonaCompletions(taskId, task.persona_id, deptSlug, taskOutput);
        } catch (creditErr) {
          console.warn(
            `[QCScorer] recordPersonaCompletions failed for task ${taskId} (non-fatal):`,
            (creditErr as Error).message,
          );
        }
      }
    } else {
      // FAIL path

      // ── Infinite-loop guard: increment the per-task attempt counter FIRST,
      // for EVERY completed FAIL evaluation (un-reroutable or not). LOOP-FIX-
      // 20260827: this used to be computed only inside the reroute/cap branch
      // below, so the un-reroutable branch (next) returned BEFORE ever reaching
      // it — qc_reroute_attempts stayed 0 forever on an un-reroutable verdict,
      // which is exactly how task 9102529d rescored identically for 8h44m
      // while its own attempt counter never moved off 1. Every FAIL now
      // increments once, regardless of which branch handles it next.
      const prevAttempts = task.qc_reroute_attempts ?? 0;
      const newAttempts = prevAttempts + 1;

      // §4 Un-reroutable kill: if the failure is caused by brief wording,
      // missing metadata, or no SOP — the executor cannot fix it by re-running.
      // LOOP-FIX-20260827: this verdict LITERALLY says "Human review required"
      // — the executor cannot influence it, so re-scoring it again can NEVER
      // produce a different outcome. The old code left the task in `review` and
      // relied on nothing to ever act on that, which is the un-reroutable half
      // of the 8h44m zombie loop. It now blocks IMMEDIATELY (does not wait for
      // QC_MAX_REROUTES) through the same blockTaskForQC() the cap path below
      // uses, so a human/orchestrator is notified once instead of never.
      const failClass = classifyFailure(result);
      if (failClass.unrouteable) {
        const gapsAndReason = [...result.gaps, result.reason, failClass.reason ?? ''];
        const isSystemBlock = result.scoringPath === 'no-criteria'
          || classifyQCBlockAudience(gapsAndReason) === 'SYSTEM';
        const blockAudience: 'OWNER' | 'SYSTEM' = isSystemBlock ? 'SYSTEM' : 'OWNER';
        const blockNeeds = isSystemBlock
          ? `System fix required: ${failClass.reason ?? result.reason}. Route diagnosis to master orchestrator.`
          : `Owner action required: ${failClass.reason ?? result.reason}. Reply here to unblock or reassign.`;
        const blockedNote = `[QC-UNROUTEABLE-BLOCKED] Score: ${result.score.toFixed(1)}/10 | ${failClass.reason} Human review required (executor cannot influence). Audience: ${blockAudience}.`;

        // Preserve the pre-existing [QC-UNROUTEABLE] audit event (tests +
        // Live Feed key off this exact marker) BEFORE attempting the block —
        // it documents the verdict even if the block transition loses a race.
        run(
          `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
          [uuidv4(), 'qc_review', taskId,
            `[QC-UNROUTEABLE] Score: ${result.score.toFixed(1)}/10 | ${failClass.reason} Human review required.`,
            now],
        );

        const landed = await blockTaskForQC({
          taskId,
          taskTitle: task.title,
          taskDescription: task.description,
          fromStatus: 'review',
          actor: 'qc-scorer',
          attempts: newAttempts,
          gaps: result.gaps,
          needs: blockNeeds,
          audience: blockAudience,
          blockReason: `QC-UNROUTEABLE: ${failClass.reason ?? result.reason}`,
          timelineEventMessage: blockedNote,
          escalationMessage: `[QC-SYSTEM-BLOCK] "${task.title}" QC verdict is un-reroutable due to a SYSTEM issue the executor cannot fix. Score: ${result.score.toFixed(1)}/10. Reason: ${failClass.reason}. Action needed: ${blockNeeds}`,
          ownerNotifyMessage: `⚠️ A task needs your attention and re-running it will NOT help: "${task.title}".\nReason: ${failClass.reason}\n\nQC says human review is required (score ${result.score.toFixed(1)}/10). Reply here to unblock or reassign.`,
        });

        if (landed) {
          console.warn(`[QCScorer] Task "${task.title}" (${taskId}): un-reroutable QC verdict — BLOCKED immediately (audience: ${blockAudience}). Reason: ${failClass.reason}`);
        } else {
          console.warn(`[QCScorer] Task "${task.title}" (${taskId}): un-reroutable QC verdict but block-transition lost a race (task already left review) — no further action`);
        }
        return result;
      }

      // FAIL: return to backlog with gap notes, then re-dispatch — unless the
      // infinite-loop cap has been reached.
      //
      // FIX 42: `>=` not `>`. The cap names the MAXIMUM number of reroutes —
      // at QC_MAX_REROUTES attempts the loop must STOP, so the Nth failure
      // (attempt === cap) blocks rather than reroutes a 4th time (attempt
      // cap+1) with "3/3" in its own log line. Third failure blocks.

      if (newAttempts >= QC_MAX_REROUTES) {
        // Cap reached → classify the block and set task to `blocked`.
        //
        // BLOCK-TRANSPARENCY-001 (v4.44.0):
        // Classify whether the root cause is something the OWNER must act on
        // (needs approval, needs owner data) vs something the SYSTEM must fix
        // (wrong SOP matched, missing builder, model misbind, mismatched rubric).
        //
        // SYSTEM signals:
        //   - no-criteria path: SOP missing or rubric missing — operator must fix
        //   - gap text mentions infra-level signals: "wrong sop", "no sop assigned",
        //     "missing builder", "model", "rubric", "routing", "wrong department",
        //     "no criteria", "schema", "config"
        // All other blocks default to OWNER (needs human approval / data).
        const gapsAndReason = [...result.gaps, result.reason];
        const isSystemBlock = result.scoringPath === 'no-criteria'
          || classifyQCBlockAudience(gapsAndReason) === 'SYSTEM';
        const blockAudience: 'OWNER' | 'SYSTEM' = isSystemBlock ? 'SYSTEM' : 'OWNER';

        const blockNeeds: string = isSystemBlock
          ? `System fix required: ${result.gaps.slice(0, 2).join('; ') || result.reason}. Route diagnosis to master orchestrator.`
          : `Owner action required: ${result.gaps.slice(0, 2).join('; ') || result.reason}. Reply here to unblock or reassign.`;

        const blockedNote = `[QC-BLOCKED] Task failed QC ${newAttempts} time(s) (cap: ${QC_MAX_REROUTES}). Last score: ${result.score.toFixed(1)}/10. Audience: ${blockAudience}. ${result.reason}`;

        // fix2(MR-04) / LOOP-FIX-20260827: route through the shared
        // blockTaskForQC() helper (transition() + extraColumns + recordBlockEvent
        // + notice), the same one the un-reroutable branch above and the QC
        // identical-result loop detector use — one implementation of "block and
        // notify", not three.
        const landed = await blockTaskForQC({
          taskId,
          taskTitle: task.title,
          taskDescription: task.description,
          fromStatus: 'review',
          actor: 'qc-scorer',
          attempts: newAttempts,
          gaps: result.gaps,
          needs: blockNeeds,
          audience: blockAudience,
          blockReason: qcCapBlockReason({ attempts: newAttempts, score: result.score, gaps: result.gaps, reason: result.reason }),
          // Keep main's complete cap/audience/reason audit text in both the
          // description and transition history; blockReason remains concise
          // machine-readable metadata.
          auditNote: blockedNote,
          capAlert: {
            attempts: newAttempts,
            cap: QC_MAX_REROUTES,
            score: result.score,
            gaps: result.gaps,
            reason: result.reason,
          },
          timelineEventMessage: `[QC-BLOCKED] Task "${task.title}" blocked after ${newAttempts} QC-fail re-routes (cap: ${QC_MAX_REROUTES}). Audience: ${blockAudience}. ${isSystemBlock ? 'SYSTEM fix needed — escalating to master orchestrator.' : 'Human review required.'}`,
          escalationMessage: `[QC-SYSTEM-BLOCK] "${task.title}" failed QC ${newAttempts} time(s) due to a SYSTEM issue the executor cannot fix. Score: ${result.score.toFixed(1)}/10. Root cause gaps: ${result.gaps.join('; ')}. Action needed: ${blockNeeds}`,
          ownerNotifyMessage: `⚠️ A task is BLOCKED and needs your attention: "${task.title}".\nReason: ${result.gaps.length > 0 ? result.gaps.join('; ') : result.reason}\n\nThis task failed QC ${newAttempts} time(s) (score ${result.score.toFixed(1)}/10). Reply here to unblock or reassign.`,
          // This event existed on main and is an OWNER-audience audit signal,
          // separate from the owner notification the shared helper also sends.
          ownerReviewEventMessage: `[QC-BLOCKED] "${task.title}" failed QC ${newAttempts} time(s) and has been blocked. Score: ${result.score.toFixed(1)}/10. Owner attention needed.`,
        });

        if (landed) {
          console.warn(`[QCScorer] Task "${task.title}" (${taskId}): BLOCKED after ${newAttempts} QC-fail re-routes — audience: ${blockAudience}`);
          // FIX 21 (branch, preserved): SYSTEM block also notifies the OPERATOR
          // via notifySystem() — rate-limited. The qc_escalation Live-Feed row
          // above (blockTaskForQC) stays for the orchestrator's re-route loop.
          if (isSystemBlock) {
            const sysNotify = admitSystemBlockNotify(taskId);
            if (sysNotify.send) {
              try {
                notifySystem(
                  `[QC-SYSTEM-BLOCK] "${task.title}" (${taskId}) failed QC ${newAttempts} time(s) due to a SYSTEM issue the executor cannot fix. ` +
                    `Score: ${result.score.toFixed(1)}/10. Root cause gaps: ${result.gaps.join('; ')}. ` +
                    `Action needed: ${blockNeeds}.${sysNotify.coalescedNote}`,
                  { agent: 'qc-scorer', action: 'system_block' },
                );
              } catch (err) {
                // Best-effort: the qc_escalation event above is the durable record.
                console.warn(`[QCScorer] Task "${task.title}" (${taskId}): SYSTEM block notify failed: ${(err as Error).message}`);
              }
            }
            console.warn(
              `[QCScorer] Task "${task.title}" (${taskId}): SYSTEM block — escalated to master orchestrator; operator ${
                sysNotify.send ? 'notified (rate-limited)' : `notification held: ${sysNotify.suppressedReason ?? 'suppressed'}`
              }`,
            );
          }
        } else {
          console.warn(`[QCScorer] Task "${task.title}" (${taskId}): cap reached but block-transition lost a race (task already left review) — no further action`);
        }

        return result;
      }
      // ── End of loop guard ────────────────────────────────────────────────

      const kickbackNote = `[QC-FAIL] ${qcScoreVerdictClause(result.score)} (attempt ${newAttempts}/${QC_MAX_REROUTES}). `
        + `Rework needed: ${qcGapSummary(result.gaps, result.reason)}`
        + reuseInstruction(taskId);

      // fix2(MR-04): route through transition() with extraColumns so the
      // description + qc_reroute_attempts land atomically with the status flip
      // AND the legal-transition guard + CAS run (review→backlog is legal). The
      // raw compound UPDATE this replaces bypassed the state machine;
      // transition() also writes the task_events audit row + the task_updated
      // broadcast itself. expectedFrom preserves the raw writer's
      // `WHERE status = 'review'` CAS; the reroute/auto-route events below are
      // gated on the transition actually landing so a lost race never records a
      // reroute that never happened.
      const rerouteDesc = task.description && task.description !== ''
        ? `${task.description}\n\n${kickbackNote}`
        : kickbackNote;
      let rerouteLanded = false;
      try {
        await withoutSelfInflictedPersonaBump(taskId, () => transition(taskId, 'backlog', {
          actor: 'qc-scorer',
          reason: kickbackNote,
          expectedFrom: 'review',
          extraColumns: {
            description: rerouteDesc,
            qc_reroute_attempts: newAttempts,
          },
        }));
        rerouteLanded = true;
        tidyDeliverablesAfterReroute(taskId);
      } catch (txErr) {
        if (!(txErr instanceof TransitionError && txErr.code === 'CAS_CONFLICT')) {
          console.warn(`[QCScorer] reroute-to-backlog transition failed for ${taskId}:`, (txErr as Error).message);
          recordStatusApplyFailure(taskId, 'backlog', txErr);
        }
      }

      if (!rerouteLanded) {
        // CAS lost (task already left review) or transition failed — do not
        // record the reroute events or trigger auto-route for a kickback that
        // never landed.
        return result;
      }

      // Write task_status_changed event — visible on the board timeline.
      run(
        `INSERT INTO events (id, type, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [uuidv4(), 'task_status_changed', taskId,
          `[QC-AUTO] Task "${task.title}" returned to Backlog — ${qcScoreVerdictClause(result.score)} (attempt ${newAttempts}/${QC_MAX_REROUTES}). ${qcGapSummary(result.gaps, result.reason)}`,
          now],
      );

      // Write CEO-addressed reroute event so the master-orchestrator knows to
      // re-assign / re-route the task back to the correct department.
      const ceoDept = task.department ?? task.workspace_id ?? 'unknown';
      const gapsSummary = qcGapSummary(result.gaps, result.reason);

      // Resolve master-orchestrator/CEO agent for the event author field.
      let ceoAgentId: string | null = null;
      try {
        const ceoRow = queryOne<{ id: string }>(
          `SELECT id FROM agents WHERE is_master = 1
           AND (workspace_id = 'master-orchestrator' OR workspace_id = 'ceo')
           LIMIT 1`,
          [],
        );
        ceoAgentId = ceoRow?.id ?? null;
      } catch {
        // No CEO agent found — write event without agent_id (still visible)
      }

      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          'qc_review',
          ceoAgentId,
          taskId,
          `[QC-REROUTE] "${task.title}" FAILED QC → re-route to ${ceoDept} with fixes: ${gapsSummary} (attempt ${newAttempts}/${QC_MAX_REROUTES})`,
          now,
        ],
      );

      // ── The re-route runs IN PROCESS, not over HTTP ──────────────────────
      // This used to `fetch` our own /api/webhooks/auto-route with no
      // credentials. That route is in the middleware's WEBHOOK_SECRET_ROUTES
      // family, which is deliberately excluded from the same-origin
      // passthrough, so the call was rejected at the gate before the handler
      // ran: every QC-failed card logged `Auto-route returned 401 ... stays in
      // backlog` and waited out the 5-minute ceo-delegation sweep. Signing it
      // would have meant reproducing BOTH layers the route demands of an
      // EXTERNAL caller (Bearer MC_API_TOKEN + an HMAC of the raw body over
      // WEBHOOK_SECRET) and guessing our own base URL — the port-3000/4000 bug
      // this comment used to describe — all to reach the same process. The
      // routing decision is a callable now; there is no request to
      // authenticate.
      autoRouteTask(taskId, task.workspace_id).then(async (routing) => {
        if (routing.routed) {
          // Auto-route succeeded: move the task to in_progress so it leaves backlog.
          // fix2(MR-04): route through transition(). This .then() callback is
          // already async, so the async transition() can be awaited directly
          // (the old raw writer's "not a good fit" note predates this
          // conversion). expectedFrom preserves the raw writer's
          // `WHERE status = 'backlog'` CAS; operatorOverride is set because this
          // claim does not re-validate assignment (the raw writer did not
          // either) — the task was just dispatched on this same path.
          // transition() writes the task_events audit row + the task_updated
          // broadcast itself.
          try {
            await transition(taskId, 'in_progress', {
              actor: 'qc-scorer',
              reason: 'auto-route succeeded after QC reroute',
              expectedFrom: 'backlog',
              operatorOverride: true,
            });
            console.log(`[QCScorer] Auto-route succeeded for task "${task.title}" (${taskId}) → in_progress`);
          } catch (txErr) {
            if (txErr instanceof TransitionError && txErr.code === 'CAS_CONFLICT') {
              // Task already left backlog (another advancer claimed it) — the
              // raw writer was silent on changes===0; keep that.
            } else {
              console.warn('[QCScorer] Auto-route transition failed (non-fatal):', (txErr as Error).message);
            }
          }
        } else {
          console.warn(`[QCScorer] Auto-route did not route task ${taskId} (${routing.failure}: ${routing.reason}) — stays in backlog for ceo-delegation-sweep`);
        }
      }).catch(err => console.warn('[QCScorer] Auto-route trigger failed (non-fatal):', (err as Error).message));

      console.log(`[QCScorer] Task "${task.title}" (${taskId}): FAIL ${result.score.toFixed(1)}/10 → backlog (re-route triggered, attempt ${newAttempts}/${QC_MAX_REROUTES})`);
    }

    return result;
  } catch (err) {
    console.error('[QCScorer] Auto-QC errored — leaving task in review for human review:', (err as Error).message);
    return null;
  }
}
