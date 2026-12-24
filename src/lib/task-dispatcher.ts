import { resolveSpecialistSessionKey } from '@/lib/routing/executor-runtime';
import { isCatchAllRoutingReason, isCatchAllWorkspace } from '@/lib/routing/catch-all-policy';
import { capturePersonaSnapshot } from '@/lib/persona-state';
import { renderPersonaConformanceInstructions } from '@/lib/persona-conformance';
import { captureExecutionLoadEvidence } from '@/lib/execution-load-evidence';
/**
 * task-dispatcher.ts — Server-only.
 *
 * `autoDispatchTask(taskId, context?)` fires the OpenClaw invocation for a
 * newly-routed specialist task, closing the two-step routing gap (v4.14.0).
 *
 * PROBLEM:
 *   The Command Center has always had two steps:
 *     Step 1 — routing:    createTaskCore / auto-route assigns assigned_agent_id
 *                          and writes a task_dispatched event. Task stays in backlog.
 *     Step 2 — invocation: POST /api/tasks/[id]/dispatch connects to OpenClaw,
 *                          creates a session, calls chat.send, advances to in_progress.
 *   Step 2 only fired on a manual "Send to Agent" click. Every auto-routed specialist
 *   task silently stalled — Curtis routed purple-duck to Graphics Lead → Graphics Lead
 *   stayed standby, no image generated, no QC. (Proven on a client box.)
 *
 * FIX:
 *   autoDispatchTask() replicates the Step 2 logic in-process (same code path
 *   as the dispatch route handler) and is called fire-and-forget immediately after
 *   routing assigns a specialist. Fire-and-forget ensures routing never fails due
 *   to an OpenClaw connectivity issue.
 *
 * GUARDS (all inside autoDispatchTask):
 *   1. Master / CEO agents execute only scoped, router-authorized catch-all assignments.
 *   2. No assigned_agent_id → skip.
 *   3. Already in_progress / review / done / blocked / archived → skip.
 *   4. QC loop cap: qc_reroute_attempts >= QC_MAX_REROUTES → skip (task already blocked).
 *   4c. build_deck_phase whose deck names no run → HOLD, loudly
 *      (`deck_phase_dispatch_held` on the phase, `deck_run_identity_missing`
 *      on the deck) — a fresh agent session cannot find a deck the card never names.
 *   5. Fire-and-forget: errors logged, never thrown. Routing always succeeds.
 *   7. (skill6-v2 U33 / C-02) Triad-incomplete (checkTriad, sops.ts:432) → HOLD,
 *      loudly (`triad_gate_hold` event) — never claimable until description +
 *      SOP + persona are all real, same gate the UI PATCH path enforces.
 *
 * USAGE (call after routing sets assigned_agent_id):
 *   // non-blocking — routing must not fail if OpenClaw is down
 *   void autoDispatchTask(taskId, 'createTaskCore');
 *
 * INTEGRATION POINTS (v4.14.0):
 *   - src/lib/tasks.ts           — after in-process routing in createTaskCore
 *   - src/app/api/webhooks/auto-route/route.ts — after routing UPDATE
 *   - src/lib/jobs/ceo-delegation-sweep.ts    — after re-routing QC-fail tasks
 */

import { v4 as uuidv4 } from 'uuid';
import { beginExecutionSend, executionSessionId, reserveExecution, recordExecutionAcceptance, recordExecutionUnknown, type DispatchOutcome, type Execution } from '@/lib/execution-attempts';
import { throwIfJobLeaseLost } from '@/lib/jobs/job-lease';
import { boardSourceLabel } from '@/lib/board-sources';
import { queryOne, run } from '@/lib/db';
import { parseEventTimestamp } from '@/lib/dispatch-idempotency';
import { getOpenClawClient } from '@/lib/openclaw/client';
import { broadcast } from '@/lib/events';
import { notifySystem } from '@/lib/notify';
import { getMissionControlUrl } from '@/lib/config';
import { resolveAndLog, resolveSpecialistType } from '@/lib/intelligence-resolver';
import { scoreRoute, recordRoutingReason, isBlocked, coolRefusedPlacement, type RouteDecision } from '@/lib/capacity/route-scorer';
import { providerLabel, providerOf } from '@/lib/capacity/provider-pools';
import { evaluateAskGate, holdForProviderChoice } from '@/lib/capacity/ask-at-capacity';
import { sendProviderChoiceAsk } from '@/lib/jobs/trust-engine';
import { renderDispatchPersonaSection } from '@/lib/persona-dispatch';
import { renderOwnerMessagesSection } from '@/lib/owner-messages';
import { loadSubtaskPersonas } from '@/lib/persona-selector';
import { checkModelSovereignty, detectModality, resolveSovereignDefault, type ModelSovereigntyViolation } from '@/lib/model-selector';
import { listModels } from '@/lib/model-registry';
import { getBestSOPForTask, checkTriad, isLiveSopId } from '@/lib/sops';
import { triadMissingPillText, type TriadMissingKey } from '@/lib/board-labels';
import { QC_MAX_REROUTES } from '@/lib/qc-scorer';
import {
  PODCAST_SKILL_SLUG,
  isPodcastTask,
  podcastProcessorActivationStatus,
  podcastActivationRefusalMessage,
} from '@/lib/capability-manifest';
import { isCanonicalContext, copyCanonicalSOPForTask, authorSOPForTask } from '@/lib/sop-authoring';
import { recordBlockEvent } from '@/lib/block-events';
import { stopCardPermanently } from '@/lib/stop-card';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { artifactDispatchPayload, recordStatusEvent } from '@/lib/task-lifecycle';
import { healPhantomAgentAssignment } from '@/lib/jobs/heal-phantom-assignments';
import {
  resolveAgentRuntimeModel,
  resolveRuntimeModelChainFromConfig,
  modelsMatch,
  recordModelSkewEvent,
  reconcileTaskModelRecord,
  type RuntimeModelResolution,
} from '@/lib/runtime-model';
import { blockDispatchIfOwnerKilled } from '@/lib/owner-killed';
import { launchOperatorPresentationContract } from '@/lib/presentation-operator-launcher';

import type { SOP, SOPStep } from '@/lib/sops';
import type { Task, Agent, OpenClawSession } from '@/lib/types';
import {
  buildContextPack,
  renderContextPackSection,
  matchSkillsForTask,
  type MatchedSkill,
} from '@/lib/context-pack';
import { notifyOwnerStarted } from '@/lib/owner-reports';
import { checkTaskWriteAuth, renderWriteBackInstructions } from '@/lib/mc-auth';

// Statuses where dispatch must not re-fire.
// DISP-12: 'archived' is NOT a task status (it is not in any of the 4 canonical
// TaskStatus manifests) — archival is tracked by the `archived_at` column. It was
// dead in this set; the real archival exclusion is `archived_at IS NULL`, applied
// in GUARD 3 below and the block WHERE-clause.
const SKIP_STATUSES = new Set(['in_progress', 'review', 'done', 'blocked']);

/**
 * SQL predicate: the task has a Planning Mode session the owner has not
 * finished (no planning_complete flag and no locked spec). Such a task must
 * not be routed or dispatched until the plan is approved. `alias` is the
 * tasks table alias in the caller's query. Shared by autoDispatchTask and the
 * advancer sweeps so the rule has one definition.
 */
/**
 * Placeholder planning_session_key stamped at create time when the owner ticks
 * Planning Mode, so the task is held from the instant it exists (before the
 * planning session starts). POST /planning replaces it with the real key.
 */
export const PLANNING_PENDING_KEY = 'pending';

export function planningInProgressSql(alias: string): string {
  return `(${alias}.planning_session_key IS NOT NULL AND COALESCE(${alias}.planning_complete,0)=0
    AND NOT EXISTS(SELECT 1 FROM planning_specs ps WHERE ps.task_id=${alias}.id))`;
}

// TICKET 4a: dynamic `import('@/lib/tasks')` calls inside autoDispatchTask sit
// inside try/catch blocks that only catch a THROW — a module that never
// settles (a genuine hang, not an error) would leave the await paused forever
// with no downstream signal, matching cc-recon's "resolution row, then
// nothing" silent-stall symptom. Bound each such import so a stall degrades
// to the same non-fatal catch path instead of hanging the whole dispatch.
function importWithTimeout<T>(loader: () => Promise<T>, label: string, ms = 10_000): Promise<T> {
  return Promise.race([
    loader(),
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`importWithTimeout: "${label}" did not resolve within ${ms}ms`)), ms),
    ),
  ]);
}

// ── W8.2 ANTI-FURNACE: dispatch attempt-accounting + backoff + block-on-N ─────
// The furnace was: a task that can't advance (gateway down / no sovereign model /
// no per-dept runtime) got re-fired every 2-5 min forever. We now record EVERY
// failed advance attempt, back off exponentially, and after MAX_DISPATCH_ATTEMPTS
// hard-block the task (visible + reported) so it is NEVER silently re-looped.
// PD-TEST-063: EXPORTED so the watchdog sweeps gate on the SAME number this
// dispatcher blocks at, instead of re-deriving their own copy. The sweeps'
// `dispatch_attempts < dispatchCap` filter and this block-at-cap threshold must
// be one value: if a sweep's copy drifted lower, an exhausted card would pass
// the dispatcher's filter; if higher, a card the dispatcher already end-stated
// would keep being re-fired. A sweep must never instead ZERO the counter to
// "unstick" a card — that launders an exhausted budget into a fresh one (see
// src/lib/jobs/stale-task-sweep.ts PD-TEST-063).
export const MAX_DISPATCH_ATTEMPTS = Math.max(
  1,
  parseInt(process.env.MAX_DISPATCH_ATTEMPTS || '5', 10),
);
const DISPATCH_BACKOFF_BASE_SECONDS = Math.max(
  30,
  parseInt(process.env.DISPATCH_BACKOFF_BASE_SECONDS || '120', 10),
);
const DISPATCH_BACKOFF_MAX_SECONDS = Math.max(
  60,
  parseInt(process.env.DISPATCH_BACKOFF_MAX_SECONDS || '3600', 10),
);

// E5 / row G16: a `gateway_down` stop is the one class the client is told
// "fixes itself" (block-explanations.ts). That promise is only true if the card
// is actually retried. Pre-fix, the cap branch below cleared
// `next_dispatch_eligible_at` to NULL, and every advancer gates on
// `dispatch_attempts < cap` — so a gateway_down card that hit the cap had no
// next try, no sweep could pick it up, and nobody was told. It was stuck
// forever under a label that said it would heal.
//
// Fix, at the cause: up to GATEWAY_CAP_CYCLES cap-cycles, a gateway_down stop
// at the cap stamps `next_dispatch_eligible_at` GATEWAY_RETRY_SECONDS ahead and
// resets `dispatch_attempts` to 0 so the ordinary advancer (intake-advance)
// claims it. One cycle = one full retry ladder, counted in the events table, so
// the bound survives restarts without a new column. After the last cycle the
// stop is permanent and is recorded under `gateway_down_exhausted`, which the
// explanation table marks `support` — so the chokepoint sends the once-only
// "our side" notice with Try again and Tell support.
export const GATEWAY_CAP_CYCLES = Math.max(
  1,
  parseInt(process.env.GATEWAY_CAP_CYCLES || '3', 10),
);
/** How far ahead a capped gateway_down card is scheduled for its next cycle. */
export const GATEWAY_RETRY_SECONDS = Math.max(
  60,
  parseInt(process.env.GATEWAY_RETRY_SECONDS || '300', 10),
);
/** The events type that counts consumed gateway cycles for one card. */
export const GATEWAY_CYCLE_EVENT_TYPE = 'dispatch_gateway_cycle';

/** How many cap-cycles a card has already consumed. Fails open to "none used". */
export function gatewayCyclesUsed(taskId: string): number {
  try {
    const row = queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = ?`,
      [taskId, GATEWAY_CYCLE_EVENT_TYPE],
    );
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

// TRIAD-PARK: a Triad-incomplete card is a DIFFERENT failure class from a
// gateway outage. A gateway heals itself; a missing SOP/persona/description
// never does — only a human grooming the card can clear it. So it gets its own,
// much smaller attempt cap: retrying 5× buys nothing a human was not already
// required for. Cards that fail this gate were previously re-fired every ~2 min
// for days (one observed card burned ~6 days / 218 attempts) because GUARD 7
// returned WITHOUT recording the failed attempt, so neither the backoff nor the
// attempt cap the rest of this file relies on ever engaged.
const TRIAD_HOLD_MAX_ATTEMPTS = Math.max(
  1,
  parseInt(process.env.TRIAD_HOLD_MAX_ATTEMPTS || '3', 10),
);
// A held card re-logs its triad_gate_hold line at most once per this window.
// The backoff already spaces attempts out, but the log line is what floods the
// operator's error log, so it is deduped independently of the retry ladder.
const TRIAD_HOLD_LOG_INTERVAL_SECONDS = Math.max(
  0,
  parseInt(process.env.TRIAD_HOLD_LOG_INTERVAL_SECONDS || '3600', 10),
);

/**
 * E6(c)/(d) — is the cure for this card already RUNNING?
 *
 * A card with no procedure has an "Author SOP: <title>" card minted for it
 * (`tasks.sop_authoring_for_task_id`) still open; while that card is open the
 * procedure is genuinely being written and the card must read "Getting ready",
 * never a red Blocked. Same for a card whose own advance is mid-flight.
 *
 * Cheap, best-effort, and deliberately fails SAFE for the old behaviour: any read
 * error means "not in flight", so the ordinary cap and block still apply.
 */
function isAuthoringInFlight(taskId: string): boolean {
  try {
    const row = queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM tasks
        WHERE sop_authoring_for_task_id = ?
          AND status NOT IN ('done', 'blocked')
          AND (archived_at IS NULL OR archived_at = '')`,
      [taskId],
    );
    return (row?.n ?? 0) > 0;
  } catch {
    return false;
  }
}

type DispatchBlockAudience = 'OWNER' | 'SYSTEM';

// ── STRANDED-01: a tick that loses its scheduler lease must not strand the card ─
// `throwIfJobLeaseLost()` (src/lib/jobs/job-lease.ts) throws `scheduler_lease_lost`
// when the sweep that is driving this dispatch outran its 90s lease (or was
// aborted). That throw lands in autoDispatchTask's outer catch, which recorded it
// ONLY as a `dispatch_pipeline_error` event: no attempt accounting, no backoff,
// no block, no alert. The card kept whatever `dispatch_attempts` it already
// carried and stayed in its intake lane — and intake-advance, the SINGLE live
// advancer since SWEEP-01 paused backlog-redispatch, selects only cards with
// `dispatch_attempts < MAX_DISPATCH_ATTEMPTS`. A card already at the cap was
// therefore never looked at again by anything, with nobody told.
//
// A lost lease is a TRANSIENT INFRASTRUCTURE failure, not a defect in the card,
// so it is recorded through the SAME recordDispatchFailure path every other
// transient failure uses: a bounded exponential backoff while under the cap (the
// live advancer re-claims the card once the window elapses) and, at the cap, a
// block carrying an honest reason plus ONE operator alert via notifySystem — the
// same sender the audience-confirm gate uses (src/lib/tasks.ts). No new
// notification path, no hardcoded chat id.
//
// Lanes only. The lease we lost may have been taken over by a live owner that
// already claimed and advanced this card; a backoff stamp or a block must never
// land on work that is now running.
const PRE_DISPATCH_STATUSES = new Set([
  'inbox',
  'backlog',
  'planning',
  'pending_dispatch',
  'assigned',
]);

/** True when a dispatch aborted because its scheduler lease was lost/aborted. */
function isLostLeaseAbort(errMsg: string): boolean {
  return errMsg.includes('scheduler_lease_lost');
}

/**
 * Record a FAILED advance attempt for a task. Increments dispatch_attempts,
 * stamps an exponential-backoff `next_dispatch_eligible_at` so the sweeps cannot
 * re-fire it before the window elapses, and — once the attempt count reaches
 * MAX_DISPATCH_ATTEMPTS — transitions the task to `blocked` with a classified
 * audience + an owner/operator report. Never silent, never furnaces, never throws.
 */
export function recordDispatchFailure(
  taskId: string,
  agentId: string | null,
  opts: {
    reason: string;
    audience: DispatchBlockAudience;
    needs: string;
    context: string;
    /**
     * P1-01: NON-TRANSIENT failure — block + notify on THIS attempt (no retry
     * ladder). A model-sovereignty refusal (no sovereign/modality-fit model
     * resolved) is not something a retry can cure: retrying it 5× over ~33 min
     * only delayed the owner alert. When set, the task is blocked and reported
     * immediately regardless of the attempt count.
     */
    hardBlock?: boolean;
    /**
     * TRIAD-PARK: per-class attempt cap. Defaults to MAX_DISPATCH_ATTEMPTS.
     * A failure class that a retry cannot cure (a card missing its SOP) parks
     * after far fewer attempts than a transient one (a gateway that is down).
     */
    maxAttempts?: number;
    /**
     * E6(c)/(d): at the cap, HOLD as "Getting ready" and keep retrying instead
     * of turning the card into a red Blocked. This is for the two classes where
     * the machine is still working — a procedure being written and a card being
     * groomed — because a block is a permanent stop on the client's own board
     * for something that was never the client's problem. Callers pass this only
     * while the fix is genuinely in flight; once it stops, the ordinary cap and
     * block apply.
     */
    holdNotBlock?: boolean;
  },
): void {
  try {
    const row = queryOne<{ dispatch_attempts: number | null; title: string; status: string }>(
      'SELECT dispatch_attempts, title, status FROM tasks WHERE id = ?',
      [taskId],
    );
    const attempts = (row?.dispatch_attempts ?? 0) + 1;
    const attemptCap = Math.max(1, opts.maxAttempts ?? MAX_DISPATCH_ATTEMPTS);
    const now = new Date().toISOString();
    const backoffSeconds = Math.min(
      DISPATCH_BACKOFF_MAX_SECONDS,
      DISPATCH_BACKOFF_BASE_SECONDS * Math.pow(2, Math.max(0, attempts - 1)),
    );
    const nextEligible = new Date(Date.now() + backoffSeconds * 1000).toISOString();

    // E5 / row G16 — a gateway_down cap is a RETRY, not a stop, while cycles
    // remain. Resetting dispatch_attempts puts the card back inside every
    // advancer's `dispatch_attempts < cap` filter; the future
    // next_dispatch_eligible_at keeps it out until the backoff elapses. The
    // consumed cycle is recorded as an event so the bound survives restarts.
    if (
      !opts.hardBlock &&
      opts.reason === 'gateway_down' &&
      attempts >= attemptCap &&
      gatewayCyclesUsed(taskId) < GATEWAY_CAP_CYCLES
    ) {
      const retryAt = new Date(Date.now() + GATEWAY_RETRY_SECONDS * 1000).toISOString();
      run(
        `UPDATE tasks SET dispatch_attempts = 0, last_dispatch_attempt_at = ?,
           next_dispatch_eligible_at = ?, updated_at = ?
         WHERE id = ? AND status NOT IN ('done') AND archived_at IS NULL`,
        [now, retryAt, now, taskId],
      );
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), GATEWAY_CYCLE_EVENT_TYPE, agentId, taskId,
          `[${opts.context}] gateway_down cycle ${gatewayCyclesUsed(taskId) + 1}/${GATEWAY_CAP_CYCLES} spent — ` +
          `card returns to the queue at ${retryAt} (self-healing, nothing sent to the client)`, now],
      );
      console.warn(
        `[${opts.context}] recordDispatchFailure: task ${taskId} gateway_down cap cycle ` +
        `→ scheduled retry at ${retryAt} (no block, no client notice)`,
      );
      return;
    }

    // The last cycle is spent: this gateway_down stop IS permanent. Record it
    // under its own reason so the explanation table sends the one "our side"
    // notice with Try again and Tell support instead of the silent 'itself'
    // entry the client would otherwise never hear from. Audience moves to
    // OWNER for the same reason: MOVE-IN-SILENCE keeps a SYSTEM stop on the
    // operator lane only, and this is the one stop the client CAN act on.
    if (!opts.hardBlock && opts.reason === 'gateway_down' && gatewayCyclesUsed(taskId) >= GATEWAY_CAP_CYCLES) {
      opts = { ...opts, reason: 'gateway_down_exhausted', audience: 'OWNER' };
    }

    if (opts.hardBlock || (!opts.holdNotBlock && attempts >= attemptCap)) {
      // Cap reached OR a non-transient hard-block class → BLOCK (visible on the
      // board + reported) immediately. No re-loop, no silent retry ladder.
      const blockNote = opts.hardBlock
        ? `[dispatch-blocked] ${opts.reason} — non-transient failure, blocked + reported on ` +
          `attempt ${attempts} (not retried). ${opts.needs}`
        : `[dispatch-blocked] ${opts.reason} after ${attempts} failed advance attempt(s) ` +
          `(cap ${attemptCap}). ${opts.needs}`;
      // MR-06 BLOCKED-ASK FIX: when a dispatch path blocks a task, also populate
      // blocked_on_human and ask so the blocked card is ANSWERABLE — the named
      // human knows who they are and WHAT they must do. Without `ask`, a blocked
      // card re-escalates forever with "(no ask specified)" and can never be
      // cleared. The blocked-ask invariant triggers (migration 104) enforce that
      // blocked_on_human set ⇒ ask must be non-blank, so both land atomically.
      // ask is capped at 500 to match UpdateTaskSchema.ask's max length.
      const dispatchBlockedOnHuman = opts.audience === 'SYSTEM' ? 'operator' : 'owner';
      const dispatchAsk = opts.needs.slice(0, 500);
      // U99-RAW-STATUS-WRITER: compound single-row UPDATE (the full dispatch-
      // accounting + block_* metadata must land atomically with the status
      // flip); audited immediately below via recordStatusEvent (DISP-10),
      // gated on the CAS actually landing.
      const blockRes = run(
        `UPDATE tasks SET status = 'blocked', dispatch_attempts = ?, last_dispatch_attempt_at = ?,
           next_dispatch_eligible_at = NULL, block_reason = ?, block_needs = ?, block_audience = ?,
           blocked_on_human = ?, ask = ?, updated_at = ?
         WHERE id = ? AND status NOT IN ('done') AND archived_at IS NULL`,
        [attempts, now, opts.reason, opts.needs, opts.audience, dispatchBlockedOnHuman, dispatchAsk, now, taskId],
      );
      if ((blockRes.changes ?? 0) > 0) {
        recordStatusEvent(taskId, row?.status ?? 'unknown', 'blocked', {
          actor: opts.context,
          reason: blockNote,
        });
        recordBlockEvent({
          taskId,
          blockReason: opts.reason,
          blockNeeds: opts.needs,
          blockAudience: opts.audience,
          actor: opts.context,
        });
      }
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), 'task_blocked', agentId, taskId, blockNote, now],
      );
      try {
        const updated = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [taskId]);
        if (updated) broadcast({ type: 'task_updated', payload: updated });
      } catch { /* broadcast best-effort */ }
      // NO-SILENT-STOP: the notice is no longer this path's own notifySystem/
      // notifyOwner pair. It routes through stopCardPermanently(), which stamps
      // blocked_notice_sent_at as an atomic claim — so a redispatch that blocks
      // the same card twice, or a restart mid-send, produces ONE message, not
      // two and not none. MSG-06 / SWEEP-06 routing is unchanged and enforced
      // inside the chokepoint: a SYSTEM-audience block still never reaches the
      // client's Telegram (MOVE-IN-SILENCE); only OWNER goes to their own chat.
      //
      // applyBlock:false — the compound UPDATE above already landed the status
      // flip together with the dispatch accounting and block_* metadata, a CAS
      // (`status NOT IN ('done') AND archived_at IS NULL`) that transition()'s
      // single expectedFrom cannot express.
      //
      // Fire-and-forget with a catch, matching the best-effort notify it
      // replaces: recordDispatchFailure is synchronous and void-returning, and
      // a notification must never be able to fail a dispatch attempt.
      void stopCardPermanently({
        taskId,
        source: opts.context,
        // Plain English only. `opts.reason` is a machine string ('triad_incomplete',
        // 'sop_authoring_failed') and belongs in the `task_blocked` events row
        // above and in the block_reason column, not read out to an owner.
        reason: opts.hardBlock
          ? 'We could not start this work, and it is not something retrying will fix.'
          : `We tried to start this work ${attempts} time(s) and it did not go through, so it has stopped.`,
        needs: opts.needs,
        audience: opts.audience,
        retriesExhausted: !opts.hardBlock,
        // E5 / row G16: the E2 table's owner ("support" / "itself" / "you")
        // decides WHAT the client is told, and it is keyed on the machine
        // reason — which this path keeps in `block_reason`, not in `reason`.
        // Passing it explicitly is what lets an exhausted gateway_down stop
        // send the one Try again / Tell support notice instead of the generic
        // sentence, and keeps every other class on its existing words.
        explanationKey: opts.reason,
        // No machineDetail: this path writes its OWN `task_blocked` events row
        // carrying `blockNote` a few lines above, and a second copy from the
        // chokepoint would double every block announcement on the card.
        applyBlock: false,
      }).catch((notifyErr: unknown) => {
        console.error('[task-dispatcher] stop notice failed (non-fatal):', (notifyErr as Error).message);
      });
      console.warn(`[${opts.context}] recordDispatchFailure: task ${taskId} BLOCKED (${opts.reason})`);
    } else {
      run(
        `UPDATE tasks SET dispatch_attempts = ?, last_dispatch_attempt_at = ?, next_dispatch_eligible_at = ? WHERE id = ?`,
        [attempts, now, nextEligible, taskId],
      );
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), 'task_dispatch_deferred', agentId, taskId,
          `[${opts.context}] advance attempt ${attempts}/${attemptCap} failed (${opts.reason}); backing off ${backoffSeconds}s`,
          now,
        ],
      );
      console.warn(
        `[${opts.context}] recordDispatchFailure: task ${taskId} attempt ${attempts}/${attemptCap} (${opts.reason}), backoff ${backoffSeconds}s`,
      );
    }
  } catch (err) {
    // Pre-migration DB (no attempt-accounting columns) or any other failure —
    // never throw on the fire-and-forget dispatch path.
    console.warn(`[${opts.context}] recordDispatchFailure non-fatal:`, (err as Error).message);
  }
}

/** How long one (task, reason) persona hold suppresses a repeat activity row. */
export const PERSONA_HOLD_ACTIVITY_DEDUPE_HOURS = 6;

/** Activity type written when the persona governance gate holds a dispatch. */
export const PERSONA_HOLD_ACTIVITY_TYPE = 'dispatch_held';

/**
 * Make a dispatch hold VISIBLE on the card's Activity tab.
 *
 * A hold is not an error state anywhere upstream — the sweeps count it as
 * "waiting" — so a card that cannot clear a gate looked identical to one about
 * to dispatch, and the board stayed green while nothing moved. ONE
 * `task_activities` row per (task, dedupeLike) per
 * PERSONA_HOLD_ACTIVITY_DEDUPE_HOURS: enough to name the stall, never enough to
 * spam the tab every five minutes. `dedupeLike` is the LIKE pattern that decides
 * what counts as "the same hold" — the callers below own their own wording.
 *
 * Best-effort: a pre-migration DB or any write failure degrades to the caller's
 * log line. Never throws into the dispatch path.
 */
function recordDispatchHoldActivity(
  taskId: string,
  agentId: string | null,
  dedupeLike: string,
  message: string,
  context: string,
): void {
  try {
    const last = queryOne<{ created_at: string }>(
      `SELECT created_at FROM task_activities
        WHERE task_id = ? AND activity_type = ? AND message LIKE ?
        ORDER BY created_at DESC LIMIT 1`,
      [taskId, PERSONA_HOLD_ACTIVITY_TYPE, dedupeLike],
    );
    const lastMs = parseEventTimestamp(last?.created_at);
    if (lastMs !== null && Date.now() - lastMs < PERSONA_HOLD_ACTIVITY_DEDUPE_HOURS * 3_600_000) {
      return; // Already reported this exact hold inside the window.
    }
    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidv4(), taskId, agentId, PERSONA_HOLD_ACTIVITY_TYPE, message, new Date().toISOString()],
    );
  } catch (err) {
    console.warn(`[${context}] dispatch hold activity non-fatal:`, (err as Error).message);
  }
}

/** The persona governance gate held this card (no persona bundle yet). */
function recordPersonaHoldActivity(
  taskId: string,
  agentId: string | null,
  reason: string,
  context: string,
): void {
  console.warn(`[${context}] autoDispatchTask: HELD task ${taskId} — persona gate: ${reason}`);
  recordDispatchHoldActivity(taskId, agentId, `%persona gate: ${reason}%`, `[${context}] persona gate: ${reason}`, context);
}

/**
 * Make a WORKER-AT-CAPACITY hold visible (per-worker concurrency, migration 149).
 *
 * reserveExecution refuses while the worker already runs its limit. That is a
 * QUEUE, not a fault: the sweep re-selects the card next tick and it dispatches
 * the moment a slot frees. Without a row it is indistinguishable on the board
 * from a card that is genuinely stuck, which is exactly the confusion the live
 * stall caused. Same dedupe window and same best-effort contract as the persona
 * hold; the message names the queue depth so the card reads "queued behind N".
 */
function recordWorkerCapacityHold(
  taskId: string,
  agentId: string | null,
  running: number,
  limit: number,
  context: string,
): void {
  console.warn(`[${context}] autoDispatchTask: QUEUED task ${taskId} — worker at capacity (${running}/${limit} running)`);
  recordDispatchHoldActivity(
    taskId,
    agentId,
    '%worker at capacity%',
    `[${context}] worker at capacity: queued behind ${running} running (limit ${limit})`,
    context,
  );
}

/**
 * STRANDED-02 — the board REFUSES to dispatch an engine-owned card, and says so
 * on the card.
 *
 * GUARD 4d below is correct and stays: a card whose ingest `source` belongs to
 * an engine (build_deck / build_deck_phase / podcast-engine) is created,
 * sequenced and completed by that engine, and a board dispatch would put a
 * SECOND executor on the same work (FIX 38a, R5B §F1). What was wrong is that
 * the refusal was INVISIBLE: it wrote one `engine_owned_card_not_dispatched`
 * row into `events` and nothing else, so on the board the card was
 * indistinguishable from ordinary queued work. Live evidence: card e9393e31
 * (source=podcast-engine) sat in backlog looking normal while its owning
 * engine's last run had failed hours earlier — a client saw a card that never
 * moved and no explanation.
 *
 * This writes the reason where a human actually reads it: the card's Activity
 * tab, through the SAME dedup-guarded helper the persona and capacity holds
 * use, so it names the stall once instead of every tick. The board card face
 * carries the matching label (src/components/MissionQueue.tsx), and the stale
 * alert lives in board-hygiene.
 *
 * Exported because the hygiene job writes the same row for an engine card that
 * never reached this guard at all — an engine card with no assigned agent is
 * never handed to autoDispatchTask, and every advancer excludes it in its
 * SELECT, so it is refused without ever being refused HERE.
 */
export function recordEngineOwnedHoldActivity(
  taskId: string,
  agentId: string | null,
  source: string,
  context: string,
): void {
  const owner = boardSourceLabel(source) ?? source;
  recordDispatchHoldActivity(
    taskId,
    agentId,
    '%waiting on%the board does not dispatch this card%',
    `[${context}] waiting on ${owner} — the board does not dispatch this card. ` +
      `The owning engine is its only executor; the board will not start, claim, or advance it.`,
    context,
  );
}

/**
 * The agent's PRIMARY provider pool is full — the only pool a dispatch debits,
 * because the run always attempts the primary model and the runtime falls back
 * only after that attempt fails. Same queue-not-fault contract as the worker
 * hold: no dispatch attempt is spent, and the sweep re-selects the card the
 * moment the pool frees a slot.
 *
 * The summary carries the actionable half for the owner-ask layer: which of the
 * agent's OWN declared fallbacks currently have room. That is a fact about the
 * box, not a promise about this run — nothing here re-points the agent.
 */
function recordProviderCapacityHold(
  taskId: string,
  agentId: string | null,
  summary: string,
  context: string,
): void {
  console.warn(`[${context}] autoDispatchTask: QUEUED task ${taskId} — ${summary}`);
  recordDispatchHoldActivity(
    taskId,
    agentId,
    `%provider pool pressure: ${summary}%`,
    `[${context}] provider pool pressure: ${summary}`,
    context,
  );
}

/**
 * Make a STANDING OWNER CHOICE visible: this card waits for its own primary
 * subscription because the owner said so, not because anything is broken. Same
 * dedupe window and best-effort contract as the other capacity holds.
 */
function recordOwnerWaitsForPrimary(
  taskId: string,
  agentId: string | null,
  decision: RouteDecision,
  context: string,
): void {
  const primary = decision.preferred?.provider ?? 'its primary provider';
  console.warn(`[${context}] autoDispatchTask: WAITING task ${taskId} — owner chose to wait for ${primary}`);
  recordDispatchHoldActivity(
    taskId,
    agentId,
    '%owner chose to wait%',
    `[${context}] owner chose to wait for ${providerLabel(primary)} rather than overflow`,
    context,
  );
  try {
    recordRoutingReason(
      taskId,
      `Waiting for ${providerLabel(primary)} because you asked me to hold it there rather than run it elsewhere.`,
    );
  } catch { /* the explanation is never worth failing a hold */ }
}

/**
 * A placement the gateway REFUSED. Recorded, never silent: the operator should
 * see that the box tried to place a run on a declared fallback and was told no
 * — most often because the model is absent from
 * `agents.defaults.modelPolicy.allow`, which is a config fact somebody can fix.
 * The card then queues on its primary exactly as it would without placement.
 */
function recordPlacementRefused(
  taskId: string,
  agentId: string | null,
  model: string,
  reason: string,
  context: string,
): void {
  try {
    run(
      `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [uuidv4(), 'provider_placement_refused', agentId, taskId,
        `Gateway refused to place this run on ${model}: ${reason.slice(0, 300)}`, new Date().toISOString()],
    );
  } catch (err) {
    console.warn(`[${context}] placement-refused event non-fatal:`, (err as Error).message);
  }
}

/** Clear attempt-accounting after a task successfully advances to in_progress. */
function recordDispatchSuccess(taskId: string, opts: { preserveAttempts?: boolean } = {}): void {
  try {
    const now = new Date().toISOString();
    if (opts.preserveAttempts) {
      // A pre-engine recovery is a one-shot, separately receipted bridge retry.
      // Its exhausted historical dispatch budget stays on the task so a later
      // ordinary backlog sweep cannot turn this exception into a fresh budget.
      run(`UPDATE tasks SET next_dispatch_eligible_at = NULL, last_dispatch_attempt_at = ? WHERE id = ?`, [now, taskId]);
    } else {
      run(`UPDATE tasks SET dispatch_attempts = 0, next_dispatch_eligible_at = NULL, last_dispatch_attempt_at = ? WHERE id = ?`, [now, taskId]);
    }
  } catch { /* pre-migration tolerant */ }
}

// ── Deck-run identity gate (build_deck_phase) ───────────────────────────────
// A `build_deck_phase` card is one phase of a Presentations deck. A fresh agent
// session receives only the card, so the card must carry enough identity for the
// agent to find the deck's run. When it does not, the agent is handed a phase of
// an unnamed deck and can only guess or fabricate an intake — which is exactly
// what happened on 2026-08-27 and what the phase agent correctly refused to do.
//
// The deck's run identity travels on the PARENT card's `Ref:` provenance line,
// written by the ingest route from the producer's `source_ref`
// (src/app/api/tasks/ingest/route.ts:818). Reading provenance off the `Ref:`
// line is the established convention in this repo — the anthology card parsers
// read their subject key the same way (src/components/anthology/anthology-card.ts:159).
//
// DELIBERATELY NOT A FILESYSTEM CHECK. An earlier draft of this gate resolved
// the run under `<workspace>/departments/<dept>/runs/<slug>` and blocked when it
// was absent. That is unsound: deck runs are NOT confined to the department
// tree. The 2026-08-27 deck's run was live the whole time at
// `~/webinar-decks/<client>/<project>/<date>/`, so an existence check rooted in
// the department workspace would have hard-blocked a healthy, running build.
// CC does not know the deck output root — it is client-configurable and
// currently under review — so run existence is UNDETERMINABLE here and must
// never be treated as evidence of a missing run.
const DECK_RUN_REASON = 'deck_run_identity_missing';

// ── FIX 38a (R5B §F1): engine-owned source vocabulary ────────────────────────
// Sources an engine writes and advances ITSELF (Presentations or Skill 58 podcast). The board's
// auto-advancers must never dispatch these cards — the engine is the single
// executor. (FIX 36's planned board-sources.ts module is not in the tree yet;
// this set is self-contained here so W17 does not depend on W16's landing.
// When board-sources.ts exists, re-point this helper at its export.)
const ENGINE_OWNED_SOURCES = new Set(['build_deck', 'build_deck_phase', 'podcast-engine', 'ad-campaign', 'funnel-campaign', 'ad-to-text-system']);

/** True when a task's ingest `source` is owned by an engine (never board-dispatched). */
function isEngineOwnedSource(source: string | null | undefined): boolean {
  return typeof source === 'string' && ENGINE_OWNED_SOURCES.has(source.trim().toLowerCase());
}

/** `Ref: <value>` off a card's ingest provenance block. */
function refLineOf(description: string | null | undefined): string | null {
  if (!description) return null;
  const m = description.match(/^Ref:\s*(\S.*?)\s*$/m);
  return m ? m[1] : null;
}

interface DeckParent {
  id: string;
  title: string;
  status: string;
  description: string | null;
  assigned_agent_id: string | null;
}

/** One deduped, visible event row per task per type. */
function recordDeckGateEvent(
  type: string,
  taskId: string,
  agentId: string | null,
  message: string,
): void {
  run(
    `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
     SELECT ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM events WHERE task_id = ? AND type = ?)`,
    [uuidv4(), type, agentId, taskId, message, new Date().toISOString(), taskId, type],
  );
}

/**
 * GUARD 4c — hold a deck phase whose deck carries no run identity.
 *
 * Returns true when dispatch may proceed. Blocks ONLY on a fact this process can
 * establish from the board itself: the parent deck names no run at all. It never
 * blocks on run state it cannot observe.
 */
export function deckPhaseRunIsInitialized(task: Task, context: string): boolean {
  if (task.source !== 'build_deck_phase') return true;

  const parent = task.parent_task_id
    ? queryOne<DeckParent>(
      `SELECT id, title, status, description, assigned_agent_id
         FROM tasks WHERE id = ?`,
      [task.parent_task_id],
    )
    : null;

  if (refLineOf(parent?.description)) return true;

  const parentId = task.parent_task_id ?? '(no parent_task_id)';
  const held =
    `[${DECK_RUN_REASON}] Phase "${task.title}" (${task.id}) was NOT dispatched: deck parent ${parentId} ` +
    `carries no run identity (no \`Ref:\` line from the producer's source_ref), so a fresh agent session has ` +
    `nothing that identifies which deck or run this phase belongs to. Re-ingest the deck through the canonical ` +
    `Presentations entry so it carries its run reference, then re-dispatch. Do NOT fabricate an intake.`;
  recordDeckGateEvent('deck_phase_dispatch_held', task.id, task.assigned_agent_id ?? null, held);

  if (parent && parent.status !== 'done') {
    recordDeckGateEvent(
      DECK_RUN_REASON,
      parent.id,
      parent.assigned_agent_id,
      `[${DECK_RUN_REASON}] Deck "${parent.title}" (${parent.id}) names no run, but phase cards are already ` +
      `being dispatched against it. Every phase of this deck is held until the deck card carries its run reference.`,
    );
    recordDispatchFailure(parent.id, parent.assigned_agent_id, {
      reason: DECK_RUN_REASON,
      audience: 'SYSTEM',
      needs:
        `Re-ingest this deck with its source_ref (run reference) so phase cards can identify the run, ` +
        `then unblock this card. Do NOT hand-create an intake.json to satisfy the phases.`,
      context,
      hardBlock: true,
    });
  }

  recordDispatchFailure(task.id, task.assigned_agent_id, {
    reason: DECK_RUN_REASON,
    audience: 'SYSTEM',
    needs:
      'Wait for the parent deck card to carry its run reference; do not fabricate an intake or phase artifacts.',
    context,
    hardBlock: true,
  });
  return false;
}

export function deterministicOpenclawSessionId(agentName: string): string {
  return `mission-control-${agentName.toLowerCase().replace(/\s+/g, '-')}`;
}

/** Shared runtime resolver is used by routing readiness and actual dispatch. */
export { resolveSpecialistSessionKey } from '@/lib/routing/executor-runtime';

/**
 * Outcome of {@link resolveSopForTask}.
 *
 *   'already'     — the task already carried a live SOP; nothing was done.
 *   'filled'      — an SOP was resolved (library pull or canonical-library copy).
 *   'authoring'   — custom dept with no SOP: the authoring fast loop was fired and
 *                   the pending attempt recorded. THE CALLER MUST RETURN; dispatch
 *                   resumes via 'sop-authored-resume' once the SOP is filed.
 *   'library_gap' — canonical dept with NO role-library row. A `sop_library_gap`
 *                   event was written. No SOP; the caller decides what happens next.
 *   'unresolved'  — no SOP and the remedy engine did not run: the
 *                   DISABLE_SOP_FAST_LOOP kill switch, the SOP-authoring recursion
 *                   guard, or a non-fatal engine error.
 */
type SopResolutionOutcome = 'already' | 'filled' | 'authoring' | 'library_gap' | 'unresolved';

interface SopResolution {
  outcome: SopResolutionOutcome;
  sopId: string | null;
}

/**
 * PRD 2.12-cc SOP resolution engine: library pull → canonical copy → authoring
 * fast loop.
 *
 * EXTRACTED (U33 / C-02-b) from the body of `autoDispatchTask`, where it sat
 * ~230 lines AFTER the GUARD 7 Triad gate and was therefore unreachable for the
 * exact task class it exists to cure: a card missing ONLY its SOP was held by
 * the gate and `return`ed before the engine could supply one. The logic below is
 * unchanged; what moved is WHO can call it and WHEN.
 *
 * IDEMPOTENT: returns 'already' — no DB write, no embedding call, no authoring —
 * when the task already carries an SOP, so the GUARD 7 fill and the original
 * in-line call site can both run within a single dispatch without double work.
 *
 * NEVER THROWS: the engine's original try/catch is preserved, so a remedy
 * failure degrades to 'unresolved' instead of killing the dispatch.
 *
 * @param sopAuthoringLink `tasks.sop_authoring_for_task_id` (GUARD 5's recursion
 *   guard). When set, this task IS an authoring sub-task and MUST NOT re-enter
 *   the authoring loop.
 * @param opts.persistFill When true, a LIBRARY-PULL hit is written back to
 *   `tasks.sop_id`. (The canonical-copy branch always persists — pre-existing
 *   behaviour.) The GUARD 7 call site sets this so a card the gate cured leaves
 *   backlog Triad-complete on the board and never re-pays for the pull; the
 *   original in-line call site leaves it false so `TRIAD_ADVANCER_GATE=0` keeps
 *   the documented pre-U33 behaviour exactly.
 */
async function resolveSopForTask(
  task: Task,
  agent: Agent,
  context: string,
  sopAuthoringLink: string | null | undefined,
  opts: { persistFill?: boolean; recordAuthoringAttempt?: boolean } = {},
): Promise<SopResolution> {
  const taskId = task.id;

  // Idempotence gate: a LIVE SOP is already attached — no pull, no copy, no
  // authoring. KAN-003: the old gate fired on any truthy sop_id, including a
  // DEAD one (row missing or soft-deleted after a re-ingest). A dead id fell
  // through as 'already', so GUARD 7's `checkTriad` (which correctly treats it
  // as missing) held the card while the only engine that could cure it refused
  // to run. A dead id now falls THROUGH to the pull below: a department fit
  // re-pulls and (with persistFill) is written back; a genuine library gap
  // still ends 'library_gap'/'unresolved' and the caller holds.
  if (task.sop_id && isLiveSopId(task.sop_id)) return { outcome: 'already', sopId: task.sop_id };

  // ── SOP pull ────────────────────────────────────────────────────────────
  let resolvedSopId: string | null = null;
  try {
    const best = await getBestSOPForTask({
      title: task.title,
      description: task.description ?? undefined,
      department: task.department ?? undefined,
      workspace_id: task.workspace_id ?? undefined,
    });
    if (best) resolvedSopId = best.id;
  } catch {
    /* non-fatal */
  }

  if (resolvedSopId) {
    if (opts.persistFill) {
      try {
        run(`UPDATE tasks SET sop_id = ?, updated_at = ? WHERE id = ?`, [
          resolvedSopId,
          new Date().toISOString(),
          task.id,
        ]);
        // Patch the in-memory row so the caller's Triad re-check and the
        // idempotence gate above both see the cure within this same dispatch.
        task.sop_id = resolvedSopId;
      } catch {
        /* pre-migration tolerant — the resolved id is still returned and used */
      }
    }
    return { outcome: 'filled', sopId: resolvedSopId };
  }

  // ── PRD 2.12-cc: no-SOP detection → fast loop or canonical copy ──────────
  // Only fires when:
  //   (a) still no SOP after the pull above,
  //   (b) the fast-loop kill switch is NOT set,
  //   (c) this task is NOT itself a SOP-authoring sub-task (recursion guard).
  if (process.env.DISABLE_SOP_FAST_LOOP === '1' || sopAuthoringLink) {
    return { outcome: 'unresolved', sopId: null };
  }

  try {
    const deptSlug = task.department ?? task.workspace_id ?? '';
    const agentRoleSlug = agent.role ?? null;
    const ctx = isCanonicalContext(deptSlug, agentRoleSlug);

    if (ctx.canonical) {
      // Canonical path: copy from library (near-zero tokens).
      const copied = copyCanonicalSOPForTask(
        { title: task.title, description: task.description, department: task.department, workspace_id: task.workspace_id },
        agentRoleSlug,
      );
      if (copied) {
        // Attach the library SOP to the task for future dispatches.
        run(`UPDATE tasks SET sop_id = ?, updated_at = ? WHERE id = ?`, [
          copied.id,
          new Date().toISOString(),
          task.id,
        ]);
        task.sop_id = copied.id;
        console.log(`[${context}] autoDispatchTask: canonical SOP copy "${copied.name}" attached to task ${taskId}`);
        return { outcome: 'filled', sopId: copied.id };
      }
      // No library row → loud library-gap event. Pre-U33 the dispatch then
      // proceeded SOP-LESS; under GUARD 7 the caller now HOLDS on this outcome.
      const gapMsg = `[sop_library_gap] Canonical dept "${deptSlug}" has no role-library SOP for task "${task.title}" (${taskId}). Library/build gap — human review required.`;
      console.warn(gapMsg);
      run(
        `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, 'sop_library_gap', ?, ?, ?)`,
        [uuidv4(), taskId, gapMsg, new Date().toISOString()],
      );
      return { outcome: 'library_gap', sopId: null };
    }

    // Custom dept → fire the authoring fast loop and HOLD this dispatch.
    // The original task stays in backlog; authorSOPForTask will re-fire
    // dispatch (via 'sop-authored-resume') after the SOP is filed.
    console.log(`[${context}] autoDispatchTask: custom dept "${deptSlug}" — firing SOP authoring fast loop for task ${taskId}`);
    void authorSOPForTask({
      originalTaskId: task.id,
      title: task.title,
      description: task.description ?? null,
      department: task.department ?? null,
      agentRoleSlug,
      workspaceId: task.workspace_id ?? null,
    });
    // DISP-03: this HOLD previously returned with NO accounting, so every
    // sweep tick re-selected the still-SOP-less card and re-fired the
    // authoring loop (~every 2 min, uncapped) — a furnace that also spawns
    // duplicate authoring sub-tasks. Record the pending attempt so the
    // sweeps back off (via next_dispatch_eligible_at + GUARD 6) between
    // ticks, and — if authoring never yields an SOP after the cap — the
    // card BLOCKS with a SYSTEM report instead of looping forever. The
    // happy path is unaffected: sop-authored-resume bypasses the backoff
    // (GUARD 6) and recordDispatchSuccess clears this counter on dispatch.
    // NOTE: this soft-backoff branch does NOT touch `tasks.status`, which is
    // what lets sop-authoring.ts §6 persist `sop_id` under its
    // `WHERE status = 'backlog'` clause before re-firing dispatch.
    //
    // U33 / C-02-b — SINGLE ACCOUNTING OWNER. The GUARD 7 Triad fill passes
    // recordAuthoringAttempt:false because it does its OWN accounting, through
    // the triad hold, which carries maxAttempts: TRIAD_HOLD_MAX_ATTEMPTS.
    // Recording here as well would (1) double-count, burning two attempts per
    // sweep tick, and (2) — because THIS call deliberately passes no
    // maxAttempts, matching pre-U33 behaviour at the original call site — leave
    // the card able to retry, and re-fire authoring, FOREVER. That uncapped
    // retry was harmless only while this code sat below the gate and was
    // unreachable for Triad-incomplete cards; making it reachable exposes it.
    if (opts.recordAuthoringAttempt !== false) {
      // E6(c): the procedure really is still being written — that is the machine
      // working, not a fault on the client's board. Hold as "Getting ready" and
      // keep retrying; the authoring loop resumes the card the moment the SOP
      // files. A red Blocked here was a permanent stop for work in progress.
      recordDispatchFailure(task.id, agent.id, {
        reason: 'sop_authoring_pending',
        audience: 'SYSTEM',
        needs:
          `We are still writing the step-by-step procedure for "${deptSlug}". ` +
          'It starts on its own as soon as the procedure is filed — nothing is needed from you.',
        context,
        holdNotBlock: true,
      });
    }
    return { outcome: 'authoring', sopId: null };
  } catch (fastLoopErr) {
    // Fast loop errors are non-fatal — the caller decides (pre-U33: dispatch
    // proceeds SOP-less; under GUARD 7: the card holds).
    console.error(`[${context}] autoDispatchTask: fast-loop error (non-fatal):`, (fastLoopErr as Error).message);
    return { outcome: 'unresolved', sopId: null };
  }
}

/**
 * Auto-dispatch a newly-routed task to its assigned specialist via OpenClaw.
 *
 * Fire-and-forget: `void autoDispatchTask(taskId, ctx)` — never awaited on the
 * routing hot-path.
 */
export async function autoDispatchTask(
  taskId: string,
  context = 'auto-dispatch',
): Promise<DispatchOutcome> {
  let acknowledgedExecution: Execution | undefined;
  try {
    // ── Load task (join agent for is_master check) ──────────────────────────
    const task = queryOne<
      Task & { is_master?: number | boolean; workspace_id: string }
    >(
      `SELECT t.*, a.is_master
       FROM tasks t
       LEFT JOIN agents a ON t.assigned_agent_id = a.id
       WHERE t.id = ?`,
      [taskId],
    );

    if (!task) {
      console.warn(`[${context}] autoDispatchTask: task ${taskId} not found — skipping`);
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // Planning Mode: never dispatch while the owner is still answering the
    // planning questions. Approval / completion sets planning_complete=1.
    if (queryOne(`SELECT 1 AS x FROM tasks t WHERE t.id = ? AND ${planningInProgressSql('t')}`, [taskId])) {
      console.log(`[${context}] autoDispatchTask: task ${taskId} has an unfinished planning session — hold`);
      return { status: 'held', reason: 'planning_in_progress' };
    }

    // F3.4 ANCHOR (U33 / C-02-b): the SOP the CREATION-TIME persona selection
    // consumed, snapshotted at dispatch ENTRY. The SOP-aware persona rescore far
    // below compares the dispatch-resolved SOP against this value, and the case it
    // exists to serve is "selection saw NONE, dispatch resolved one". Since C-02-b
    // the GUARD 7 Triad fill can patch `task.sop_id` IN-MEMORY mid-function, so
    // reading `task.sop_id` at the rescore would compare the freshly-filled SOP
    // against ITSELF and silently stop firing for exactly that case.
    const selectionSopIdAtEntry = task.sop_id ?? null;

    // GUARD 1: must have an assigned agent.
    if (!task.assigned_agent_id) {
      console.warn(`[${context}] autoDispatchTask: task ${taskId} has no assigned_agent_id — skipping`);
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // Only a router-authorized catch-all may turn the CEO into an executor.
    const catchAllWorkspace = queryOne<{slug:string;name:string;company_id:string}>(`SELECT w.slug,w.name,w.company_id
      FROM workspaces w JOIN agents a ON a.workspace_id=w.id
      WHERE a.id=? AND w.id=? AND w.archived_at IS NULL`, [task.assigned_agent_id, task.workspace_id]);
    const catchAllExecution = isCatchAllRoutingReason((task as Task & {routing_reason?:string}).routing_reason)
      && !!catchAllWorkspace && isCatchAllWorkspace(catchAllWorkspace);
    // GUARD 2: ordinary CEO routing artifacts still require an explicit assignment.
    const isMaster =
      task.is_master === 1 || task.is_master === true;
    if (isMaster && !catchAllExecution) {
      console.log(
        `[${context}] autoDispatchTask: task ${taskId} assigned to master/CEO — operator-click only`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 3: skip terminal statuses + archived tasks (DISP-12: archival is
    // tracked by archived_at, not a status).
    if (SKIP_STATUSES.has(task.status)) {
      console.log(
        `[${context}] autoDispatchTask: task ${taskId} already "${task.status}" — skip`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }
    if ((task as Task & { archived_at?: string | null }).archived_at) {
      console.log(
        `[${context}] autoDispatchTask: task ${taskId} is archived — skip`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 3b (CWE-050, closing the CWE-035/CWE-036 manually-assigned
    // dispatch edge): a task under an explicit dispatch hold NEVER
    // executes through this path, however it acquired its assignee.
    // Council action-plan tasks are created held (tasks.dispatch_hold
    // = 1, routing_reason 'council_plan_assembling') and only
    // CWE-036's execution guard may clear that hold, after its full
    // release chain passes (exact plan approval, active run grant,
    // dependencies, committed condition verification). The board
    // sweeps exclude held tasks from their candidate queries, but a
    // held task handed an agent by hand reaches THIS function
    // directly — and before this guard, nothing here checked the
    // hold. The column is read with its own query because the Task
    // type's `dispatch_hold` member is a computed UI field of the
    // same name, not this column.
    const holdRow = queryOne<{ dispatch_hold: number | null }>(
      'SELECT dispatch_hold FROM tasks WHERE id = ?',
      [taskId],
    );
    if (holdRow && Number(holdRow.dispatch_hold ?? 0) !== 0) {
      console.log(
        `[${context}] autoDispatchTask: task ${taskId} is under an explicit dispatch hold — skipping (the hold clears only through its owning release path)`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 4: QC loop cap.
    // FIX 42 (R5B §C.4): `>` → `>=`. The scorer's own cap path (qc-scorer.ts)
    // blocks at qc_reroute_attempts > QC_MAX_REROUTES only AFTER bumping, so a
    // card AT the cap (== cap) could still be claimed here and fired a third
    // time. Cap arithmetic must be owned by ONE definition: a card at-or-over
    // the cap is not claimable by the advancer either.
    const qcAttempts = (task as Task).qc_reroute_attempts ?? 0;
    if (qcAttempts >= QC_MAX_REROUTES) {
      console.warn(
        `[${context}] autoDispatchTask: task ${taskId} hit QC cap (${qcAttempts}/${QC_MAX_REROUTES}) — blocked`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 4b (FIX-17 / Error 12 / Rule R12): OWNER-KILLED tasks are
    // TERMINAL-for-dispatch. If the owner killed this task (killed_at column OR
    // the "OWNER KILLED" note marker), NEVER re-dispatch it — the incident was a
    // killed deck task re-dispatched as "LIVE" weeks later. One durable
    // `dispatch_blocked_owner_killed` event row records the block (deduped, so
    // every re-entry path and every sweep tick write at most one). An un-kill is
    // an explicit owner action, never an elapsed clock. Runs BEFORE every other
    // GUARD 4x check: an explicit owner kill outranks both data-integrity (4c)
    // and ownership (4d) — nothing overrides it.
    if (blockDispatchIfOwnerKilled(task, context)) {
      console.warn(
        `[${context}] autoDispatchTask: task ${taskId} is OWNER-KILLED (Rule R12) — re-dispatch BLOCKED; task stays dead`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 4c: a Presentations deck phase is only executable if the card names
    // the deck it belongs to. Placed before any session/gateway work so every
    // caller — create-time dispatch and every sweep — shares one fail-closed
    // path instead of each re-deriving the check.
    //
    // MUST run BEFORE GUARD 4d. GUARD 4c and 4d check different, non-overlapping
    // things — 4c is a DATA-INTEGRITY check ("does this deck even name a run?"),
    // 4d is an OWNERSHIP check ("is the engine already the single executor for
    // this otherwise-valid card?"). Every deck phase card GUARD 4c exists to
    // catch carries source='build_deck_phase' — exactly the source GUARD 4d
    // treats as engine-owned. When 4d ran first (as it did until the 2026-09-04
    // batch merge that added it ahead of the pre-existing 4c), it silently
    // swallowed EVERY card 4c was built to catch: the phase stayed in
    // 'backlog' — never dispatched, never blocked, no event — reproducing the
    // exact silent-churn incident (2026-08-27, deck 666924ec) GUARD 4c was
    // written to fix. A deck with no run identity is not yet a validly
    // engine-owned card; it must be surfaced (blocked, with a visible event)
    // before ownership is ever considered.
    if (!deckPhaseRunIsInitialized(task, context)) {
      console.error(
        `[${context}] autoDispatchTask: phase ${taskId} HELD — deck names no run`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // ── GUARD 4d (FIX 38a / R5B §F1): engine-owned cards are never dispatched ──
    // An engine-owned card (source ∈ {build_deck, build_deck_phase, podcast-engine}) is written
    // and advanced by its owning engine itself. Every auto-advancer that
    // re-fired dispatch on one created the "146 claims, three sweeps, second
    // executor" defect — the engine and the board both driving the same phase.
    // The advancer must NEVER claim these; the engine is the single executor.
    // A deduped `engine_owned_card_not_dispatched` event row records each block
    // (recordDeckGateEvent's NOT EXISTS dedup — one row per task per type), so
    // the hold is queryable without flooding. Runs AFTER GUARD 4b/4c (before
    // GUARD 5 and all session/gateway work) so EVERY caller — create-time
    // dispatch and every sweep — shares one fail-closed path. See the GUARD 4c
    // comment above for why 4c must run first.
    // PD025: signed operator-delegated Presentations requests have a structured
    // intake contract. Hand it to the local bridge before any generic agent chat;
    // the bridge owns the lease and canonical engine launcher.
    if ((task as Task & { source?: string | null }).source === 'operator-delegated' &&
        (task.department === 'presentations' || task.workspace_id === 'presentations')) {
      const handedOff = await launchOperatorPresentationContract(task.id);
      if (handedOff?.kind === 'acknowledged') {
        recordDeckGateEvent('presentation_operator_contract_handed_off', task.id, task.assigned_agent_id ?? null,
          `[presentation_operator_contract_handed_off] ${task.id} launched canonical bridge run ${handedOff.runDir}`);
        recordDispatchSuccess(task.id, { preserveAttempts: context === 'operator-preengine-recovery' });
        return { status: 'acknowledged', reason: 'presentation_operator_handoff' };
      }
      if (handedOff?.kind === 'blocked') {
        recordDispatchFailure(task.id, task.assigned_agent_id ?? null, {
          reason: 'presentation_operator_bridge_blocked', audience: 'SYSTEM',
          needs: handedOff.detail, context, hardBlock: true,
        });
        return { status: 'held', reason: 'dispatch_precondition' };
      }
      if (handedOff) {
        recordDispatchFailure(task.id, task.assigned_agent_id ?? null, {
          reason: handedOff.kind === 'deferred' ? 'presentation_operator_bridge_deferred' : 'presentation_operator_bridge_retryable',
          audience: 'SYSTEM', needs: handedOff.detail, context,
        });
        return { status: 'failed', reason: 'dispatch_pipeline_error' };
      }
      recordDispatchFailure(task.id, task.assigned_agent_id ?? null, {
        reason: 'presentation_operator_contract_missing', audience: 'SYSTEM',
        needs: 'Restore the signed operator presentation contract before retrying this task.', context,
        hardBlock: true,
      });
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    if (isEngineOwnedSource((task as Task & { source?: string | null }).source)) {
      const engineHoldMsg =
        `[engine_owned_card_not_dispatched] Task "${task.title}" (${task.id}) has engine-owned ` +
        `source "${(task as Task & { source?: string | null }).source}" — NOT dispatched by the board ` +
        `advancer. The owning engine is the single executor for this card.`;
      recordDeckGateEvent(
        'engine_owned_card_not_dispatched',
        task.id,
        task.assigned_agent_id ?? null,
        engineHoldMsg,
      );
      // STRANDED-02: the refusal is correct — make it visible on the card, not
      // just in the events table. See recordEngineOwnedHoldActivity above.
      recordEngineOwnedHoldActivity(
        task.id,
        task.assigned_agent_id ?? null,
        (task as Task & { source?: string | null }).source ?? '',
        context,
      );
      console.log(`[${context}] autoDispatchTask: ${engineHoldMsg}`);
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 5 (PRD 2.12-cc): recursion guard — SOP-authoring sub-tasks MUST NOT
    // trigger the fast loop themselves (infinite recursion prevention).
    const sopAuthoringLink = (task as Task & { sop_authoring_for_task_id?: string | null }).sop_authoring_for_task_id;
    if (sopAuthoringLink) {
      console.log(
        `[${context}] autoDispatchTask: task ${taskId} is a SOP-authoring sub-task (for ${sopAuthoringLink}) — skipping fast loop`,
      );
      // Fall through to normal dispatch (the sub-task itself is just a regular task).
    }

    // ── Load full agent row ─────────────────────────────────────────────────
    const agent = queryOne<Agent>(
      'SELECT * FROM agents WHERE id = ?',
      [task.assigned_agent_id],
    );

    if (!agent) {
      // C-03 (skill6-v2 U34) — THE fake-agent root cause, made loud, capped,
      // and self-healing. This branch used to be `console.warn + return`: no
      // event, no backoff, no block, no operator alert — the card kept its
      // phantom assigned_agent_id forever and intake-advance re-selected it
      // every ~2 minutes, re-skipping it silently on every tick (the
      // Stuck-card-pattern S2 fake-agent root cause, class (a): a phantom id sits
      // in the assignment column and nothing owns un-sticking it).
      //
      // FIX: heal it instead of skipping it. Clear the phantom
      // assigned_agent_id (durable events row + one operator SYSTEM alert) so
      // the NEXT intake-advance tick routes this card through routeTask() —
      // which only ever returns REAL agent rows — instead of re-selecting
      // and re-skipping it forever. This is self-healing, not a hard block:
      // nothing here requires a human to wire anything (compare the
      // no_specialist_runtime hold below, which genuinely does need a human
      // to add a runtime directory). CAPPED: healPhantomAgentAssignment() is
      // CAS-guarded, so a concurrent caller (e.g. intake-advance-sweep's own
      // phantom-heal tail) racing the SAME phantom id writes at most one
      // event total, never a duplicate.
      const deadAgentId = task.assigned_agent_id;
      const healed = healPhantomAgentAssignment(taskId, deadAgentId, context);
      if (healed) {
        console.error(
          `[${context}] autoDispatchTask: task ${taskId} referenced agent "${deadAgentId}" ` +
            `which has no agents row on this box — HEALED (assigned_agent_id cleared; ` +
            `will be re-routed on the next intake-advance tick)`,
        );
        try {
          notifySystem(
            `Task "${task.title}" (${taskId}) was assigned to a nonexistent agent id ` +
              `(${deadAgentId}) — auto-healed (unassigned) and will be re-routed to a ` +
              `real agent automatically. If this recurs on the same box, check for stale ` +
              `data or a foreign-keys-off migration window.`,
            { agent: context, action: 'escalate' },
          );
        } catch {
          /* notify best-effort */
        }
      } else {
        // Lost the CAS race — a concurrent healer already cleared this exact
        // phantom id. No duplicate event, no duplicate alert; the task will
        // still be re-routed on the next tick.
        console.warn(
          `[${context}] autoDispatchTask: task ${taskId}'s phantom agent "${deadAgentId}" ` +
            `was already healed by a concurrent caller — skipping`,
        );
      }
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // Double-check on the live agent row (covers stale JOIN snapshots).
    if (agent.is_master && !catchAllExecution) {
      console.log(
        `[${context}] autoDispatchTask: agent "${agent.name}" is_master=1 — skipping`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    const now = new Date().toISOString();

    // GUARD 8 (Unit 3.4 — capability manifest): a PODCAST task must NEVER be
    // dispatched to a box whose Skill 58 processor is not activated. This is the
    // fail-closed guard that makes the phantom-agent incident impossible: when
    // the capability manifest is absent OR the dept-podcast runtime dir does not
    // exist, we HOLD the task loudly with "run SOP-PODCAST-07" and NEVER mint or
    // dispatch an agent id. (The 3.1-3.3 seeding may create the agents row; the
    // manifest check still gates DISPATCH so a seeded-but-unactivated box can
    // never have a podcast task pushed into a tool-less session.)
    if (isPodcastTask(task.department ?? task.workspace_id)) {
      const activation = podcastProcessorActivationStatus();
      if (!activation.activated) {
        const refusal = podcastActivationRefusalMessage();
        const holdMsg =
          `[podcast_activation_refused] Task "${task.title}" (${task.id}) is a podcast task ` +
          `but this box has NO activated podcast processor. ${activation.reason} ${refusal} ` +
          `Dispatch REFUSED — no agent id invented, no skill-less session spawned.`;
        console.error(`[${context}] ${holdMsg}`);
        const nowHold = new Date().toISOString();
        try {
          run(
            `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              uuidv4(), task.id, agent.id, 'routed_but_not_dispatched', holdMsg,
              JSON.stringify({
                workspace_id: task.workspace_id ?? null,
                role: agent.role ?? null,
                reason: 'podcast_not_activated',
              }),
              nowHold,
            ],
          );
        } catch { /* pre-migration tolerant */ }
        try {
          run(
            `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [uuidv4(), 'routed_but_not_dispatched', agent.id, task.id, holdMsg, nowHold],
          );
        } catch { /* pre-migration tolerant */ }
        try {
          // SYSTEM audience — operator/rescue channel only, NEVER the client's
          // Telegram (MOVE-IN-SILENCE discipline). Names the rescue SOP.
          notifySystem(holdMsg, { agent: context, action: 'escalate' });
        } catch { /* notify best-effort */ }
        // W8.2 / P1-01: account for the failed advance attempt and reach a
        // TERMINAL blocked state — a missing podcast processor is NON-TRANSIENT
        // (a retry can never materialize the Skill 58 activation layer). The
        // intake-advance sweep re-selects backlog tasks every 2 min; without
        // recordDispatchFailure this HOLD re-fired forever (unbounded
        // task_activities + events rows, operator alert resend every 15 min).
        // hardBlock:true transitions the task to `blocked` on attempt 1 — GUARD
        // 3 + the sweep's status filter then exclude it permanently. Mirrors the
        // no_specialist_runtime and podcast_skill_not_resolvable siblings.
        recordDispatchFailure(task.id, agent.id, {
          reason: 'podcast_not_activated',
          audience: 'SYSTEM',
          needs: refusal,
          context,
          hardBlock: true,
        });
        return { status: 'held', reason: 'dispatch_precondition' }; // HOLD + BLOCK: never dispatch a podcast task without an activated processor
      }
    }
    // ── End GUARD 8 (capability manifest) ──────────────────────────────────────

    // GUARD 6 (W8.2 anti-furnace backoff): if a prior advance attempt failed and
    // set a backoff window, do NOT re-fire until it elapses. A task that has hit
    // the attempt cap is already status='blocked' (caught by GUARD 3); this guard
    // covers the pre-cap backoff so the sweeps cheaply skip a still-deferred task
    // instead of hammering it every tick.
    const nextEligibleAt = (task as Task & { next_dispatch_eligible_at?: string | null })
      .next_dispatch_eligible_at;
    // DISP-03: the 'sop-authored-resume' path is the LEGITIMATE release of a
    // fast-loop HOLD — the SOP is now filed, so it MUST bypass the anti-furnace
    // backoff that the HOLD itself set below, otherwise the just-authored task
    // would be stranded in backoff until a later sweep tick (the resume calls
    // straight back into autoDispatchTask and would otherwise skip here).
    if (nextEligibleAt && nextEligibleAt > now && context !== 'sop-authored-resume') {
      console.log(
        `[${context}] autoDispatchTask: task ${taskId} in dispatch backoff until ${nextEligibleAt} — skip`,
      );
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // GUARD 7 (skill6-v2 U33 / C-02 — gate-consistency pin): the automatic
    // advancer must honor the SAME Triad gate the UI PATCH path already
    // enforces (checkTriad, sops.ts:432; PATCH gate
    // api/tasks/[id]/route.ts:357–436) before claiming a card — closing the
    // exact asymmetry the master spec records (C+I.0 point 4): today the UI
    // blocks a Triad-incomplete card from leaving Backlog while the CAS claim
    // below (DISP-02) does not care. A HELD card is NEVER silent: a
    // queryable event is written every time this branch fires, naming the
    // missing field(s) in the SAME vocabulary the card pill uses
    // (board-labels.ts triadMissingPillText). Kill switch
    // TRIAD_ADVANCER_GATE=0 restores the pre-U33 bypass (documented revert
    // path).
    if (process.env.TRIAD_ADVANCER_GATE !== '0') {
      let triad = checkTriad({
        description: task.description,
        sop_id: task.sop_id,
        persona_id: task.persona_id,
      });

      // ── U33 / C-02-b — THE DISPATCH DEADLOCK ────────────────────────────────
      // GUARD 7 (above) and the PRD 2.12-cc SOP remedy engine were both correct
      // in isolation and fatal in combination: the gate `return`s here, and the
      // engine that can SUPPLY a missing SOP sat ~230 lines FURTHER DOWN this
      // same function. A card whose only defect was a missing SOP could
      // therefore never reach its own cure — it was held, backed off, and after
      // TRIAD_HOLD_MAX_ATTEMPTS parked as `blocked`, while the library SOP that
      // would have released it sat one query away, unreached. Neither half could
      // see the bug alone; only the ORDER was wrong.
      //
      // FIX: when — and ONLY when — the SOP is the ONE missing leg, run the
      // remedy engine HERE, re-check, and fall through to dispatch in the SAME
      // invocation. No second sweep pass, no re-entry, no moving the gate.
      //
      // A missing DESCRIPTION or PERSONA is deliberately NOT cured here: both
      // need human grooming regardless, so attempting a fill would buy nothing
      // and would put an embedding-backed `getBestSOPForTask` call on the hold
      // path of every sweep tick (anti-furnace — the same discipline
      // TRIAD_HOLD_MAX_ATTEMPTS enforces).
      if (triad.missing.length === 1 && triad.missing[0] === 'sop_id') {
        const resolution = await resolveSopForTask(task, agent, context, sopAuthoringLink, {
          persistFill: true,
          recordAuthoringAttempt: false,
        });
        // 'authoring' deliberately does NOT return early. The authoring fast
        // loop has been fired and will re-enter dispatch via
        // 'sop-authored-resume' after persisting `tasks.sop_id`
        // (sop-authoring.ts §6 — the UPDATE precedes the re-fire, under
        // `WHERE status = 'backlog'`), so the resumed pass clears this gate.
        // But authoring is a REMEDY, not a guarantee: it can fail, stall, or
        // return no SOP. Returning here would hand the card to a path with no
        // attempt cap, so a card whose authoring never lands would be re-tried
        // — and would re-fire authoring — on every sweep tick, forever. Falling
        // through to the hold below keeps ONE accounting owner, preserves the
        // TRIAD_HOLD_MAX_ATTEMPTS park, and keeps the block reason
        // 'triad_incomplete' (which is the honest cause: the card is still
        // Triad-incomplete at this instant). The happy path is unharmed —
        // GUARD 6's 'sop-authored-resume' bypass ignores the backoff this hold
        // stamps, so a successful authoring run still dispatches immediately.
        if (resolution.outcome === 'filled') {
          // Cured — re-check against the SOP we just resolved and fall through.
          triad = checkTriad({
            description: task.description,
            sop_id: resolution.sopId,
            persona_id: task.persona_id,
          });
        }
        // 'library_gap' / 'unresolved' → `triad` is unchanged and the card drops
        // into the hold below. For a canonical dept with a genuine library gap
        // this is a DELIBERATE semantic change: pre-U33 the card dispatched
        // SOP-LESS; it now holds loudly (gap event + triad hold + park). The
        // documented pre-U33 behaviour remains available via
        // TRIAD_ADVANCER_GATE=0, which routes SOP resolution through the
        // ORIGINAL in-line call site instead of this one.
      }

      // PERSONA-RACE: a brand-new card is created first and its persona is pinned
      // moments later by resolvePersonaAndPin (selector call). The gate used to
      // fire 9 ms after creation and park the card "Missing: persona" for ~1 min
      // (rescue-rangers card 6a8aca3b, 2026-10-04). While the
      // card is younger than the grace window, re-read the pin and, if it is
      // still absent, DEFER quietly (no hold event, no attempt counted) so the
      // next sweep re-checks. Past the window the normal hold + accounting apply.
      if (triad.missing.includes('persona_id')) {
        const graceMs = Number(process.env.PERSONA_PIN_GRACE_SECONDS ?? 120) * 1000;
        const fresh = queryOne<{ persona_id: string | null; created_at: string | null }>(
          `SELECT persona_id, created_at FROM tasks WHERE id = ?`,
          [task.id],
        );
        if (fresh?.persona_id) {
          triad = checkTriad({
            description: task.description,
            sop_id: task.sop_id,
            persona_id: fresh.persona_id,
          });
        } else if (
          fresh?.created_at &&
          Date.now() - new Date(fresh.created_at).getTime() < graceMs
        ) {
          console.log(
            `[${context}] autoDispatchTask: task ${taskId} persona still being selected — deferring (not a hold)`,
          );
          return { status: 'held', reason: 'dispatch_precondition' };
        }
      }

      if (triad.missing.length > 0) {
        const missingLabel = triadMissingPillText(triad.missing as TriadMissingKey[]);
        const holdMsg =
          `[triad_gate_hold] Task "${task.title}" (${task.id}) held from auto-dispatch — ` +
          `${missingLabel}. The advancer will not claim a ` +
          `Triad-incomplete card — same gate the UI PATCH enforces. Complete grooming to release.`;

        // TRIAD-PARK (dedupe): the hold itself is unchanged, but it no longer
        // re-announces itself on every sweep tick. One line per card per
        // TRIAD_HOLD_LOG_INTERVAL_SECONDS is enough to keep the hold queryable
        // without burying every other error in the operator's log.
        let shouldLog = true;
        try {
          const lastHold = queryOne<{ created_at: string }>(
            `SELECT created_at FROM events WHERE task_id = ? AND type = 'triad_gate_hold'
              ORDER BY created_at DESC LIMIT 1`,
            [task.id],
          );
          if (lastHold?.created_at) {
            const ageSeconds = (Date.now() - new Date(lastHold.created_at).getTime()) / 1000;
            shouldLog = ageSeconds >= TRIAD_HOLD_LOG_INTERVAL_SECONDS;
          }
        } catch {
          /* dedupe is an optimisation — a read failure must still log the hold */
        }

        if (shouldLog) {
          console.warn(`[${context}] autoDispatchTask: ${holdMsg}`);
          try {
            run(
              `INSERT INTO events (id, type, task_id, message, created_at) VALUES (?, ?, ?, ?, ?)`,
              [uuidv4(), 'triad_gate_hold', task.id, holdMsg, new Date().toISOString()],
            );
          } catch {
            /* audit best-effort — never block the hold on the write itself */
          }
        }

        // TRIAD-PARK: record the failed advance attempt. Previously this branch
        // returned here, which meant a Triad-incomplete card was held WITHOUT
        // any accounting — no attempt counter, no backoff, no cap — so all three
        // sweeps re-selected and re-held it every ~2 minutes indefinitely. It is
        // the same anti-furnace machinery the gateway-down path below already
        // uses; this class simply parks after far fewer attempts because no
        // retry can supply a missing SOP. Audience is SYSTEM (operator), so the
        // block routes through notifySystem() and NEVER reaches the requester's
        // own channel — the trust engine only messages a requester for
        // block_audience='OWNER' (jobs/trust-engine.ts CANDIDATE_SQL).
        recordDispatchFailure(task.id, agent.id, {
          reason: 'triad_incomplete',
          audience: 'SYSTEM',
          needs:
            `This card is still getting ready — ${missingLabel}. ` +
            `It starts on its own once that is in place, and it retries until then.`,
          context,
          maxAttempts: TRIAD_HOLD_MAX_ATTEMPTS,
          // E6(d): a card being groomed is "Getting ready", never a red Blocked.
          // The procedure may be mid-authoring, in which case the fix is already
          // running and a permanent stop would sit on the client's board for
          // work that was about to start by itself.
          holdNotBlock: isAuthoringInFlight(task.id),
        });
        return { status: 'held', reason: 'dispatch_precondition' }; // NOT claimable — held, loudly, never silently skipped
      }
    }

    // ── OpenClaw connection ─────────────────────────────────────────────────
    const client = getOpenClawClient();
    if (!client.isConnected()) {
      try {
        await client.connect();
      } catch (connectErr) {
        // W8.5: gateway down is NO LONGER a silent return. Record the failed
        // attempt (visible event), back off, and block+report once the cap is hit
        // so the owner/operator sees a stuck task instead of an invisible re-loop.
        console.error(
          `[${context}] autoDispatchTask: OpenClaw connect failed for task ${taskId}:`,
          connectErr,
        );
        recordDispatchFailure(task.id, agent.id, {
          reason: 'gateway_down',
          audience: 'SYSTEM',
          needs:
            'OpenClaw gateway unreachable at dispatch. Restore the gateway to release this task ' +
            '(it retries with backoff and stays visible until then).',
          context,
        });
        return { status: 'held', reason: 'dispatch_precondition' };
      }
    }

    const { refreshPersonaDecisionIfNeeded } = await import('@/lib/tasks');
    await refreshPersonaDecisionIfNeeded(task.id);
    const refreshedTask=queryOne<Task>('SELECT * FROM tasks WHERE id=?',[task.id]);
    const stableFields=['assigned_agent_id','workspace_id','department','assignment_version','status','source','killed_at','archived_at'];
    if(!refreshedTask || stableFields.some(key=>(refreshedTask as unknown as Record<string,unknown>)[key] !== (task as unknown as Record<string,unknown>)[key])) { return {status:'held',reason:'assignment_or_state_changed'}; }
    Object.assign(task,refreshedTask);
    const personaSendSnapshot=capturePersonaSnapshot(task.id);
    // Session identity is prepared without a DB write. Attribution and capacity
    // are committed together only after every asynchronous preflight completes.
    const executionId = uuidv4();
    const openclawSessionId = executionSessionId(agent.id, executionId);
    const session = { openclaw_session_id: openclawSessionId };


    // ── Intelligence resolution ─────────────────────────────────────────────
    console.log(`[dispatch-checkpoint] intelligence-resolution-start task=${task.id}`);
    const settings = resolveAndLog(task.id, agent.id, task.workspace_id);
    const specialistType = resolveSpecialistType(agent);
    console.log(`[dispatch-checkpoint] intelligence-resolution-done task=${task.id}`);

    // ── SYNCHRONOUS PERSONA DISPATCH GATE (F3.1 / F4.1 — heal, not stall) ────
    // resolveAndLog reads tasks.persona_id first (Hop 10), so a pinned persona is
    // ALREADY delivered. But if the task reached dispatch naked (a create-time
    // selection that silently failed / a pre-existing backlog card), settings.persona
    // resolves to the 'auto' self-select sentinel. Rather than tell the doer to
    // self-select (the F3.6 bug), we HEAL the task here: apply the deterministic
    // fallback chain, pin it, and deliver THAT persona. Never HOLD a task for a
    // persona — the fallback makes NULL impossible (availability > purity). Dynamic
    // import avoids the tasks<->task-dispatcher static cycle.
    if (settings.persona === 'auto') {
      console.log(`[dispatch-checkpoint] persona-heal-gate-start task=${task.id}`);
      try {
        const { ensurePersonaForDispatch } = await importWithTimeout(() => import('@/lib/tasks'), 'persona-heal-gate:@/lib/tasks');
        const healDept =
          canonicalDeptSlug(task.department || task.workspace_id || '') || 'general';
        const healed = ensurePersonaForDispatch(task.id, healDept);
        settings.persona = healed.persona_name;
        settings.personaMode = healed.persona_mode;
        console.warn(
          `[${context}] persona dispatch gate: task ${task.id} was naked — ` +
            `delivering ${healed.healed ? 'healed' : 'pinned'} persona "${healed.persona_name}".`,
        );
      } catch (healErr) {
        // Never block dispatch on the heal — a matched persona is preferred, but an
        // unhealed 'auto' still ships (degraded) rather than stalling the board.
        console.error(`[${context}] persona dispatch gate failed for task ${task.id}:`, healErr);
      }
      console.log(`[dispatch-checkpoint] persona-heal-gate-done task=${task.id}`);
    }

    // ── AUDIENCE-CONFIRM GATE (persona-blend — BEFORE the write step) ────────
    // A content task whose persona bundle requires audience confirmation must NOT
    // be written/dispatched until the operator confirms the audience. Held tasks
    // are quietly deferred (short poll window, NOT counted toward the anti-furnace
    // block cap) and the operator is surfaced ONCE. NEVER-NAKED: past the deadline
    // we flip to house-voice governance and proceed. Non-content tasks (no bundle)
    // skip this entirely (no regression). Dynamic import avoids the
    // tasks<->task-dispatcher static import cycle (same pattern as the heal gate).
    console.log(`[dispatch-checkpoint] audience-confirm-gate-start task=${task.id}`);
    try {
      const {
        evaluateAudienceConfirmGate, holdForAudienceConfirm, markAudienceDeadlineFallback,
        isHardHoldConfirmDepartment, blockForOwnerConfirm,
      } = await importWithTimeout(() => import('@/lib/tasks'), 'audience-confirm-gate:@/lib/tasks');
      let gate = evaluateAudienceConfirmGate(task.id);
      if (gate.hold) {
        // Answer "who will read this?" without asking when the task names its
        // recipient or the owner has a main audience on file. Same confirm path
        // as the board's Answer button; no client message.
        const { autoAnswerAudienceIfPossible } = await import('@/lib/tasks');
        const auto = await autoAnswerAudienceIfPossible(task.id, agent.id, gate);
        if (auto.answered) {
          console.log(`[${context}] autoDispatchTask: task ${taskId} audience auto-answered "${auto.label}" (${auto.source})`);
          gate = evaluateAudienceConfirmGate(task.id);
          // Answered but the voice refresh is still landing: retry next sweep, never ask the owner.
          if (gate.hold) return { status: 'held', reason: 'dispatch_precondition' };
        }
      }
      if (gate.hold) {
        holdForAudienceConfirm(task.id, agent.id, gate);
        console.log(
          `[${context}] autoDispatchTask: task ${taskId} HELD for audience confirmation — write gated`,
        );
        return { status: 'held', reason: 'dispatch_precondition' }; // write step gated — task stays claimable until confirmed/deadline
      }
      if (gate.state === 'deadline_fallback') {
        const dept = canonicalDeptSlug(task.department || task.workspace_id || '') || 'general';
        // E6(a) / D2 — the deadline answer is the RECOMMENDATION, not a block.
        // Nobody answered "who will read this?", the question already carried a
        // plain recommendation, so the work goes ahead for that audience, the
        // client hears it ONCE, and the answer stays correctable. This runs
        // BEFORE the hard-hold branch: a red Blocked card for an unanswered
        // question was never the client's problem, in any department.
        const { applyRecommendedAudienceAtDeadline } = await import('@/lib/tasks');
        const applied = await applyRecommendedAudienceAtDeadline(task.id, gate);
        if (applied && evaluateAudienceConfirmGate(task.id).hold) {
          // The confirm landed but the voice refresh is still running: retry
          // next sweep. Never fall through to the hard-hold below on a race.
          return { status: 'held', reason: 'dispatch_precondition' };
        }
        if (!applied && isHardHoldConfirmDepartment(dept)) {
          // Nothing could be recommended at all (no named reader, no gate
          // label, no fallback). A card we cannot even guess for is a genuine
          // owner decision, so the documented hard-hold still applies.
          blockForOwnerConfirm(task.id, dept, gate);
          console.warn(
            `[${context}] autoDispatchTask: task ${taskId} audience unconfirmed past deadline in ` +
              `hard-hold department "${dept}" with no recommendation available — BLOCKED for owner`,
          );
          return { status: 'held', reason: 'dispatch_precondition' }; // write step gated — never dispatched under house voice
        }
        if (!applied) {
          // NEVER-NAKED: unconfirmed past the deadline → dispatch under house-voice
          // governance only (buildPersonaBlock's fallback governs; the blend
          // directive's guardrail still renders). Audience is NOT fabricated.
          // Fail-safe: best-guess the audience from client knowledge first; only
          // when both tiers fail do we release on the neutral house voice.
          const { bestGuessAudienceForTask } = await import('@/lib/audience-best-guess');
          const guess = await bestGuessAudienceForTask(task.id, agent.id).catch(() => null);
          if (guess) {
            console.log(`[${context}] autoDispatchTask: task ${taskId} audience best-guessed "${guess.label}" (${guess.tier})`);
            if (evaluateAudienceConfirmGate(task.id).hold) return { status: 'held', reason: 'dispatch_precondition' };
          } else {
            markAudienceDeadlineFallback(task.id);
            console.warn(
              `[${context}] autoDispatchTask: task ${taskId} audience unconfirmed past deadline — ` +
                `dispatching under house-voice governance only`,
            );
          }
        }
      }
    } catch (gateErr) {
      // Never block dispatch on the gate machinery itself (pre-090 DB, etc.).
      console.warn(
        `[${context}] audience-confirm gate non-fatal for task ${task.id}:`,
        (gateErr as Error).message,
      );
      return { status: 'held', reason: 'persona_governance_unavailable' };
    }
    console.log(`[dispatch-checkpoint] audience-confirm-gate-done task=${task.id}`);
    // ── End audience-confirm gate ────────────────────────────────────────────

    // ── AF-MODEL-SOVEREIGNTY gate ───────────────────────────────────────────
    // Block dispatch if resolved model is null, free default, forbidden, or
    // modality-wrong. Routes to needs_owner_input — never silently downgrades.
    const inventory = listModels();
    const required_modality = settings.required_modality ??
      detectModality(task.title, task.description);
    // P1-01: when the resolver degraded a would-be vision task to text (no active
    // vision model on the box), record the downgrade so the safety net is auditable
    // — dispatch then proceeds as a text attempt rather than blocking on a keyword.
    if (settings.modality_downgraded) {
      const dnNow = new Date().toISOString();
      const dnMsg =
        `[modality_downgraded] Task "${task.title}" (${task.id}) had no active vision model; ` +
        `degraded to a text attempt rather than blocking dispatch (P1-01 safety net).`;
      try {
        run(
          `INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, 'modality_downgraded', ?, ?, ?, ?)`,
          [uuidv4(), agent.id, task.id, dnMsg, dnNow],
        );
      } catch { /* pre-migration events table tolerant */ }
      console.warn(`[${context}] ${dnMsg}`);
    }
    const sovereigntyViolation: ModelSovereigntyViolation | null = checkModelSovereignty(
      settings.model,
      inventory,
      required_modality,
    );
    // E6(b) / D2 — no model fits: use the box's OWN configured fallback for this
    // kind of work when one exists, and only ask the owner when none does.
    // resolveSovereignDefault IS that configuration (SOVEREIGN_DEFAULT_MODEL env,
    // else the best sovereign model of the right modality already in the box's
    // inventory). The resolver above applies it only when every express source
    // declined; this covers the case where an express source named a model the
    // box cannot actually run. Never a free/forbidden model: the helper runs the
    // same sovereignty check before returning.
    if (sovereigntyViolation) {
      const configured = resolveSovereignDefault(inventory, required_modality);
      if (configured && !checkModelSovereignty(configured, inventory, required_modality)) {
        console.warn(
          `[${context}] autoDispatchTask: task ${task.id} model ${settings.model ?? 'null'} ` +
            `(${sovereigntyViolation.reason}) — using the box's configured fallback ${configured}`,
        );
        settings.model = configured;
        settings.modelSource = 'sovereign_default';
      }
    }
    const finalSovereigntyViolation: ModelSovereigntyViolation | null = sovereigntyViolation
      ? checkModelSovereignty(settings.model, inventory, required_modality)
      : null;
    if (finalSovereigntyViolation) {
      const blockMsg =
        `[af_model_sovereignty] Task "${task.title}" (${task.id}) BLOCKED — ` +
        `reason=${finalSovereigntyViolation.reason} model=${finalSovereigntyViolation.model_id ?? 'null'} ` +
        `modality=${finalSovereigntyViolation.required_modality ?? 'unknown'} ` +
        `agent=${agent.name}. Owner input required.`;
      console.warn(`[${context}] ${blockMsg}`);
      const now2 = new Date().toISOString();
      run(
        `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), task.id, agent.id, 'af_model_sovereignty_block', blockMsg,
          JSON.stringify(finalSovereigntyViolation), now2,
        ],
      );
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), 'af_model_sovereignty_block', agent.id, task.id, blockMsg, now2],
      );
      // P1-01: a model-sovereignty refusal is NON-TRANSIENT — no retry can cure a
      // missing sovereign/modality-fit model. The old ladder retried it 5× over
      // ~33 min and only alerted the owner at the cap (the silent-refusal defect).
      // It now BLOCKS + notifies the OWNER on attempt 1 (hardBlock). With the
      // sovereign-default (W8.5) + the P1-01 vision→text downgrade, this gate now
      // only trips on a genuine, un-downgradable modality gap (e.g. an
      // image/video/audio-generation task with no matching model).
      //
      // E6(b): this path is now reached ONLY when the box has no configured
      // fallback for this kind of work — the one case where a question is the
      // right answer. It is ONE question, opened in the question store, in the
      // same plain words the every-channel rule requires.
      recordDispatchFailure(task.id, agent.id, {
        reason: `model_sovereignty_${finalSovereigntyViolation.reason}`,
        audience: 'OWNER',
        needs:
          'No model on this box can run this kind of work, and no fallback is set for it. ' +
          'Pick a model in Settings → Models to release it.',
        context,
        hardBlock: true,
      });
      return { status: 'held', reason: 'dispatch_precondition' };
    }
    // ── End AF-MODEL-SOVEREIGNTY gate ──────────────────────────────────────

    console.log(
      `[${context}] autoDispatchTask: Task "${task.title}" (${task.id}) → "${agent.name}" | model=${settings.model} (${settings.modelSource}) | modality=${required_modality} | specialist=${specialistType}`,
    );

    // ── SOP resolution — library pull → canonical copy → authoring fast loop ──
    // U33 / C-02-b: the engine itself now lives in `resolveSopForTask()` (above)
    // so the GUARD 7 Triad gate can run it BEFORE deciding to hold. This call
    // site is KEPT AT ITS ORIGINAL POSITION and is what `TRIAD_ADVANCER_GATE=0`
    // executes: with the gate off this is the only invocation, and its behaviour
    // is the documented pre-U33 one (`persistFill` defaults to false, so a
    // library-pull hit is NOT written back to `tasks.sop_id`, exactly as before).
    //
    // With the gate ON, GUARD 7 has already resolved the SOP and patched the
    // in-memory row, so the helper's idempotence short-circuit ('already')
    // makes this a no-op — one dispatch never runs the engine twice.
    console.log(`[dispatch-checkpoint] sop-resolution-start task=${task.id}`);
    const sopResolution = await resolveSopForTask(task, agent, context, sopAuthoringLink);
    console.log(`[dispatch-checkpoint] sop-resolution-done task=${task.id} outcome=${sopResolution.outcome}`);
    if (sopResolution.outcome === 'authoring') {
      return { status: 'held', reason: 'dispatch_precondition' }; // HOLD: abort this dispatch; authorSOPForTask re-fires it.
    }
    const resolvedSopId = sopResolution.sopId;

    let sopBlock = '';
    let resolvedSopName: string | null = null; // W5.3: captured for START notification
    if (resolvedSopId) {
      const sop = queryOne<SOP>(
        `SELECT id, name, steps, success_criteria, department, role
         FROM sops WHERE id = ? AND deleted_at IS NULL`,
        [resolvedSopId],
      );
      if (sop) {
        resolvedSopName = sop.name;
        let parsedSteps: SOPStep[] = [];
        try {
          parsedSteps =
            typeof sop.steps === 'string'
              ? JSON.parse(sop.steps)
              : (sop.steps as unknown as SOPStep[]);
        } catch {
          parsedSteps = [];
        }
        const stepLines = parsedSteps.map((s, i) => {
          const checklistLines = s.checklist?.length
            ? '\n' + s.checklist.map((c) => `     - ${c}`).join('\n')
            : '';
          const criteria = s.success_criteria ? `\n     ✓ ${s.success_criteria}` : '';
          return `  ${i + 1}. **${s.name}**${checklistLines}${criteria}`;
        });
        sopBlock = `
**SOP: ${sop.name}** (id: ${sop.id})
${sop.success_criteria ? `**Success Criteria:** ${sop.success_criteria}\n` : ''}**Steps:**
${stepLines.join('\n')}
`;
      }
    }

    // ── F3.4: SOP-aware persona RESCORE at dispatch ─────────────────────────
    // Persona selection runs at task CREATION — before we know which SOP will
    // govern the work. If the SOP resolved at dispatch (canonical copy, the
    // getBestSOPForTask re-pull above, or an operator edit) differs from the one
    // the creation-time selection saw (`task.sop_id` at dispatch entry — most
    // commonly: selection saw NONE and an SOP was resolved here), re-run
    // selection WITH the SOP context so the persona actually DELIVERED reflects
    // the governing SOP + its curated `persona_hints`. Bounded (single-shot,
    // heuristic-mode timeout), fail-closed (never downgrades an existing
    // persona), and fully non-fatal — dispatch proceeds regardless. Persists a
    // queryable `persona_rescored_at_dispatch` event.
    // U33 / C-02-b: dispatch-ENTRY snapshot, NOT a live read — the GUARD 7 SOP
    // fill may have patched `task.sop_id` in-memory since (see the anchor above).
    const selectionSopId = selectionSopIdAtEntry; // SOP the creation-time selection consumed
    if (resolvedSopId && resolvedSopId !== selectionSopId) {
      console.log(`[dispatch-checkpoint] sop-rescore-start task=${task.id}`);
      try {
        // Dynamic import: tasks.ts already imports this module (autoDispatchTask),
        // so resolve the rescore helpers lazily to avoid a static import cycle —
        // same pattern as the task-lifecycle import below.
        const { rescorePersonaWithSOP, loadSopSelectorContextById } = await importWithTimeout(() => import('@/lib/tasks'), 'sop-rescore:@/lib/tasks');
        const sopContext = loadSopSelectorContextById(resolvedSopId);
        if (sopContext) {
          const deptForSelector =
            canonicalDeptSlug(task.department ?? task.workspace_id ?? '') || 'general';
          const rescoreDescription =
            `${task.title}${task.description ? `. ${task.description}` : ''}`.trim();
          const rescored = await rescorePersonaWithSOP(
            task.id,
            rescoreDescription,
            deptForSelector,
            sopContext,
          );
          if(rescored.failed) return {status:'held',reason:'persona_rescore_failed'};
          // Patch the in-memory row so buildPersonaBlock DELIVERS the rescored
          // persona in this same dispatch message (not just on the board).
          task.persona_id = rescored.persona_id;
          task.persona_name = rescored.persona_name;
          task.persona_mode = rescored.persona_mode;
          // D9: a CHANGED rescore that invalidated a stale blend directive
          // (rescorePersonaWithSOP neutralized it — see invalidateStaleBlendOnRescore
          // in tasks.ts) returns the NEW mirror value here. Patch it onto the
          // in-memory row too — otherwise buildPersonaBlock below would still render
          // the STALE directive (computed against the OLD persona) riding on top of
          // the newly-rescored persona_id. `undefined` (no bundle existed) leaves
          // task.blend_directive untouched — unchanged pre-D9 behavior.
          if (rescored.blend_directive !== undefined) {
            task.blend_directive = rescored.blend_directive;
          }
          if (rescored.changed) {
            console.log(
              `[${context}] SOP-aware rescore: task ${task.id} persona → ${rescored.persona_id} ` +
              `(SOP ${resolvedSopId} differed from selection-time SOP ${selectionSopId ?? '(none)'})`,
            );
          }
        }
      } catch (rescoreErr) {
        console.warn(
          `[${context}] SOP-aware persona rescore failed (non-fatal):`,
          (rescoreErr as Error).message,
        );
      }
      console.log(`[dispatch-checkpoint] sop-rescore-done task=${task.id}`);
    }
    // ── End F3.4 rescore ────────────────────────────────────────────────────

    // ── W4.2: Full-context handoff — build ContextPack (never throws) ──────
    // Resolved SOP is available at this point (resolvedSopId + sop local).
    // We look it up again (or reuse the already-queried row) for the pack.
    let resolvedSopForPack: Parameters<typeof buildContextPack>[0]['sop'] | null = null;
    if (resolvedSopId) {
      try {
        resolvedSopForPack = queryOne<SOP & { references?: string | null; doc_index?: string | null }>(
          `SELECT id, name, department, role FROM sops WHERE id = ? AND deleted_at IS NULL`,
          [resolvedSopId],
        ) ?? null;
      } catch {
        /* non-fatal — pack degrades gracefully */
      }
    }
    // Layer A (departments-that-use-skills): match installed SKILL.md files to
    // the task and hand the top-3 to the doer. Async (embeddings) so it runs
    // BEFORE the synchronous pack builder; never throws (degrades to []).
    // Unit 3.2: pass agentId so the matcher intersects the filesystem search
    // with the assigned agent's agent_skills bindings (migration 122).
    console.log(`[dispatch-checkpoint] skill-match-start task=${task.id}`);
    let matchedSkills: MatchedSkill[] = [];
    try {
      matchedSkills = await matchSkillsForTask({
        title: task.title,
        description: task.description,
        department: task.department,
      }, { agentId: agent.id });
    } catch {
      matchedSkills = [];
    }
    console.log(`[dispatch-checkpoint] skill-match-done task=${task.id} matched=${matchedSkills.length}`);

    // ── Unit 3.6(b) — PUSH-DISPATCH ASSERTION: a PODCAST task MUST resolve
    // Skill 58 (podcast-production-engine) before dispatch. A podcast task that
    // reaches this point with NO Skill 58 match means the skill files are not
    // installed on this box (or the engine is not wired into the CC skill
    // search roots). Dispatching a skill-less session is exactly the
    // phantom-agent failure mode (a tool-less isolated sub-session improvising
    // the work). HOLD with `podcast_skill_not_resolvable` instead of pushing.
    // The capability-manifest check (GUARD 8) already refused when the processor
    // is not activated; this is the SECOND gate that catches a box where the
    // skill tree itself is absent/not searchable even though activation reports
    // green — both must pass before a podcast session is pushed.
    const podcastDept = isPodcastTask(task.department ?? task.workspace_id);
    if (podcastDept) {
      // Skill 58 is the engine that MUST govern a podcast task. A match is any
      // matched skill whose name, slug, or directory key is the podcast engine
      // (frontmatter `name: podcast-production-engine`, dir `58-podcast-*`, or
      // location containing `58-podcast-production-engine`).
      const skill58Match = matchedSkills.find((s) => {
        const hay = `${s.name} ${s.location}`.toLowerCase();
        return (
          s.name.toLowerCase().includes(PODCAST_SKILL_SLUG) ||
          hay.includes('58-podcast-production-engine') ||
          hay.includes('58-podcast')
        );
      });
      if (!skill58Match) {
        const skillHoldMsg =
          `[podcast_skill_not_resolvable] Task "${task.title}" (${task.id}) is a podcast task ` +
          `but matchSkillsForTask resolved NO Skill 58 (podcast-production-engine) match on this ` +
          `box (matched ${matchedSkills.length} non-58 skills) — the skill files are not ` +
          `installed/searchable in the CC skill roots. Dispatching a skill-less podcast session ` +
          `is refused (phantom-agent risk). Install the 58-podcast-production-engine skill tree ` +
          `and re-run SOP-PODCAST-07.`;
        console.error(`[${context}] ${skillHoldMsg}`);
        const nowSkill = new Date().toISOString();
        try {
          run(
            `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              uuidv4(), task.id, agent.id, 'routed_but_not_dispatched', skillHoldMsg,
              JSON.stringify({
                workspace_id: task.workspace_id ?? null,
                role: agent.role ?? null,
                reason: 'podcast_skill_not_resolvable',
                matched_skill_count: matchedSkills.length,
                skill58_resolved: false,
              }),
              nowSkill,
            ],
          );
        } catch { /* pre-migration tolerant */ }
        try {
          run(
            `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [uuidv4(), 'routed_but_not_dispatched', agent.id, task.id, skillHoldMsg, nowSkill],
          );
        } catch { /* pre-migration tolerant */ }
        try {
          // SYSTEM audience — operator/rescue channel only (MOVE-IN-SILENCE).
          notifySystem(skillHoldMsg, { agent: context, action: 'escalate' });
        } catch { /* notify best-effort */ }
        recordDispatchFailure(task.id, agent.id, {
          reason: 'podcast_skill_not_resolvable',
          audience: 'SYSTEM',
          needs:
            'Skill 58 (podcast-production-engine) did not resolve for a podcast task. ' +
            'Install the skill tree on this box and re-run SOP-PODCAST-07.',
          context,
          hardBlock: true,
        });
        return { status: 'held', reason: 'dispatch_precondition' }; // HOLD: never dispatch a skill-less podcast session
      }
    }
    // ── End Unit 3.6(b) assertion ───────────────────────────────────────────

    const contextPack = (() => {
      try {
        // FIX 56 (W4.1) — surface the CEO-attached context_refs into the pack.
        // createTaskCore folds the pointers onto the card as a "Context refs:"
        // provenance line (the description is the only channel that survives to
        // dispatch), so recover them here and hand them to buildContextPack's
        // W4.1 input — without this, ingest's doc claim "carried into the
        // dispatch ContextPack" was false and the pointers never rode the
        // handoff as doc_pointers.
        const descForRefs = task.description ?? '';
        const ctxRefsLine = descForRefs
          .split('\n')
          .find((l) => l.startsWith('Context refs:'));
        const contextRefs = ctxRefsLine
          ? ctxRefsLine
              .slice('Context refs:'.length)
              .split(',')
              .map((r) => r.trim())
              .filter(Boolean)
          : undefined;
        return buildContextPack({
          contextRefs,
          task: {
            id: task.id,
            title: task.title,
            description: task.description,
            department: task.department,
            workspace_id: task.workspace_id,
          },
          agent: {
            id: agent.id,
            name: agent.name,
            role: agent.role ?? undefined,
            agents_md: (agent as Agent & { agents_md?: string }).agents_md,
            tools_md: (agent as Agent & { tools_md?: string }).tools_md,
            memory_md: (agent as Agent & { memory_md?: string }).memory_md,
            workspace_id: agent.workspace_id,
          },
          specialistType,
          sop: resolvedSopForPack,
          matchedSkills,
        });
      } catch {
        return null;
      }
    })();

    // ── Build task message (identical spec to dispatch/route.ts) ───────────
    const priorityEmoji =
      ({ low: '🔵', medium: '⚪', high: '🟡', critical: '🔴' } as Record<string, string>)[
        task.priority
      ] ?? '⚪';

    // ── Artifact save path (duck-fix) ──────────────────────────────────────
    // §3 Artifact Contract: artifacts live at <PROJECTS_PATH>/artifacts/<task-id>/
    // The specialist is TOLD the exact directory via ARTIFACT_DIR in the dispatch
    // message — it never chooses its own path.  ensureArtifactDir() creates the
    // directory at dispatch time so the specialist can write immediately.
    const missionControlUrl = getMissionControlUrl();
    const { artifactDir: taskArtifactDir, messageFragment: artifactFragment } =
      artifactDispatchPayload(task.id);

    // DEP-5 / F3.7 — when the task was decomposed into a multi-persona plan,
    // deliver a PERSONA PLAN block (one Section-4 pointer per non-mechanical
    // sub-task, buildPersonaBlock ×N) IN ADDITION to the primary persona block.
    // Single-persona tasks (0/1 plan rows) render only the primary block —
    // buildPersonaPlanBlock returns '' so there is no regression.
    const personaSection = renderDispatchPersonaSection(task, settings, loadSubtaskPersonas(task.id));

    const taskMessage = `${priorityEmoji} **NEW TASK ASSIGNED**

**Title:** ${task.title}
${task.description ? `**Description:** ${task.description}\n` : ''}
**Priority:** ${task.priority.toUpperCase()}
${task.due_date ? `**Due:** ${task.due_date}\n` : ''}
**Task ID:** ${task.id}
${catchAllExecution ? `**Execution assignment:** [catch-all]\n**Assigned agent:** ${agent.id}\n**Company ID:** ${catchAllWorkspace!.company_id}\n**Workspace ID:** ${task.workspace_id}\nCommand Center has assigned this existing task to you (${agent.id}) for execution. General Task or CEO owns the deliverable when the requested department is unavailable. Execute the work now using the supplied SOP, persona, and permitted tools. Do not re-ingest, create a duplicate card, or wait for department correction. Any necessary delegation must retain this task and execution identity; you remain responsible for the result.\n` : ''}
${sopBlock ? `${sopBlock}` : ''}**Agent Model:** ${settings.model}
${personaSection}
**Specialist Type:** ${specialistType}
${renderOwnerMessagesSection(task.id)}${artifactFragment}${contextPack ? renderContextPackSection(contextPack) : ''}
${renderWriteBackInstructions(missionControlUrl, task.id, 'artifact', `${taskArtifactDir}/filename.png`, executionId)}

When complete, reply with these four lines (a one-line reply is still accepted):
\`TASK_COMPLETE: <one sentence: what was done>\`
\`WHERE: <the file, link or place the owner can find it>\`
\`NEEDS OWNER: none | <one plain question, with the recommended answer>\`
\`NEXT: none | <one suggested next step for the company>\`

If you need help or clarification, ask the orchestrator.`;

    // ── chat.send (same contract as dispatch/route.ts) ──────────────────────
    // FIX 1: resolve the specialist's actual OpenClaw runtime key instead of
    // always targeting agent:main (the CEO/Stefanie orchestrator, whose prompt
    // forbids building and re-ingests the task, causing infinite loops).
    //
    // Mapping logic:
    //   1. If agent.workspace_id matches a known ~/.openclaw/agents/<slug>
    //      directory we derive the runtime slug from the workspace slug and use
    //      agent:<slug>:<openclaw_session_id>.
    //   2. Explicit same-installation runtime bindings may resolve main for an
    //      authorized CEO execution. Missing runtimes never infer main.
    console.log(`[dispatch-checkpoint] session-key-resolve-start task=${task.id}`);
    const sessionKey = resolveSpecialistSessionKey(agent, session.openclaw_session_id, task.workspace_id, context, catchAllExecution && Boolean(agent.is_master));
    console.log(`[dispatch-checkpoint] session-key-resolve-done task=${task.id} resolved=${Boolean(sessionKey)}`);

    // ── RESOLVER-DISPATCH gate (Gap E) ─────────────────────────────────────
    // No per-department OpenClaw runtime → do NOT silently dispatch to
    // agent:main (the CEO orchestrator), which re-ingests the task into the
    // loop-gate and builds nothing. Instead HOLD the task in backlog and emit a
    // loud, queryable 'routed_but_not_dispatched' signal so the misroute is
    // visible (pairs with the wiring-gate assertion). Same hold pattern as the
    // AF-MODEL-SOVEREIGNTY block above: no status change, durable events.
    if (!sessionKey) {
      const holdMsg =
        `[routed_but_not_dispatched] Task "${task.title}" (${task.id}) routed to "${agent.name}" ` +
        `but NO per-department OpenClaw runtime exists (~/.openclaw/agents/<dept-slug>/ missing; ` +
        `workspace_id=${task.workspace_id ?? 'none'}, role=${agent.role ?? 'none'}). ` +
        `Dispatch HELD to avoid the agent:main re-ingest loop. Wire the department runtime to release.`;
      console.error(`[${context}] ${holdMsg}`);
      const nowHold = new Date().toISOString();
      run(
        `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), task.id, agent.id, 'routed_but_not_dispatched', holdMsg,
          JSON.stringify({
            workspace_id: task.workspace_id ?? null,
            role: agent.role ?? null,
            reason: 'no_specialist_runtime',
          }),
          nowHold,
        ],
      );
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), 'routed_but_not_dispatched', agent.id, task.id, holdMsg, nowHold],
      );
      // Unit 3.6(a) — PUSH-DISPATCH HARDENING: fire a SYSTEM report IMMEDIATELY
      // when the push HELDs with no_specialist_runtime, so a task that routing
      // already assigned but that cannot reach a runtime is surfaced to the
      // operator/rescue channel on attempt 1 — never silent until the cap. The
      // holdMsg above names the exact runtime dir to wire; the report rides the
      // SYSTEM audience (MOVE-IN-SILENCE: never the client's Telegram).
      try {
        notifySystem(holdMsg, { agent: context, action: 'escalate' });
      } catch { /* notify best-effort */ }
      // W8.2: account for the failed advance + back off so the sweeps don't
      // re-select this un-wireable task every tick; block+report (SYSTEM — wire
      // the dept runtime) once the cap is hit instead of re-looping forever.
      // P1-01 / MR-34: a missing per-department runtime is NON-TRANSIENT — no retry
      // can materialize a runtime directory. The old ladder retried it
      // MAX_DISPATCH_ATTEMPTS× over ~33 min before blocking, leaving the card
      // stalled in the backlog with only a small dispatch_hold chip that the
      // operator can easily miss. Block + report on attempt 1 (hardBlock).
      if (catchAllExecution) {
        run(`UPDATE tasks SET routing_next_action=?, next_dispatch_eligible_at=? WHERE id=? AND assigned_agent_id=?`,
          ['Automatic General/CEO runtime reassessment pending', new Date(Date.now() + 30_000).toISOString(), task.id, agent.id]);
        return { status: 'held', reason: 'catch_all_runtime_unavailable' };
      }
      recordDispatchFailure(task.id, agent.id, {
        reason: 'no_specialist_runtime',
        audience: 'SYSTEM',
        needs: `No OpenClaw runtime for "${agent.name}". Wire ~/.openclaw/agents/<dept-slug>/ to release this department.`,
        context,
        hardBlock: true,
      });
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // ── FAIL-LOUD write-back auth guard (PREVENTION, src/lib/mc-auth.ts) ──────
    // Mirror of the dispatch/route.ts guard. Before the CAS below flips this
    // task to in_progress, verify a dispatched agent can AUTHENTICATE its
    // write-backs. MC_API_TOKEN unset on a box that rejects external POST/PATCH
    // (src/middleware.ts Gate B) → the agent finishes but every write-back 401s
    // and the card freezes in_progress until the stuck sweep blocks it (the
    // carded-but-trapped defect). HOLD + SYSTEM report NOW instead of claiming
    // and dispatching work that cannot report back. Dev insecure-open passes.
    console.log(`[dispatch-checkpoint] write-auth-check-start task=${task.id}`);
    const writeAuth = checkTaskWriteAuth();
    console.log(`[dispatch-checkpoint] write-auth-check-done task=${task.id} ok=${writeAuth.ok}`);
    if (!writeAuth.ok) {
      console.error(`[${context}] autoDispatchTask: HELD task ${task.id} — task-API write-back auth not provisioned: ${writeAuth.reason}`);
      const nowAuth = new Date().toISOString();
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), 'routed_but_not_dispatched', agent.id, task.id, `[mc_api_token_unset] ${writeAuth.reason}`, nowAuth],
      );
      recordDispatchFailure(task.id, agent.id, {
        reason: 'mc_api_token_unset',
        audience: 'SYSTEM',
        needs: writeAuth.reason,
        context,
      });
      return { status: 'held', reason: 'dispatch_precondition' };
    }

    // ── DISP-02: atomic CLAIM before send (close the SELECT→send TOCTOU) ────
    // Two concurrent advancers (overlapping sweeps + the create-time
    // auto-dispatch) can both pass the load-time GUARD 3 status check and reach
    // here, then each fire chat.send → double invocation. Claim the card with a
    // compare-and-swap that only matches a still-claimable status; if we don't
    // win the swap (changes !== 1) another advancer already claimed it — return
    // WITHOUT sending. Pairs with the stable idempotencyKey (DISP-01) so even a
    // same-instant collision the CAS didn't serialize is collapsed at the gateway.
    // U99-RAW-STATUS-WRITER: multi-status CAS claim (the WHERE IN clause
    // matches any of 5 legal from-statuses in one atomic UPDATE — a shape
    // transition()'s single expectedFrom can't express); audited immediately
    // below via recordStatusEvent (DISP-10 / DATA-07 — closes the CROSS-LANE
    // note this same function used to carry).
    const { checkPersonaDispatchReady } = await import('@/lib/tasks');
    const personaReady = checkPersonaDispatchReady(task.id);
    if (!personaReady.ready) {
      // NEVER SILENT (live stall 2026-09): this gate returned 'held' with no log
      // and no row. The sweep counts 'held' as "waiting", so a task whose persona
      // bundle never landed (persona_bundle_required) was re-held every tick
      // forever while the board stayed green. Say it out loud, once per reason
      // per PERSONA_HOLD_ACTIVITY_DEDUPE_HOURS, so the operator can see it.
      recordPersonaHoldActivity(task.id, agent.id, personaReady.reason, context);
      return { status: 'held', reason: personaReady.reason };
    }
    throwIfJobLeaseLost();
    // PROVIDER POOL: resolve the agent's OWN ordered model list before reserving
    // — primary first, then the fallbacks its runtime config declares. The
    // reservation is counted against the PRIMARY, which is the model the run
    // will actually attempt; the fallbacks are probed only so a refusal can say
    // where there is room. The config read is the synchronous half of the
    // FIX-15 resolver; the gateway half needs a live session, which does not
    // exist until after this claim. `agents.model` is the fallback only because
    // a box with no runtime entry still has to land in some pool.
    const modelChain = resolveRuntimeModelChainFromConfig(agent, task.workspace_id ?? undefined);
    const effectiveChain = modelChain.length ? modelChain : (agent.model ? [agent.model] : []);

    // RESOURCE-AWARE ROUTING: score that SAME chain on the two dimensions the
    // pool logic has no way to see — money and the card's deadline — plus this
    // box's own measured latency per provider. It does NOT reorder the chain
    // and it does not choose a provider: the reserve debits the PRIMARY, which
    // is the model the run will actually attempt, and the runtime reaches a
    // fallback only if that attempt fails. What the scorer produces is the
    // sentence the CARD carries and the `askWorthy` fact the ask gate reads —
    // so a queued card can say which subscription it is waiting on and what the
    // alternatives would cost, without any of that moving the accounting.
    // Best-effort throughout — scoring never blocks a dispatch.
    let routeDecision: RouteDecision | null = null;
    try {
      routeDecision = scoreRoute({
        agent,
        workspaceId: task.workspace_id,
        title: task.title,
        department: task.department,
        needBy: (task as { due_date?: string | null }).due_date ?? null,
        candidateModels: effectiveChain,
      });
    } catch (scoreErr) {
      console.warn(`[${context}] route scoring failed for task ${task.id}:`, (scoreErr as Error).message);
    }

    // ASK-AT-CAPACITY. Two separate owner-facing rules, in this order:
    //
    //   1. A standing `primary_only` answer. The owner has already said this
    //      card waits for its own primary subscription rather than overflowing,
    //      so while that primary is blocked the card defers instead of
    //      dispatching. Checked FIRST so an answered card is never re-asked.
    //   2. A NEW question, when the preferred model cannot serve the card AND
    //      something material is at stake (cost, time, the last of a balance, a
    //      deadline, or nothing available at all). The hold is a DEFERRAL: no
    //      answer inside the window and the card dispatches on the
    //      recommendation, so silence never strands work.
    if (routeDecision?.preferred && isBlocked(routeDecision.preferred)) {
      const existingChoice = (task as { provider_choice?: string | null }).provider_choice ?? null;
      if (existingChoice === 'primary_only') {
        recordOwnerWaitsForPrimary(task.id, agent.id, routeDecision, context);
        return { status: 'held', reason: 'owner_waits_for_primary' };
      }
      try {
        const gate = evaluateAskGate({
          taskId: task.id,
          taskTitle: task.title,
          department: task.department,
          routeLane: (task as { route_lane?: string | null }).route_lane ?? null,
          existingChoice,
          decision: routeDecision,
        });
        if (gate.hold) {
          holdForProviderChoice(task.id, gate, sendProviderChoiceAsk);
          recordRoutingReason(task.id, gate.question ?? routeDecision.reason);
          return { status: 'held', reason: 'provider_choice_pending' };
        }
      } catch (askErr) {
        // An ask that cannot be evaluated must never block the work. Fall
        // through and dispatch exactly as a box without this gate would.
        console.warn(`[${context}] ask-at-capacity gate failed for task ${task.id}:`, (askErr as Error).message);
      }
    }

    // PLACEMENT. When the agent's own primary cannot take this run and the
    // scorer names a declared fallback that can, pin THAT model on this
    // execution's gateway session before reserving.
    //
    // `chat.send` has no `model` field, so this is the only hook that exists:
    // `sessions.create {key, model}` sets the session's modelOverride and the
    // run serves on it (verified live — see the contract note on
    // OpenClawClient.createSession). Pinning BEFORE the reserve is deliberate:
    // a refused override must never leave a debited slot behind, so nothing is
    // claimed until the placement is known to have taken.
    //
    // SOVEREIGNTY: only a model already in this agent's own declared chain is
    // ever pinned. A refusal is NEVER answered with a substitute — the run
    // falls back to the ordinary primary path, which queues the card with its
    // reason, exactly as a box without placement would.
    let placedModel: string | null = null;
    // `primary_only` is the owner saying this card waits for its own
    // subscription. It is handled above (the card never reaches here while the
    // primary is blocked), and re-read here so no later edit can turn an
    // owner's "wait" into a placement by accident.
    const ownerChoice = (task as { provider_choice?: string | null }).provider_choice ?? null;
    const wantPlacement =
      ownerChoice !== 'primary_only'
      && routeDecision?.preferred
      && isBlocked(routeDecision.preferred)
      && routeDecision.overflowTo
      && effectiveChain.includes(routeDecision.overflowTo.modelId)
        ? routeDecision.overflowTo.modelId
        : null;
    if (wantPlacement) {
      try {
        await client.createSession('mission-control', undefined, {
          key: sessionKey,
          model: wantPlacement,
        });
        placedModel = wantPlacement;
        console.log(`[${context}] PLACED task ${task.id} on ${wantPlacement} (${providerLabel(providerOf(wantPlacement))})`);
      } catch (placeErr) {
        // The commonest cause is the gateway's own allowlist
        // (agents.defaults.modelPolicy.allow), which REFUSES an id it does not
        // carry rather than silently swapping one in. Either way placement is
        // unavailable and the card queues on its primary.
        console.warn(
          `[${context}] placement refused for task ${task.id} on ${wantPlacement}: ${(placeErr as Error).message}`,
        );
        recordPlacementRefused(task.id, agent.id, wantPlacement, (placeErr as Error).message, context);
        coolRefusedPlacement(wantPlacement);
      }
    }

    const claim = reserveExecution(
      {...task,persona_snapshot:personaSendSnapshot,model_chain:effectiveChain,placed_model:placedModel},
      sessionKey, executionId,
    );
    if (!claim.execution) {
      // Every one of these is a QUEUE, not a fault: none spends a dispatch attempt.
      if (claim.reason === 'worker_at_capacity') {
        recordWorkerCapacityHold(task.id, agent.id, claim.running ?? 0, claim.limit ?? 1, context);
      } else if (claim.reason === 'provider_at_capacity') {
        recordProviderCapacityHold(task.id, agent.id, claim.summary ?? 'provider pool full', context);
      }
      // Say WHY on the card, in live numbers, so a queued card reads as a queue
      // with a cause instead of a card that looks stuck. Only for the capacity
      // refusals: the other reasons are state changes, not resource decisions,
      // and the scorer has nothing to say about them.
      if (routeDecision && (claim.reason === 'provider_at_capacity' || claim.reason === 'worker_at_capacity')) {
        recordRoutingReason(task.id, routeDecision.reason);
      }
      return { status: 'held', reason: claim.reason };
    }
    const execution = claim.execution;
    if (!beginExecutionSend(execution)) return { status: 'held', reason: 'claim_superseded', executionId };
    try {
      // A40: record the load contract (revision + required blueprint sections)
      // at the moment the work is handed over — the one moment it is known what
      // THIS execution was given. Before this call the capture had no
      // production caller, so load evidence could never exist on a real card.
      // Never fatal: a task without a persona bundle or a pre-migration box
      // returns a soft status, and a capture failure must not block a dispatch
      // (matching renderPersonaConformanceInstructions' own no-op posture).
      try {
        captureExecutionLoadEvidence(task.id, execution.id);
      } catch (loadCapErr) {
        console.warn(`[task-dispatcher] load-evidence capture skipped for ${task.id}/${execution.id}:`, (loadCapErr as Error).message);
      }
      const response = await client.call('chat.send', {
        sessionKey,
        message: `${taskMessage}\n\n${renderPersonaConformanceInstructions(task.id, executionId, agent.id, missionControlUrl)}\n\n**Execution ID:** ${execution.id}\nFor task completion, include execution_id: "${execution.id}" in the completion webhook JSON.`,
        idempotencyKey: execution.idempotency_key,
        // [RUN-BUDGET-FIX 2026-09-15] Deliberately NO timeoutMs here.
        // The gateway reads chat.send timeoutMs as the WHOLE AGENT RUN budget,
        // not as an acknowledgement bound: chat-send-handler resolves
        // resolveAgentTimeoutMs({ cfg, overrideMs: p.timeoutMs }) and feeds it into
        // resolveChatRunExpiresAtMs, whose hard floor is 120 s. Passing 30000 gave
        // 30s + 60s grace = 90 s, under that floor, so every dispatched run was
        // killed at ~120-180 s. Omitting the field falls back to
        // agents.defaults.timeoutSeconds (3600 = 1 h), the intended budget.
        // The RPC envelope still uses the gateway default (30 s) -- unchanged.
      });
      recordExecutionAcceptance(execution, response);
      acknowledgedExecution = execution;
      // B20 — bind the ACCEPTED dispatch to its ACTUAL gateway run. Written
      // after the acceptance is durably recorded, from trusted server state
      // only (never from the agent's message or tool params).
      recordDispatchRunBinding({
        taskId: task.id,
        executionId: execution.id,
        agentId: agent.id,
        sessionKey,
        acceptedRunId: gatewayRunIdFromResult(response),
      });
    } catch (sendErr) {
      // A transport failure may follow remote acceptance. Never roll back the
      // task or mint a fresh key based solely on a missing acknowledgement.
      // The error travels so a 429 can shut the pool instead of the next card
      // walking into the same refusal.
      recordExecutionUnknown(execution, undefined, sendErr);
      // B20 — NO binding for an uncertain send: no acknowledgement means no
      // acceptance, and the frozen SPEC S6 table records accepted source runs
      // only. A row here would resolve a trusted taskId for unproven work and
      // would suppress the reconciliation retry this path deliberately allows.
      console.error(`[${context}] chat.send acknowledgement unknown for ${task.id}:`, sendErr);
      return { status: 'unknown', reason: 'send_acceptance_unknown', executionId };
    }

    // ── Post-claim bookkeeping (status already advanced by the DISP-02 CAS) ──
    // The DISP-02 CAS above ALREADY advanced the card to in_progress atomically,
    // so we do NOT re-run transition(→in_progress) here: with status already
    // in_progress, transition() takes its idempotent from===to branch (no audit
    // row, no broadcast) — and force-setting in_progress could REGRESS a task a
    // fast agent has meanwhile moved to review. Instead pin the resolved model_id
    // and broadcast the CURRENT row so the board reflects live state.
    //
    // FIX-15 (Error 7 / R7 — model skew): pin the ACTUAL runtime model, not the
    // CC "intended" resolution. The gateway has no per-dispatch model override
    // (chat.send rejects `model`), so the agent runs on its own openclaw.json
    // agent config. Resolve that runtime model and write IT to tasks.model_id;
    // when it diverges from the intended model, emit a `model_skew_detected`
    // event row (the FIX-15 QC gate reads it). Best effort — never throws.
    //
    // CROSS-LANE NOTE (DISP-10 / DATA-07, U99 — Raw-writer convergence):
    // resolved. The CAS claim above is a raw status write (a multi-status IN
    // clause transition() cannot express as a single expectedFrom), but it is
    // now audited via recordStatusEvent immediately after the claim succeeds,
    // so task_events is complete for this path too. The dispatch is also
    // recorded via the 'task_dispatched' events row + task_activities below.
    const runtimeResolved: RuntimeModelResolution = await resolveAgentRuntimeModel(
      agent,
      task.workspace_id,
      session.openclaw_session_id,
    );
    const intendedModel = settings.model || null;
    const runtimeModel = runtimeResolved.model_id || intendedModel;

    // PLACEMENT READBACK. The resolver above already asks the gateway what this
    // session is actually running — no second call. If a model was pinned, that
    // answer is the evidence: 1 when the gateway agrees, 0 when it reports
    // something else, and left NULL when it could not be asked at all. A
    // placement nobody confirmed is not evidence, and a 0 is the signal that a
    // pool was debited for a run that went somewhere else.
    if (placedModel) {
      const confirmed = runtimeResolved.model_id ? (modelsMatch(placedModel, runtimeResolved.model_id) ? 1 : 0) : null;
      try {
        run('UPDATE task_executions SET placement_confirmed=? WHERE id=?', [confirmed, execution.id]);
      } catch { /* pre-157 box */ }
      if (confirmed === 0) {
        console.warn(
          `[${context}] PLACEMENT NOT CONFIRMED task ${task.id}: pinned="${placedModel}" gateway reports "${runtimeResolved.model_id}"`,
        );
      }
    }
    const skew = !!(intendedModel && runtimeModel && !modelsMatch(intendedModel, runtimeModel));
    if (skew) {
      console.warn(
        `[${context}] FIX-15 MODEL-SKEW task ${task.id}: intended="${intendedModel}" runtime="${runtimeModel}" ` +
          `(source=${runtimeResolved.source})`,
      );
    }
    recordModelSkewEvent({
      taskId: task.id,
      agentId: agent.id,
      intended: intendedModel,
      runtime: runtimeModel,
      skew,
      detail: {
        source: runtimeResolved.source,
        config_agent_id: runtimeResolved.configAgentId,
        config_primary: runtimeResolved.configPrimary,
        gateway_model: runtimeResolved.gatewayModel,
        model_source: settings.modelSource,
        auto_dispatch: true,
      },
    });
    if (runtimeModel) {
      run('UPDATE tasks SET model_id = ?, updated_at = ? WHERE id = ?', [runtimeModel, now, task.id]);
    }
    // Runtime beat the recorded intent: reconcile the paperwork so the record
    // itself says runtime won, instead of leaving a stale intended model behind
    // for the next dispatch to re-detect and re-alarm on.
    if (skew) {
      reconcileTaskModelRecord({
        taskId: task.id,
        agentId: agent.id,
        intended: intendedModel,
        runtime: runtimeModel,
        detail: {
          source: runtimeResolved.source,
          config_agent_id: runtimeResolved.configAgentId,
          model_source: settings.modelSource,
          auto_dispatch: true,
        },
      });
    }
    try {
      const updatedTask = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [task.id]);
      if (updatedTask) broadcast({ type: 'task_updated', payload: updatedTask });
    } catch { /* broadcast best-effort */ }

    // W8.2: task advanced — clear attempt-accounting so a future re-queue starts
    // from a clean slate (only CONSECUTIVE failures accumulate toward the cap).
    recordDispatchSuccess(task.id);

    // The routing explanation is written HERE, after every status write this
    // path makes. `tasks_routing_reconsider` (migration 133) erases
    // routing_reason on any update that also touches status, so a reason
    // written before the claim would be wiped by the claim itself.
    // The card names the model the run was PLACED on when one was pinned, so
    // the sentence an owner reads matches where the work actually went.
    if (routeDecision) {
      recordRoutingReason(
        task.id,
        placedModel
          ? `${routeDecision.preferred ? `${providerLabel(routeDecision.preferred.provider)} was full, so ` : ''}` +
            `this run was placed on ${placedModel} (${providerLabel(providerOf(placedModel))}), ` +
            `one of this agent's own declared models.`
          : routeDecision.reason,
      );
    }

    // W5.3 — START owner notification (spec §5): persona + dept + specialist + SOP + role.
    // All five values are in local scope at this point. Best-effort; gateway-routed; never throws.
    try {
      notifyOwnerStarted(task.id, {
        persona: settings.persona !== 'auto' ? settings.persona : null,
        department: task.department ?? null,
        specialist: agent.name,
        role: agent.role ?? null,
        sop: resolvedSopName,
      });
    } catch { /* non-fatal */ }

    // ── Agent status → working ──────────────────────────────────────────────
    run('UPDATE agents SET status = ?, updated_at = ? WHERE id = ?', ['working', now, agent.id]);

    // ── Audit events ────────────────────────────────────────────────────────
    // DISPATCH-LAG (2026-08-27): these rows used to be stamped with `now` — the
    // timestamp captured at the TOP of autoDispatchTask, before ~875 lines of
    // pre-claim work (SOP resolution, persona heal/rescore, audience gate, skill
    // matching, gateway connect). On a slow gateway that entry stamp is minutes
    // stale by the time the dispatch actually lands, so the audit trail LIED
    // about when the dispatch happened: task f4a2de9a showed `task_dispatched`
    // at 18:34:00.064Z and the in_progress flip at 18:42:58.787Z — an apparent
    // 9-minute "dispatched → working" lag, when in truth the CAS claim, the
    // chat.send and this row all happened within ~600ms at 18:42:58–59 and the
    // dispatched row merely carried a 9-minute-old stamp. It even ordered the
    // dispatch BEFORE the status flip that actually preceded it. Stamp these
    // rows when they are WRITTEN so latency read off the trail is real.
    // (`now` is deliberately left alone for the status/`updated_at` columns —
    // those feed sweep eligibility windows and are not this fix's business.)
    const dispatchedAt = new Date().toISOString();
    run(
      `INSERT INTO events (id, type, agent_id, task_id, message, created_at, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        'task_dispatched',
        agent.id,
        task.id,
        `[${context}] Task "${task.title}" auto-dispatched to ${agent.name}`,
        dispatchedAt,
        JSON.stringify({ execution_id: execution.id }),
      ],
    );

    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        task.id,
        agent.id,
        'status_changed',
        `[${context}] Task auto-dispatched to ${agent.name} — Agent is now working on this task`,
        dispatchedAt,
      ],
    );

    console.log(
      `[${context}] autoDispatchTask: Task "${task.title}" (${task.id}) → "${agent.name}" → in_progress ✓`,
    );
    return { status: 'acknowledged', reason: 'gateway_accepted', executionId };
  } catch (err) {
    // Fire-and-forget: NEVER throw — routing must succeed even if dispatch fails.
    const errMsg = (err as Error).message;
    console.error(`[${context}] autoDispatchTask: failed for task ${taskId}: ${errMsg}`);
    // TICKET 4a: this outer catch previously only console.error'd — any throw
    // (or a `.catch` firing after an importWithTimeout bound above) was
    // invisible outside the process log, with no DB-visible trace. Write a
    // queryable event using a DISTINCT type (`dispatch_pipeline_error`, not
    // `routed_but_not_dispatched` — that type already means something else,
    // a resolved-but-unroutable specialist) so this failure class is visible
    // and retryable via task_events/events instead of silently swallowed.
    // `task`/`agent` are not in scope here (block-scoped inside the try
    // above) so only `taskId`, always available as the function parameter,
    // is used.
    try {
      const nowErr = new Date().toISOString();
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [uuidv4(), 'dispatch_pipeline_error', null, taskId, `[${context}] ${errMsg}`, nowErr],
      );
      run(
        `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(), taskId, null, 'dispatch_pipeline_error', `[${context}] ${errMsg}`,
          JSON.stringify({ context, error: errMsg }), nowErr,
        ],
      );
    } catch (writeErr) {
      // Last resort: even the failure-visibility write failed (e.g. pre-migration
      // DB) — still never throw out of a fire-and-forget dispatch.
      console.error(`[${context}] autoDispatchTask: dispatch_pipeline_error write failed:`, writeErr);
    }

    // STRANDED-01: a lost lease is transient — account for it, back off, and
    // block + alert at the cap, instead of leaving the card unaccounted for in
    // its intake lane where no advancer will look at it again. See
    // PRE_DISPATCH_STATUSES above for why this is scoped to pre-dispatch lanes.
    try {
      if (isLostLeaseAbort(errMsg)) {
        const current = queryOne<{ status: string; assigned_agent_id: string | null }>(
          'SELECT status, assigned_agent_id FROM tasks WHERE id = ?',
          [taskId],
        );
        if (current && PRE_DISPATCH_STATUSES.has(current.status)) {
          recordDispatchFailure(taskId, current.assigned_agent_id, {
            reason: 'scheduler_lease_lost',
            audience: 'SYSTEM',
            needs:
              'The scheduler tick lost its lease mid-dispatch (a transient infrastructure failure: the sweep ' +
              'outran its lease, most often a slow or stalled gateway). The card was re-queued with a bounded ' +
              'backoff on each attempt and has now used its whole dispatch budget. Check gateway/scheduler ' +
              'health, then Resume the card.',
            context,
          });
        }
      }
    } catch (recoverErr) {
      console.warn(
        `[${context}] autoDispatchTask: lost-lease recovery non-fatal:`,
        (recoverErr as Error).message,
      );
    }
  }
    return acknowledgedExecution
      ? { status: 'acknowledged', reason: 'accepted_bookkeeping_failed', executionId: acknowledgedExecution.id }
      : { status: 'failed', reason: 'dispatch_pipeline_error' };
}

// ── B20 — trusted CC dispatch → ACTUAL gateway run binding (SPEC S5 step 6, S6) ─
//
// The native exchange observer (B19) sees hook context and lifecycle events:
// `sessionKey`, `runId`, `agentId` — and nothing that names a Command Center
// task. Headquarters' rule is the other direction: the SERVER resolves taskId
// from a mapping the server itself wrote, never from a model-authored body or
// tool params (SPEC S5 step 1 / §7 rule 4). This is that mapping's writer.
//
// THE TABLE SHAPE IS SPEC S6 LINE 243'S, EXACTLY — ten columns, frozen. The
// reserved additive HQ migration (B01, migration 169) creates it; this module
// creates nothing. An earlier revision of this writer carried its own 12-column
// CREATE (`outcome`, `delivered_at`) and that statement never ran in production:
// `CREATE TABLE IF NOT EXISTS` means whichever statement runs FIRST defines the
// shape forever, and the migration does. Against the real table the INSERT was
// refused, the failure was swallowed as non-fatal, and the replay guard reading
// `outcome` was silently inert. The writer/reader here are reduced to the
// frozen ten columns so both revisions agree by construction.
//
// ACCEPTED IS NOT DELIVERED. This table records ONE fact: this gateway run was
// ACCEPTED for this task (SPEC: "maps accepted source run/session to authorized
// task/execution ID"; "Gateway acceptance is not delivery or completion"). A row
// is written only after the gateway acknowledges the send, and the frozen table
// has no column that can express delivery — nothing on this path can record an
// unproven send as admitted, and nothing can record anything as delivered. An
// UNCERTAIN send (a transport failure after the send may have begun) is NOT an
// accepted source binding and writes NO row: a row would let unproven work
// resolve a trusted taskId and would suppress the very re-dispatch
// reconciliation needs. The pre-existing execution guard governs the uncertain
// case, unchanged.
export const HQ_RUN_BINDINGS_TABLE = 'hq_run_bindings';

/** SPEC S6 line 243: expiry 48 hours after the last relevant observation; hard 100,000 rows/company. */
export const HQ_RUN_BINDING_TTL_MS = 48 * 60 * 60 * 1000;
export const HQ_RUN_BINDING_MAX_PER_COMPANY = 100_000;

/** SPEC S9: the private HQ conversation channel. Any other requester channel is not private-owner. */
export const HQ_CHAT_REQUESTER_CHANNEL = 'hq-chat';

/** `agent:<runtimeId>:<peer>` — the only key shape the gateway can be asked to address. */
const ADDRESSABLE_SESSION_KEY = /^agent:[^\s:]+:[^\s]+$/;

export interface DispatchRunBindingInput {
  taskId: string;
  executionId: string;
  agentId: string;
  /** Gateway session key the dispatch addressed. */
  sessionKey: string;
  /** `runId` from the ACCEPTED chat.send result; null when never acknowledged. */
  acceptedRunId?: string | null;
}

/** Gateway-issued `runId` from a chat.send result — the only trusted run source. */
export function gatewayRunIdFromResult(result: unknown): string | null {
  const r = result as { runId?: unknown; run_id?: unknown } | null | undefined;
  const value = r?.runId ?? r?.run_id;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The gateway run identity the native observer will see for this dispatch.
 * Prefers the ACCEPTED result's own runId; otherwise the addressed session key,
 * and only when it is a real addressable key (the deterministic
 * `mission-control-<agentId>-<execId>` sentinel does NOT match — a binding that
 * names no gateway object is worse than no binding). Null = record unresolved
 * capture health, never invent an identity.
 */
export function dispatchRunIdentity(input: { sessionKey: string; acceptedRunId?: string | null }): string | null {
  const accepted = typeof input.acceptedRunId === 'string' ? input.acceptedRunId.trim() : '';
  if (accepted) return accepted;
  return ADDRESSABLE_SESSION_KEY.test(input.sessionKey?.trim() ?? '') ? input.sessionKey.trim() : null;
}

function hqRunBindingsReady(): boolean {
  try {
    return !!queryOne<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      [HQ_RUN_BINDINGS_TABLE],
    );
  } catch {
    return false;
  }
}

/**
 * Company scope comes from the task's own workspace row — the same column the
 * board scopes by — and only when the companies row really exists. An
 * unresolvable scope is `unresolved`, never guessed into a foreign company.
 */
function hqCompanyForWorkspace(workspaceId: string | null): string | null {
  if (!workspaceId) return null;
  const ws = queryOne<{ company_id: string | null }>(
    'SELECT company_id FROM workspaces WHERE id = ?',
    [workspaceId],
  );
  const companyId = ws?.company_id ?? null;
  if (!companyId) return null;
  return queryOne<{ id: string }>('SELECT id FROM companies WHERE id = ?', [companyId]) ? companyId : null;
}

/**
 * Record (or extend) the binding of an ACTUAL dispatch to its gateway run.
 *
 * Idempotent per (company_id, runtime_run_id): a replayed POST for a task that
 * already has this run EXTENDS the 48-hour expiry and returns the EXISTING row —
 * a replay produces no second mapping and never rewrites the original
 * task/execution/visibility attribution. Past the per-company budget a new
 * mapping is refused (reported), never by evicting an active one.
 *
 * Never throws and never blocks the dispatch: a capture miss is invisible to
 * the business call it describes.
 */
export function recordDispatchRunBinding(input: DispatchRunBindingInput): void {
  try {
    if (!hqRunBindingsReady()) return;
    const runId = dispatchRunIdentity({ sessionKey: input.sessionKey, acceptedRunId: input.acceptedRunId });
    if (!runId) return;

    const task = queryOne<{
      id: string;
      assigned_agent_id: string | null;
      workspace_id: string | null;
      requester_channel: string | null;
      requester_chat_id: string | null;
    }>(
      'SELECT id, assigned_agent_id, workspace_id, requester_channel, requester_chat_id FROM tasks WHERE id = ?',
      [input.taskId],
    );
    if (!task) return;
    // The bound row must still be the row the dispatch was read for: a rebound
    // or reassigned card never inherits this mapping.
    if (task.assigned_agent_id !== input.agentId) return;

    const companyId = hqCompanyForWorkspace(task.workspace_id);
    if (!companyId) return;

    const now = new Date();
    const expiresAt = new Date(now.getTime() + HQ_RUN_BINDING_TTL_MS).toISOString();
    const existing = queryOne<{ runtime_run_id: string }>(
      'SELECT runtime_run_id FROM hq_run_bindings WHERE company_id = ? AND runtime_run_id = ?',
      [companyId, runId],
    );
    if (existing) {
      run('UPDATE hq_run_bindings SET expires_at = ? WHERE company_id = ? AND runtime_run_id = ?', [
        expiresAt,
        companyId,
        runId,
      ]);
      return;
    }

    const held = (queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM hq_run_bindings WHERE company_id = ?', [
      companyId,
    ]) ?? { n: 0 }).n;
    if (held >= HQ_RUN_BINDING_MAX_PER_COMPANY) {
      console.warn(
        `[hq-run-bindings] company ${companyId} is at its ${HQ_RUN_BINDING_MAX_PER_COMPANY}-row budget — ` +
          `new mapping refused (capture degraded; active mappings preserved; dispatch unaffected).`,
      );
      return;
    }

    const isPrivate = (task.requester_channel ?? '').trim().toLowerCase() === HQ_CHAT_REQUESTER_CHANNEL;
    const visibility = isPrivate ? 'private-owner' : 'task-audience';
    const ownerSubject = isPrivate ? (task.requester_chat_id ?? null) : null;

    run(
      `INSERT INTO hq_run_bindings
         (company_id, runtime_run_id, runtime_session_key, agent_id, task_id, execution_id,
          visibility, owner_subject, recorded_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [
        companyId,
        runId,
        input.sessionKey ?? null,
        input.agentId,
        task.id,
        input.executionId,
        visibility,
        ownerSubject,
        now.toISOString(),
        expiresAt,
      ],
    );
  } catch (err) {
    console.warn('[hq-run-bindings] recordDispatchRunBinding failed (non-fatal):', (err as Error).message);
  }
}

/**
 * What Headquarters (and the observer's server side) resolves `taskId` from.
 * Scoped to the caller's verified company: a run bound under another company is
 * not found, never returned.
 */
export function resolveDispatchRunBinding(
  companyId: string,
  runtimeRunId: string,
): { task_id: string | null; execution_id: string | null; agent_id: string | null; visibility: string; owner_subject: string | null } | null {
  try {
    if (!hqRunBindingsReady()) return null;
    return (
      queryOne<{
        task_id: string | null;
        execution_id: string | null;
        agent_id: string | null;
        visibility: string;
        owner_subject: string | null;
      }>(
        `SELECT task_id, execution_id, agent_id, visibility, owner_subject
           FROM hq_run_bindings WHERE company_id = ? AND runtime_run_id = ?`,
        [companyId, runtimeRunId],
      ) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * B20 replay gate — the task's already-ACCEPTED gateway run, if any.
 *
 * This is the ONLY thing the dispatch route consults to suppress a replay, and
 * it exists so an accepted-but-undelivered dispatch is never replayed into a
 * duplicate send. Scoped to the task's own company; absent table (an
 * un-migrated box) or absent mapping means "no suppression" — the route then
 * behaves exactly as it did before, never worse.
 *
 * Every row in the frozen SPEC S6 table IS an accepted source binding, so the
 * gate is simply "has this task an accepted run". Delivery is not expressible
 * in that table, so there is no delivered state to exclude: the ordinary
 * duplicate-window / force path governs a deliberate re-dispatch.
 */
export function acceptedRunReplayForTask(
  taskId: string,
  workspaceId: string | null | undefined,
): { companyId: string; executionId: string | null; acceptedAt: string } | null {
  try {
    if (!hqRunBindingsReady()) return null;
    const companyId = hqCompanyForWorkspace(workspaceId ?? null);
    if (!companyId) return null;
    const row = queryOne<{ execution_id: string | null; recorded_at: string }>(
      `SELECT execution_id, recorded_at FROM hq_run_bindings
        WHERE company_id = ? AND task_id = ?
        ORDER BY recorded_at DESC LIMIT 1`,
      [companyId, taskId],
    );
    if (!row) return null;
    return { companyId, executionId: row.execution_id, acceptedAt: row.recorded_at };
  } catch {
    return null;
  }
}


/**
 * Dispatch a task whose planning just finished, in-process (no HTTP hop, so
 * no relative-URL or middleware-auth failure). `success` is true only when the
 * gateway acknowledged the run.
 */
export async function dispatchPlannedTask(
  taskId: string,
  context = 'planning',
): Promise<{ success: boolean; error?: string }> {
  const outcome = await autoDispatchTask(taskId, context);
  return outcome.status === 'acknowledged'
    ? { success: true }
    : { success: false, error: `Dispatch ${outcome.status}: ${outcome.reason}` };
}
