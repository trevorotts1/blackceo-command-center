/**
 * Cron scheduler registration for v4.0.1 P0-6.
 *
 * Registers all in-process recurring jobs via node-cron. Idempotent so it can
 * be invoked from `instrumentation.ts` on every boot and from the
 * `/api/cron/register` route without double-scheduling on Next.js hot reload
 * or repeated calls.
 *
 * Jobs: see the JOBS array below (about forty; each entry carries its own comment).
 *
 * Each job is wrapped so a thrown error never crashes the scheduler. Errors
 * are logged and the next tick will run normally.
 */

import * as cron from 'node-cron';
import { runLeasedJob } from './job-lease';
import { runDispatchIntentSweep } from './dispatch-intents';
import { runInterviewOutboxSweep } from './interview-outbox-sweep';
import { refreshModels } from './refresh-models';
import { ALL_PROVIDERS } from '@/lib/model-providers';
import { resolveProviderApiKey } from '@/lib/provider-key-detection'; // MODEL-08 (usage-refresh key resolution)
import { runExecutionCompletionReconcile } from './execution-watcher';
import { refreshProviderBalances } from '@/lib/capacity/resource-ledger';
import { runCeoDelegationSweep } from './ceo-delegation-sweep';
import { detectPatternsAndPropose } from '@/lib/sop-learning';
import {
  runWeeklyDoneClear,
  WEEKLY_DONE_CLEAR_CRON_EXPR,
  WEEKLY_DONE_CLEAR_CRON_TIMEZONE,
} from './weekly-done-clear';
import {
  runDbRetention,
  formatDbRetentionSummary,
  DB_RETENTION_CRON_EXPR,
  DB_RETENTION_CRON_TIMEZONE,
} from './db-retention';
import {
  runLssControlReview,
  LSS_CONTROL_REVIEW_CRON_EXPR,
  LSS_CONTROL_REVIEW_CRON_TIMEZONE,
} from './lss-control-review';
import { runGeneralTaskRecurrenceDetection } from './general-task-recurrence';
import { runQCReviewSweep } from './qc-review-sweep';
import { runStaleTaskSweep, STALE_TASK_SWEEP_CRON } from './stale-task-sweep';
import { runStuckInProgressSweep, STUCK_IN_PROGRESS_SWEEP_CRON } from './stuck-in-progress-sweep';
import { runInterviewNudgeSweep, INTERVIEW_NUDGE_SWEEP_CRON } from './interview-nudge-sweep';
import { runBacklogRedispatchSweep } from './backlog-redispatch-sweep';
import { runPersonaBackfillSweep } from './persona-backfill-sweep';
import { runIntakeAdvanceSweep } from './intake-advance-sweep';
import { runPortIntegrityCheck } from './port-integrity';
import { runTrustEngineSweep } from './trust-engine';
import { runBoardHygiene, BOARD_HYGIENE_CRON } from './board-hygiene';
import { runBoardJobsWatchdog, type BoardJobsWatchdogRunResult } from './board-jobs-watchdog';
import { runPersonaGroundingHealthSweep } from './persona-grounding-sweep';
import { runSocialPublishDispatcherSweep } from './social-publish-dispatcher';
import { runSocialVerificationSweep } from './social-publish-verification';
import { runSocialPerformanceReviewSweep } from './social-performance-review';
import {
  runSocialCycleSweep,
  claimEngineOwnership,
  recordOwnershipTick,
  SOCIAL_CYCLE_CRON,
} from './social-cycle';
import { makeOutboxSenders } from './social-theme-nudge';
import { runExpiryRecoverySweep } from './social-account-health';
import {
  runOperatorColumnAgeDigest,
  OPERATOR_COLUMN_AGE_DIGEST_CRON_EXPR,
  OPERATOR_COLUMN_AGE_DIGEST_CRON_TIMEZONE,
} from './operator-column-age-digest';
import {
  runHqRetention,
  formatHqRetentionSummary,
  HQ_RETENTION_CRON_EXPR,
} from './hq-retention';
import {
  runHqChatReconcile,
  HQ_CHAT_RECONCILE_CRON,
} from './hq-chat-reconcile';
import {
  runOwnerMorningReport,
  OWNER_MORNING_REPORT_CRON_EXPR,
  OWNER_MORNING_REPORT_CRON_TIMEZONE,
} from './owner-morning-report';
import { runFunnelTick } from './funnel-tick';
import { FUNNEL_CLOUD_SYNC_CRON, syncFunnelCloudEvents } from './funnel-cloud-sync';
import { runEnvAudit } from '@/lib/env-auditor';
import {
  resolveStaleTaskSweepKillFlag,
  killFlagSkipReason,
  logKillFlagBanner,
} from '@/lib/ops/operator-kill-flags';
import { scoreTaskForQC } from '@/lib/qc-scorer';
import { queryAll, run } from '@/lib/db';
import type { QCScorerInput } from '@/lib/qc-scorer';

/** Last observed set of deliberately switched-off board jobs, as a sorted
 *  signature. `null` means "not yet observed in this process", so the first
 *  tick always logs. See the board-jobs-watchdog registration below. */
let lastBoardJobsDisabledSignature: string | null = null;

export interface RegisteredJob {
  name: string;
  cron: string;
  nextRun: string | null;
}

/**
 * Process-wide flag so multiple imports / hot reloads do not double-register.
 * Stored on `globalThis` so Next.js' module reloading does not lose it across
 * server-component refreshes in dev.
 */
const REGISTRY_KEY = '__BC_CRON_REGISTERED__';

interface CronGlobals {
  [REGISTRY_KEY]?: boolean;
}

type ScheduledHandle = {
  name?: string;
  getNextRun?: () => Date | null;
};

function alreadyRegistered(): boolean {
  return Boolean((globalThis as unknown as CronGlobals)[REGISTRY_KEY]);
}

function markRegistered(): void {
  (globalThis as unknown as CronGlobals)[REGISTRY_KEY] = true;
}

/**
 * C-09 / U40 — "watch the watchers". Persist a liveness tick for `name` into
 * `job_liveness` on EVERY invocation (success or failure — a tick is proof the
 * scheduler loop itself is alive, not proof the job's own logic succeeded;
 * failures are already logged separately below). Best-effort: a write failure
 * here must never affect the job's own outcome, so it is caught and logged,
 * never rethrown. src/lib/jobs/board-jobs-watchdog.ts reads this table to detect an
 * advancer (intake-advance) or qc-review-sweep gone silent.
 */
export function recordJobTick(name: string, ranAt: string, status: 'ok' | 'error' | 'disabled', errorMessage?: string, result?: unknown): void {
  const finishedAt = new Date().toISOString();
  // Store bounded codes, never exception text that may include provider URLs/tokens.
  const code = status === 'error' ? (errorMessage === 'scheduler_job_timeout' ? errorMessage : 'job_failed') : null;
  const counts: Record<string,number> = {};
  if(result && typeof result === 'object') for(const [key,value] of Object.entries(result))
    if(typeof value === 'number' && Number.isFinite(value)) counts[key] = value;
  try {
    run(`INSERT INTO job_liveness(job_name,last_ran_at,last_status,last_error,last_started_at,last_finished_at,last_success_at,consecutive_failures,result_counts,error_code)
     VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(job_name) DO UPDATE SET
     last_ran_at=excluded.last_ran_at,last_status=excluded.last_status,last_error=excluded.last_error,
     last_started_at=excluded.last_started_at,last_finished_at=excluded.last_finished_at,
     last_success_at=CASE WHEN excluded.last_status='ok' THEN excluded.last_success_at ELSE job_liveness.last_success_at END,
     consecutive_failures=CASE WHEN excluded.last_status='error' THEN job_liveness.consecutive_failures+1 ELSE 0 END,
     result_counts=excluded.result_counts,error_code=excluded.error_code`,
     [name,ranAt,status,code,ranAt,finishedAt,status==='ok'?finishedAt:null,status==='error'?1:0,JSON.stringify(counts),code]);
  } catch(err) { console.warn(`[cron] ${name}: liveness persistence failed`,(err as Error).message); }
}

/**
 * Wrap a task body so thrown errors are caught and logged. node-cron 4 will
 * surface them via the `execution:failed` event, but we want a single log line
 * regardless of the consumer.
 *
 * MR-31: `wrap()` previously recorded `'ok'` for EVERY resolution that did
 * not throw — including a sweep that returned instantly because its kill flag
 * was set (skippedReason).  The board jobs watchdog then saw a "healthy"
 * tick for a job doing zero work — a blind "watch the watchers" layer.  Now
 * `wrap()` inspects the return value for a `skippedReason` string and records
 * `'disabled'` instead, so the watchdog can distinguish "ticking and working"
 * from "ticking but disabled" at a glance without polling every kill flag
 * itself.
 *
 * `timeoutMs` (optional) is the job's LEASE budget. Omitted → runLeasedJob's
 * 90s default, which is right for every sweep that only touches the DB. A job
 * that drives a long external process (the persona selector's --blend path runs
 * up to PERSONA_SELECT_TIMEOUT_MS per task) must declare its own, or the lease
 * expires mid-run and every late write throws `scheduler_lease_lost`.
 */
function wrap(
  name: string,
  fn: () => Promise<unknown> | unknown,
  timeoutMs?: number,
): () => Promise<void> {
  return async () => {
    const startedAt = new Date().toISOString();
    try {
      console.log(`[cron] ${name} starting at ${startedAt}`);
      const lease = await runLeasedJob(name, () => {
        run(`INSERT INTO job_liveness(job_name,last_ran_at,last_status,last_started_at) VALUES(?,?,'ok',?)
          ON CONFLICT(job_name) DO UPDATE SET last_started_at=excluded.last_started_at`,[name,startedAt,startedAt]);
        return fn();
      }, timeoutMs);
      if (lease.skipped) return;
      const result = lease.result;
      console.log(`[cron] ${name} finished`);

      // Detect disabled/skipped sweeps — a non-null skippedReason means the job
      // body returned immediately without doing real work (kill flag set, opt-in
      // not enabled, etc.).  Record 'disabled' so the liveness watchdog can see
      // the distinction instead of reporting a false green.
      const maybeSkipped = result as { skippedReason?: string } | undefined;
      const skipped = maybeSkipped && typeof maybeSkipped.skippedReason === 'string' && maybeSkipped.skippedReason.length > 0;
      recordJobTick(name, startedAt, skipped ? 'disabled' : 'ok', skipped ? maybeSkipped.skippedReason : undefined, result);
    } catch (error) {
      console.error(`[cron] ${name} failed:`, error);
      recordJobTick(name, startedAt, 'error', error instanceof Error ? error.message : String(error));
    }
  };
}

/**
 * Job: weekly model registry refresh. Sundays at 03:00 server local time.
 */
async function runModelRefresh(): Promise<void> {
  // MODEL-07 KILL SWITCH. Every other job in JOBS has one; this — the only job
  // that can DESTRUCTIVELY rewrite the model catalog — had none. The sole lever
  // was DISABLE_CRON, which kills *all* cron on the box and so was never a real
  // option. When the self-destruct bug was live, that meant there was no way to
  // stop the Sunday run from re-wiping the catalog short of disabling every job.
  // Disable with DISABLE_MODEL_REFRESH_CRON=1.
  if (
    process.env.DISABLE_MODEL_REFRESH_CRON === '1' ||
    process.env.DISABLE_MODEL_REFRESH_CRON === 'true'
  ) {
    console.log('[cron] model-refresh: DISABLE_MODEL_REFRESH_CRON set, skipping');
    return;
  }
  await refreshModels(ALL_PROVIDERS);
}

/**
 * P2-04 — Job: weekly LLM env-auditor ("Deep Scan"). Sundays at 04:00 server
 * local time (offset an hour past model-refresh so it runs after the catalog
 * is current, which the auditor's model-resolution step depends on). Reads
 * this box's OWN env surfaces, redacts every value before any LLM sees it,
 * and classifies with the box's own cheap/quick-tier model — never
 * Anthropic, never the operator's model (see env-auditor.ts). Only writes
 * SUGGESTION rows; never auto-wires a key. Disable with
 * DISABLE_ENV_AUDIT_CRON=1.
 */
async function runEnvAuditWeekly(): Promise<void> {
  if (
    process.env.DISABLE_ENV_AUDIT_CRON === '1' ||
    process.env.DISABLE_ENV_AUDIT_CRON === 'true'
  ) {
    console.log('[cron] env-audit: DISABLE_ENV_AUDIT_CRON set, skipping');
    return;
  }
  const result = await runEnvAudit();
  if (!result.ok) {
    console.log(`[cron] env-audit: skipped — ${result.skipped_reason}`);
    return;
  }
  console.log(
    `[cron] env-audit: ${result.candidates_found} candidate key(s) scanned, ` +
      `${result.suggestions_saved} suggestion(s) saved` +
      (result.unreadable_providers.length > 0
        ? `, unreadable providers flagged: ${result.unreadable_providers.join(', ')}`
        : ''),
  );
}

/**
 * Job: usage-quota refresh for connectors that expose `fetchUsage()`. Stub
 * until Track B6 (Usage dashboard) wires in the persistence layer. Walks any
 * connector with a `fetchUsage()` method and logs results.
 */
async function runUsageRefresh(): Promise<void> {
  const providersWithUsage = ALL_PROVIDERS.filter((p) => typeof p.fetchUsage === 'function');
  if (providersWithUsage.length === 0) {
    console.log('[cron] usage-refresh: no providers expose fetchUsage(), skipping');
    return;
  }
  // No persistence target exists yet for usage snapshots. Track B6 owns the
  // table + writer. For now we simply confirm the connector responds so a
  // missing API key surfaces in the logs.
  //
  // MODEL-08: the API key is resolved with resolveProviderApiKey(p) — the SAME
  // multi-store, multi-alias detection the model-refresh job uses
  // (refresh-models.ts). The previous manual derivation
  // (`SLUG.toUpperCase().replace(/-/g,'_') + '_API_KEY'`) only checked the ONE
  // canonical env var, so a provider whose key lives under an alias
  // (envCandidates), in an .env file, or in openclaw.json was wrongly reported
  // as "no key" and silently skipped.
  await Promise.allSettled(
    providersWithUsage.map(async (p) => {
      const slug = p.slug;
      const keyResult = resolveProviderApiKey(p);
      if ('localEndpoint' in keyResult) {
        // Local-endpoint providers authenticate via a daemon and are unmetered —
        // no usage quota to refresh.
        console.log(`[cron] usage-refresh: ${slug} skipped (local endpoint, no usage quota)`);
        return;
      }
      if (!keyResult.found) {
        console.log(`[cron] usage-refresh: ${slug} skipped (no key; checked ${keyResult.checked.join(', ')})`);
        return;
      }
      try {
        await p.fetchUsage?.(keyResult.value);
        console.log(`[cron] usage-refresh: ${slug} ok`);
      } catch (error) {
        console.warn(`[cron] usage-refresh: ${slug} failed:`, (error as Error).message);
      }
    })
  );
}

/**
 * Job: memory index rebuild. Stub until Track B2 (memory index) wires in the
 * rebuild routine. Logs a heartbeat so the System Status panel can confirm
 * the scheduler ticked.
 */
async function runMemoryIndexRebuild(): Promise<void> {
  console.log('[cron] memory-index: heartbeat (rebuild routine not yet wired)');
}

/**
 * Job: nightly SOP learning loop (the auto-SOP-writer). Clusters recent
 * un-SOP'd completed tasks and writes candidate `sop_proposals` for owner
 * review on /sops/proposals.
 *
 * Before this job existed, `detectPatternsAndPropose()` was only reachable by
 * something externally pinging /api/cron/sop-learning (or manually running
 * scripts/sop-learning-job.ts) — so on a box with no external cron the
 * proposals queue never populated on its own. This mirrors the in-process
 * model-refresh job so the loop runs every night with zero external setup.
 *
 * Idempotent on two levels: registration is guarded by the process-wide
 * REGISTRY_KEY (so we never double-schedule), and detectPatternsAndPropose
 * itself dedupes against existing pending proposals (sop-learning.ts:290-303),
 * so re-running it never creates duplicate drafts. Opt out per box with
 * DISABLE_SOP_LEARNING_CRON=1.
 */
/**
 * PRD 2.12: Run QC verdict tagging for pending sop_proposals from the slow loop.
 *
 * The slow loop (detectPatternsAndPropose) remains human-approval-gated — this
 * does NOT auto-file. It ONLY stamps each draft proposal with a
 * [QC-PASS <score>] or [QC-FAIL <score> — needs rework] tag in evidence_summary
 * so the /sops/proposals queue shows the operator an LLM quality signal before
 * they approve. Clustering/dedup logic is UNCHANGED.
 */
async function tagPendingProposalsWithQC(): Promise<void> {
  try {
    interface ProposalRow {
      id: string;
      proposed_name: string;
      proposed_department: string | null;
      draft_steps: string | null;
      evidence_summary: string | null;
    }
    const pending = queryAll<ProposalRow>(
      `SELECT id, proposed_name, proposed_department, draft_steps, evidence_summary
       FROM sop_proposals
       WHERE status = 'pending'
         AND (evidence_summary IS NULL OR (evidence_summary NOT LIKE '%[QC-PASS%' AND evidence_summary NOT LIKE '%[QC-FAIL%'))
       ORDER BY created_at DESC
       LIMIT 20`,
      [],
    );
    if (pending.length === 0) return;

    let tagged = 0;
    for (const proposal of pending) {
      try {
        const qcInput: QCScorerInput = {
          taskId: proposal.id,
          taskTitle: proposal.proposed_name,
          taskDescription: null,
          sopSuccessCriteria: null,
          sopName: proposal.proposed_name,
          sopSteps: proposal.draft_steps,
          departmentSlug: proposal.proposed_department ?? null,
          qcAgentId: null,
          qcAgentName: null,
          qcAgentModel: null,
        };
        const qcResult = await scoreTaskForQC(qcInput);
        const verdict =
          qcResult.scoringPath === 'heuristic'
            ? `[QC-HEURISTIC ${qcResult.score.toFixed(1)}/10 — human review required (no LLM key)]`
            : qcResult.pass
            ? `[QC-PASS ${qcResult.score.toFixed(1)}/10]`
            : `[QC-FAIL ${qcResult.score.toFixed(1)}/10 — needs rework: ${qcResult.gaps.slice(0, 2).join('; ')}]`;

        const updatedEvidence = proposal.evidence_summary
          ? `${verdict}\n\n${proposal.evidence_summary}`
          : verdict;
        run(
          `UPDATE sop_proposals SET evidence_summary = ? WHERE id = ? AND status = 'pending'`,
          [updatedEvidence, proposal.id],
        );
        tagged++;
      } catch {
        // Non-fatal per proposal — continue tagging others.
      }
    }
    if (tagged > 0) {
      console.log(`[cron] sop-learning: QC verdict tagged ${tagged} pending proposal(s)`);
    }
  } catch (err) {
    console.warn('[cron] sop-learning: QC verdict tagging failed (non-fatal):', (err as Error).message);
  }
}

async function runSopLearning(): Promise<void> {
  if (process.env.DISABLE_SOP_LEARNING_CRON === '1' || process.env.DISABLE_SOP_LEARNING_CRON === 'true') {
    console.log('[cron] sop-learning: DISABLE_SOP_LEARNING_CRON set, skipping');
    return;
  }
  const result = detectPatternsAndPropose();
  console.log(
    `[cron] sop-learning: scanned ${result.scanned_tasks} completed tasks, ` +
      `${result.clusters_found} candidate clusters, ${result.proposals_created} new proposal(s)` +
      (result.proposal_ids.length > 0 ? ` [${result.proposal_ids.join(', ')}]` : '')
  );
  // PRD 2.12: Tag each pending proposal with a QC verdict (verdict-only, no auto-file).
  await tagPendingProposalsWithQC();
}

// MR-31: fn returns Promise<unknown> (not Promise<void>) so a sweep body can
// hand its result — including a skippedReason — back up to wrap(), which reads
// it to record 'disabled' vs 'ok' in job_liveness. wrap() already accepts
// () => Promise<unknown> | unknown, so this just aligns the declared type.
// `timeoutMs` (optional) overrides runLeasedJob's 90s default lease for a job
// whose body can legitimately run longer (see wrap()). Leave it off everywhere
// else — a long lease on a fast job only delays recovery after a crash.
const JOBS: Array<{ name: string; expr: string; fn: () => Promise<unknown> | unknown; timezone?: string; timeoutMs?: number }> = [
  // model-refresh: Sundays 03:00 server local. DESTRUCTIVE — it can deprecate
  // catalog rows. Kill switch: DISABLE_MODEL_REFRESH_CRON=1 (see runModelRefresh).
  { name: 'model-refresh', expr: '0 3 * * 0', fn: runModelRefresh },
  // env-audit: Sundays 04:00 server local — the P2-04 LLM env-auditor "Deep
  // Scan". NON-destructive (only ever writes suggestion rows, never a key).
  // Kill switch: DISABLE_ENV_AUDIT_CRON=1.
  { name: 'env-audit', expr: '0 4 * * 0', fn: runEnvAuditWeekly },
  { name: 'usage-refresh', expr: '0 */6 * * *', fn: runUsageRefresh },
  { name: 'memory-index', expr: '0 * * * *', fn: runMemoryIndexRebuild },
  // sop-learning: nightly at 02:00 server local time — the auto-SOP-writer.
  // Mirrors the model-refresh wiring above so the proposals queue populates
  // without any external cron. Disable with DISABLE_SOP_LEARNING_CRON=1.
  { name: 'sop-learning', expr: '0 2 * * *', fn: runSopLearning },

  // --- OPTIONAL SAFETY NETS (B2 / B8) ----------------------------------------
  // These two are NOT the primary mechanism. The primary B2 path is the instant
  // agent-completion webhook (which now broadcasts task_updated immediately),
  // and the primary B4/B8 path is in-process routing in createTaskCore. These
  // crons only catch DROPPED events / pre-existing backlog. Kept low-frequency
  // on purpose. Their JOBS entries stay registered but the two legacy ADVANCERS
  // (ceo-delegation + backlog-redispatch) are PAUSED BY DEFAULT (SWEEP-01) — they
  // return immediately unless opted in per box (CEO_DELEGATION_SWEEP_ENABLED=1 /
  // BACKLOG_REDISPATCH_SWEEP_ENABLED=1). intake-advance is the single live advancer.
  //
  // execution-reconcile: every 2 minutes, catch in_progress tasks whose
  // TASK_COMPLETE report never reached the webhook.
  { name: 'interview-outbox', expr: '*/2 * * * *', fn: runInterviewOutboxSweep },
  // council-outbox-pump: every minute — CWE-050 composition of
  // CWE-030's remainder. Drains the council projection outbox
  // (durable intents over the CWE-006 journal) into the council's
  // own scoped subscription registry from the composition root
  // (src/lib/council/engine.ts). Council events never route through
  // the host's company-keyed SSE fan-out (binding B07). The engine
  // is imported dynamically so the scheduler never statically pulls
  // the council composition into every host boot path. Kill switch:
  // DISABLE_COUNCIL_OUTBOX_PUMP=1.
  {
    name: 'council-outbox-pump',
    expr: '* * * * *',
    fn: async () => {
      if (
        process.env.DISABLE_COUNCIL_OUTBOX_PUMP === '1' ||
        process.env.DISABLE_COUNCIL_OUTBOX_PUMP === 'true'
      ) {
        console.log('[cron] council-outbox-pump: DISABLE_COUNCIL_OUTBOX_PUMP set, skipping');
        return { skipped: true, skippedReason: 'DISABLE_COUNCIL_OUTBOX_PUMP set' };
      }
      const { getCouncilEngine } = await import('@/lib/council/engine');
      return getCouncilEngine().pumpOutboxOnce();
    },
  },
  // council-run-pump: every minute — CTR-191's durable execution pump.
  // A convene request enqueues the `council_run` job and returns 202; it is
  // NOT the executor. This job is the durable consumer: it claims due jobs
  // under the council job lease, recovers expired leases, dispatches the
  // admitted operation through the configured provider transport
  // (src/lib/council/run-transport.ts), and settles honestly. One job per
  // scope per tick — the worker's own operation graph keeps its round
  // barrier and concurrency; the pump never fans out a council.
  // Kill switch: DISABLE_COUNCIL_RUN_PUMP=1.
  {
    name: 'council-run-pump',
    expr: '* * * * *',
    timeoutMs: 30 * 60_000,
    fn: async () => {
      if (
        process.env.DISABLE_COUNCIL_RUN_PUMP === '1' ||
        process.env.DISABLE_COUNCIL_RUN_PUMP === 'true'
      ) {
        console.log('[cron] council-run-pump: DISABLE_COUNCIL_RUN_PUMP set, skipping');
        return { skipped: true, skippedReason: 'DISABLE_COUNCIL_RUN_PUMP set' };
      }
      const { getCouncilEngine } = await import('@/lib/council/engine');
      return getCouncilEngine().drainCouncilRunsOnce({ maxJobsPerScope: 1 });
    },
  },
  // council-completion-scan: every 5 minutes (CWE-045 production)
  // invocation of CWE-037's completion scan. Completed sessions with
  // no scan at their current state version are scanned (trigger
  // 'completion'); completed sessions whose last scan predates the
  // current month get the Section 20.4 outcome-review pass (trigger
  // 'scheduled_review'). The scan enqueues follow-up candidates as
  // PROPOSALS only; it creates no tasks. Kill switch:
  // DISABLE_COUNCIL_COMPLETION_SCAN=1.
  {
    name: 'council-completion-scan',
    expr: '*/5 * * * *',
    fn: async () => {
      if (
        process.env.DISABLE_COUNCIL_COMPLETION_SCAN === '1' ||
        process.env.DISABLE_COUNCIL_COMPLETION_SCAN === 'true'
      ) {
        console.log('[cron] council-completion-scan: DISABLE_COUNCIL_COMPLETION_SCAN set, skipping');
        return { skipped: true, skippedReason: 'DISABLE_COUNCIL_COMPLETION_SCAN set' };
      }
      const { getCouncilEngine } = await import('@/lib/council/engine');
      return getCouncilEngine().runCompletionScansOnce();
    },
  },
  { name: 'dispatch-intents', expr: '*/2 * * * *', fn: runDispatchIntentSweep },
  // LEASE: 5 min, not the 90s default — one run reads the gateway history of every in-progress task (see the qc-review-sweep note below for the same fault).
  { name: 'execution-reconcile', expr: '*/2 * * * *', fn: runExecutionCompletionReconcile, timeoutMs: 300_000 },
  // provider-ledger: every 5 minutes — refresh each provider's remaining
  // balance from that vendor's OWN documented endpoint (resource-ledger.ts
  // carries a doc URL per provider). A provider that publishes no balance is
  // never probed and stays null; a probe that fails records why. Only stale
  // rows are re-probed, so a steady box makes at most one call per provider
  // per window. Disable with DISABLE_PROVIDER_LEDGER_CRON=1.
  {
    name: 'provider-ledger',
    expr: '*/5 * * * *',
    fn: async () => {
      if (process.env.DISABLE_PROVIDER_LEDGER_CRON === '1' || process.env.DISABLE_PROVIDER_LEDGER_CRON === 'true') {
        return { skippedReason: 'DISABLE_PROVIDER_LEDGER_CRON set' };
      }
      const result = await refreshProviderBalances();
      if (result.probed > 0) {
        console.log(
          `[cron] provider-ledger: probed ${result.probed}, ${result.withBalance} returned a balance, ` +
            `${result.errors} error(s), ${result.skipped} still fresh`,
        );
      }
      return result;
    },
  },
  // social-publish-dispatcher: every 2 minutes — F03 (social/wf05-durable-exec).
  // THE consumer for the Skill 35 publish queue: claims queued rows under
  // atomic leases, creates the canonical company-bound task, dispatches it
  // through autoDispatchTask, and persists task/execution linkage before
  // acknowledgement. Attempt-capped with backoff; the overdue half
  // (runSocialPublishOverdueSweep, folded into the same tick's link-follow
  // cadence via the scheduler entry below) surfaces a stopped consumer as an
  // actionable overdue state instead of indefinite "working".
  {
    name: 'social-publish-dispatcher',
    expr: '*/2 * * * *',
    fn: async () => {
      const { runSocialPublishOverdueSweep } = await import('./social-publish-dispatcher');
      const result = await runSocialPublishDispatcherSweep();
      const overdue = await runSocialPublishOverdueSweep();
      await runSocialVerificationSweep();
      if (result.dispatched > 0 || result.retried > 0 || result.failed > 0 || overdue.overdue > 0) {
        console.log(
          `[cron] social-publish-dispatcher: scanned ${result.scanned}, dispatched ${result.dispatched}, ` +
            `retried ${result.retried}, failed ${result.failed}, followed ${result.followed}, overdue ${overdue.overdue}`,
        );
      }
      return { ...result, overdue: overdue.overdue };
    },
  },
  // social-performance-review: every 6 hours — F40 (social/wf14-ready-cc).
  // The measured-outcome feedback loop: per company it aggregates ONLY that
  // company's own metric observations (missing stays UNKNOWN, never zero),
  // records a cadence review whose recommendation cites the actual posts and
  // windows, and keeps low-sample conclusions tentative. Proposals never
  // touch provider/model or publishing policy (F31/F37 client choice).
  // Actual review firing is cadence-gated inside the job (default weekly).
  {
    name: 'social-performance-review',
    expr: '0 */6 * * *',
    fn: async () => {
      const result = await runSocialPerformanceReviewSweep();
      if (result.reviewed > 0) {
        console.log(
          `[cron] social-performance-review: scanned ${result.scanned}, reviewed ${result.reviewed}, skipped ${result.skipped}`,
        );
      }
      return result;
    },
  },
  // qc-review-sweep: every 2 minutes, score any review-column task that has
  // not received a qc_review event in the last 10 minutes. Catches tasks that
  // arrived in review before the scorer was wired to the completion paths.
  // Disable with DISABLE_QC_REVIEW_SWEEP=1.
  // LEASE: 10 min, not the 90s default. One tick judges SEVERAL review cards
  // and each judgement is a model call, so under load the sweep ran past 90s
  // and runLeasedJob killed it (`[cron] qc-review-sweep failed: Error:
  // scheduler_job_timeout`); every write after the kill threw
  // `scheduler_lease_lost` and the cards it was judging stayed in review.
  {
    name: 'qc-review-sweep',
    expr: '*/2 * * * *',
    timeoutMs: 600_000,
    fn: async () => {
      const result = await runQCReviewSweep();
      if (result.skippedReason) {
        console.log(`[cron] qc-review-sweep: skipped — ${result.skippedReason}`);
      } else if (result.scanned > 0) {
        console.log(`[cron] qc-review-sweep: scanned ${result.scanned} task(s), scored ${result.scored}`);
      }
      // MR-31: return the result so wrap() can see skippedReason and record
      // 'disabled' (not a false 'ok') when the kill flag short-circuits the body.
      return result;
    },
  },
  // ceo-delegation: every 5 minutes, push CEO-stranded backlog tasks down to
  // the right department (mostly relevant for tasks created before in-process
  // routing shipped). PAUSED BY DEFAULT (SWEEP-01) — opt in with
  // CEO_DELEGATION_SWEEP_ENABLED=1; intake-advance is the live advancer.
  { name: 'ceo-delegation', expr: '*/5 * * * *', fn: () => runCeoDelegationSweep() },

  // intake-advance: every 2 minutes — THE single board-advancement authority
  // (W8.1). Drains every intake lane (inbox/backlog/planning/pending_dispatch/
  // assigned): routes unassigned tasks, feeds the campaign board, and fires
  // autoDispatchTask so cards actually move instead of freezing in `inbox`.
  // Furnace-proof by construction — it only selects tasks under the QC cap, under
  // the dispatch attempt cap, and past their backoff window. This REPLACES the
  // backlog-redispatch + ceo-delegation sweeps as the live advancer — those two
  // are now PAUSED BY DEFAULT in-repo (SWEEP-01): each returns immediately unless
  // opted in with its *_ENABLED=1 flag (no longer relying on an env override to
  // stay off). Disable this one with INTAKE_ADVANCE_SWEEP_ENABLED=0.
  {
    name: 'intake-advance',
    expr: '*/2 * * * *',
    fn: async () => {
      const result = await runIntakeAdvanceSweep();
      if (result.skippedReason) {
        console.log(`[cron] intake-advance: skipped — ${result.skippedReason}`);
      } else if (result.scanned > 0) {
        console.log(
          `[cron] intake-advance: scanned ${result.scanned}, routed ${result.routed}, dispatched ${result.dispatched}`,
        );
      }
      // MR-31: return the result so wrap() can see skippedReason and record
      // 'disabled' (not a false 'ok') when the kill flag short-circuits the body.
      return result;
    },
  },

  // board-jobs-watchdog: every 2 minutes — C-09 / U40 "watch the watchers".
  // Reads the job_liveness ticks wrap() persists for every job and, when one of
  // the board-maintenance background jobs has gone silent for 3x its own
  // cadence, fires ONE cooldown-guarded notifySystem() alert (SYSTEM audience
  // only). The same underlying computation is exposed read-only, non-gating,
  // via /api/health/deep's advisory.board_jobs_watchdog (checkBoardJobsWatchdog
  // in board-jobs-watchdog.ts) so the board stays green overall while this chip
  // goes red — same posture as the anthology board-projection drift banner (A7).
  // Disable with DISABLE_BOARD_JOBS_WATCHDOG=1.
  {
    name: 'board-jobs-watchdog',
    expr: '*/2 * * * *',
    fn: async () => {
      const result = await runBoardJobsWatchdog();
      if (result.skippedReason) {
        console.log(`[cron] board-jobs-watchdog: skipped — ${result.skippedReason}`);
        return;
      }
      const offSignature = result.disabledJobs.slice().sort().join(',');
      const line = boardJobsWatchdogLogLine(result, offSignature !== lastBoardJobsDisabledSignature);
      lastBoardJobsDisabledSignature = offSignature;
      if (line) console.warn(line);
    },
  },

  // persona-grounding-health: every 5 minutes — A-U12 CC half. Spawns ONB's
  // shared-utils/persona_grounding_health_probe.py and, when it reports a
  // confirmed company-config grounding degrade, fires ONE cooldown-guarded
  // `persona_grounding_degraded` event (SYSTEM audience only). The same
  // underlying probe is exposed read-only, non-gating, via /api/health/deep's
  // advisory.persona_match (checkPersonaGrounding in deep-checks.ts) — the
  // box stays green overall while the board chip goes amber, same posture as
  // the board-jobs-watchdog entry above. Disable with
  // DISABLE_PERSONA_GROUNDING_SWEEP=1.
  {
    name: 'persona-grounding-health',
    expr: '*/5 * * * *',
    fn: async () => {
      const result = await runPersonaGroundingHealthSweep();
      if (result.skippedReason) {
        console.log(`[cron] persona-grounding-health: skipped — ${result.skippedReason}`);
      } else if (result.degraded) {
        console.warn(
          `[cron] persona-grounding-health: DEGRADED${result.alerted ? ' (alerted)' : ' (cooldown, already alerted)'}`,
        );
      }
    },
  },

  // trust-engine: every 2 minutes — THE report-back loop (P1-04, the #1 client
  // complaint). Reports acknowledge -> in-progress -> done back to the client's
  // originating channel for every task that carries a requester_chat_id. Crash-
  // safe by construction (CLAIM-then-dispatch; the durable *_sent_at stamp is the
  // sole idempotency guard, so a re-run never double-sends) and furnace-proof (it
  // only selects tasks with a client chat id AND a pending, unstamped message).
  // Disable with DISABLE_TRUST_ENGINE=1.
  {
    name: 'trust-engine',
    expr: '*/2 * * * *',
    fn: async () => {
      const result = runTrustEngineSweep();
      if (result.skippedReason) {
        console.log(`[cron] trust-engine: skipped — ${result.skippedReason}`);
      } else if (result.scanned > 0) {
        console.log(
          `[cron] trust-engine: scanned ${result.scanned}, claimed ${result.claimed}, ` +
            `sent ${result.sent}, skipped ${result.skipped}`,
        );
      }
      return result;
    },
  },

  // backlog-redispatch: every 2 minutes, rescue tasks that were ASSIGNED a
  // specialist but never left backlog because their single autoDispatchTask
  // attempt aborted (gateway down / model sovereignty / SOP hold). Selects
  // status='backlog' AND assigned_agent_id IS NOT NULL under the QC re-route cap
  // and re-fires autoDispatchTask. Self-limiting: a task drops out the instant
  // it flips to in_progress (SKIP_STATUSES), and the failing path burns no
  // tokens (guards return before chat.send). A 120s grace window + batch cap
  // prevent a re-dispatch storm / double-invocation of just-assigned tasks.
  // PAUSED BY DEFAULT (SWEEP-01) — opt in with BACKLOG_REDISPATCH_SWEEP_ENABLED=1.
  {
    name: 'backlog-redispatch',
    expr: '*/2 * * * *',
    fn: async () => {
      const result = await runBacklogRedispatchSweep();
      if (result.skippedReason) {
        console.log(`[cron] backlog-redispatch: skipped — ${result.skippedReason}`);
      } else if (result.scanned > 0) {
        console.log(
          `[cron] backlog-redispatch: scanned ${result.scanned} stuck task(s), re-dispatched ${result.dispatched}`,
        );
      }
      return result;
    },
  },

  // persona-backfill: every 5 minutes, HEAL any non-terminal task still carrying
  // no persona (F3.1 no-naked-tasks invariant). Re-runs resolvePersonaAndPin,
  // which pins a matched persona, pins the deterministic fallback chain, or (for a
  // genuine mechanical task) records the governance pointer and leaves it NULL by
  // design. Furnace/loop-proof: one attempt per task ever (guarded by a
  // persona_backfill_attempt event), a 120s grace window, and a batch cap.
  // Disable with PERSONA_BACKFILL_SWEEP_ENABLED=0.
  // LEASE: 30 min, not the 90s default. This job processes up to
  // PERSONA_BACKFILL_BATCH (10) tasks SEQUENTIALLY and each one can drive the
  // python selector for up to PERSONA_SELECT_TIMEOUT_MS (5 min default). At 90s
  // the lease expired mid-batch and every subsequent write threw
  // `scheduler_lease_lost` — the storm seen on a live box.
  {
    name: 'persona-backfill',
    expr: '*/5 * * * *',
    timeoutMs: 1_800_000,
    fn: async () => {
      const result = await runPersonaBackfillSweep();
      if (result.skippedReason) {
        console.log(`[cron] persona-backfill: skipped — ${result.skippedReason}`);
      } else if (result.scanned > 0) {
        console.log(
          `[cron] persona-backfill: scanned ${result.scanned} naked task(s), ` +
            `pinned ${result.pinned}, left ${result.leftPersonaless} personaless (mechanical)`,
        );
      }
      return result;
    },
  },

  // stale-task-sweep: every 10 minutes, return stale tasks to the orchestrator
  // for re-routing (N36 / SOP-01-Blocked-vs-Return). Non-Blocked stale tasks
  // are returned to backlog; Blocked stale tasks are re-pinged then returned.
  // Disable with DISABLE_STALE_TASK_SWEEP=1 — in the environment, or durably
  // (deploy-proof) via `bash scripts/operator-flag.sh set DISABLE_STALE_TASK_SWEEP 1`.
  // F6: resolved through the shared kill-flag resolver so the SOURCE of a
  // disabled sweep is always named in the log, and so an operator's emergency
  // stop cannot be silently undone by an env file a deploy regenerates.
  {
    name: 'stale-task-sweep',
    expr: STALE_TASK_SWEEP_CRON,
    fn: async () => {
      const killFlag = resolveStaleTaskSweepKillFlag();
      if (killFlag.disabled) {
        console.log(`[cron] stale-task-sweep: ${killFlagSkipReason(killFlag)} — skipping (stale tasks NOT escalated)`);
        return { skippedReason: killFlagSkipReason(killFlag) };
      }
      const result = await runStaleTaskSweep();
      if (result.skippedReason) {
        console.log(`[cron] stale-task-sweep: skipped -- ${result.skippedReason}`);
      } else if (result.scanned > 0 || result.returned > 0 || result.repinged > 0 || (result.recovered ?? 0) > 0) {
        const rec = result.recovered ?? 0;
        // PD-TEST-063: an END-STATED card (dispatch budget exhausted) is surfaced
        // explicitly — it is re-escalated rather than returned to backlog, and it
        // will never be auto-re-dispatched until a human grants fresh budget.
        const endStated = result.budgetEndStated ?? 0;
        console.log(
          `[cron] stale-task-sweep: scanned ${result.scanned}, returned ${result.returned}, ` +
          `repinged ${result.repinged}, recovered ${rec}${rec > 0 ? ` (${(result.recoveredIds ?? []).join(', ')})` : ''}, ` +
          `budget-end-stated ${endStated}` +
          `${endStated > 0 ? ` (${(result.budgetEndStatedIds ?? []).join(', ')})` : ''}`,
        );
      }
      return result;
    },
  },

  // stuck-in-progress-sweep: every 5 minutes, catch a task that was dispatched
  // to in_progress and then died silently mid-turn (agent looped/aborted without
  // reporting TASK_COMPLETE or any terminal status). The success reconcile
  // (execution-watcher) and the 24h stale-task-sweep never mark such a task
  // blocked nor alert the operator within a useful window — this is that missing
  // supervisor: block + free the agent + alert the operator once. Tune with
  // STUCK_IN_PROGRESS_MINUTES (default 180); disable with
  // DISABLE_STUCK_IN_PROGRESS_SWEEP=1.
  {
    name: 'stuck-in-progress-sweep',
    expr: STUCK_IN_PROGRESS_SWEEP_CRON,
    fn: async () => {
      const result = await runStuckInProgressSweep();
      if (result.blocked > 0 || result.recovered > 0) {
        console.log(
          `[cron] stuck-in-progress-sweep: scanned ${result.scanned}, ` +
          `recovered ${result.recovered}${result.recovered > 0 ? ` (${result.recoveredIds.join(', ')})` : ''}, ` +
          `blocked ${result.blocked}${result.blocked > 0 ? ` (${result.blockedIds.join(', ')})` : ''}`,
        );
      }
      return result;
    },
  },


  // interview-nudge: hourly (:23) — re-engage an owner who STARTED the Skill-23
  // interview and went quiet, with ONE Telegram resume link matching the P0-7
  // slug contract (${OPENCLAW_DASHBOARD_URL}/onboarding/resume/<slug>). Reads
  // interview progress from the canonical files only (never writes
  // interviewComplete); idempotent per (session, tier) via an events ledger row;
  // silent/operator-safe (owner-only send). OPT-IN: dormant unless
  // INTERVIEW_NUDGE_SWEEP_ENABLED=1 (repo-only until fleet rollout is released).
  // Disable outright with DISABLE_INTERVIEW_NUDGE_SWEEP=1.
  {
    name: 'interview-nudge',
    expr: INTERVIEW_NUDGE_SWEEP_CRON,
    fn: async () => {
      const result = await runInterviewNudgeSweep();
      if (result.skippedReason) {
        // Quiet by design — only log the interesting (would-have-sent) skips.
        if (result.tier) {
          console.log(`[cron] interview-nudge: skipped — ${result.skippedReason}`);
        }
      } else if (result.nudged > 0) {
        console.log(`[cron] interview-nudge: sent tier ${result.tier}h resume nudge`);
      }
    },
  },

  // workforce-build-kick: every 15 minutes (:07/:22/:37/:52) — BU-30. Starts
  // the agent turn a shell script cannot: reads build-state and, when the
  // interview is complete and build-eligible and a build is WANTED, opens the
  // gateway session and sends the ONE [WORKFORCE-RESUME] message. Bounded to
  // one kick per 20 minutes and at most 12 per build. It never runs for a
  // client tenant on a shared host — that, and only that, is its
  // `skippedReason` (U-16/CC-058 reserve the field for "switched off").
  // LEASE: 2 min, not the 90s default — a gateway connect plus send can exceed it.
  // The module is imported dynamically so the scheduler never statically pulls
  // the OpenClaw gateway client into every host boot path (council-outbox-pump
  // above does the same).
  {
    name: 'workforce-build-kick',
    expr: '7,22,37,52 * * * *',
    timeoutMs: 120_000,
    fn: async () => {
      const { kickWorkforceBuild } = await import('./workforce-build-kick');
      return kickWorkforceBuild('scheduled-job');
    },
  },

  // weekly-done-clear: Sunday 07:00 America/New_York — soft-archive all done
  // tasks (sets archived_at, never hard-deletes). Idempotent: a second run in
  // the same week is a no-op. Disable with DISABLE_WEEKLY_DONE_CLEAR=1.
  {
    name: 'weekly-done-clear',
    expr: WEEKLY_DONE_CLEAR_CRON_EXPR,
    timezone: WEEKLY_DONE_CLEAR_CRON_TIMEZONE,
    fn: async () => {
      const result = await runWeeklyDoneClear();
      console.log(
        result.skippedReason
          ? `[cron] weekly-done-clear: skipped — ${result.skippedReason}`
          : `[cron] weekly-done-clear: archived ${result.archivedCount} done task(s)`,
      );
      return result;
    },
  },

  // db-retention: 03:40 daily America/New_York — age out append-only diagnostic
  // rows (presentation_stage_timings, sse_event_log, events, task_activities) so
  // the database stops growing without bound. Never touches tasks, task_events,
  // task_deliverables, persona/SOP tables or job_liveness, and never deletes a
  // row belonging to a live card. Bounded batches under a 60s budget; no VACUUM.
  // Disable with DISABLE_DB_RETENTION=1.
  {
    name: 'db-retention',
    expr: DB_RETENTION_CRON_EXPR,
    timezone: DB_RETENTION_CRON_TIMEZONE,
    fn: async () => {
      const result = await runDbRetention();
      console.log(
        result.skippedReason
          ? `[cron] db-retention: skipped — ${result.skippedReason}`
          : `[cron] db-retention: ${formatDbRetentionSummary(result)}`,
      );
      // MR-31: return the result so wrap() sees skippedReason and records the
      // job_liveness tick as 'disabled' rather than a false-green 'ok'.
      return result;
    },
  },

  // lss-control-review: 1st of each month at 08:00 America/New_York — monthly
  // Lean Six Sigma control-style review: defect/rework/waste summary + narrative
  // written to lss_control_reviews + Live Feed event + recommendations on grade drop.
  // Idempotent per calendar month. Disable with DISABLE_LSS_CONTROL_REVIEW=1.
  {
    name: 'lss-control-review',
    expr: LSS_CONTROL_REVIEW_CRON_EXPR,
    timezone: LSS_CONTROL_REVIEW_CRON_TIMEZONE,
    fn: async () => {
      const result = await runLssControlReview();
      console.log(
        result.skippedReason
          ? `[cron] lss-control-review: skipped — ${result.skippedReason}`
          : `[cron] lss-control-review: review ${result.reviewId} written (score=${result.companyScore})`,
      );
    },
  },

  // general-task-recurrence: Sunday 04:30 — cluster tasks that landed in the
  // General Task catch-all dept over the past 30 days. Any cluster ≥4 tasks
  // (>3/month) upserts a 'try' recommendation to stand up a dedicated dept.
  // Idempotent on cluster-signature hash; suppresses dismissed clusters.
  // Disable with DISABLE_GENERAL_TASK_RECURRENCE=1.
  {
    name: 'general-task-recurrence',
    expr: '30 4 * * 0',
    fn: async () => {
      if (
        process.env.DISABLE_GENERAL_TASK_RECURRENCE === '1' ||
        process.env.DISABLE_GENERAL_TASK_RECURRENCE === 'true'
      ) {
        console.log('[cron] general-task-recurrence: DISABLE_GENERAL_TASK_RECURRENCE set, skipping');
        return;
      }
      const result = runGeneralTaskRecurrenceDetection();
      console.log(
        `[cron] general-task-recurrence: scanned ${result.scanned_tasks} tasks, ` +
          `${result.clusters_found} clusters, ` +
          `${result.recommendations_upserted} recommendation(s) upserted ` +
          `(${result.recommendations_created} new)`,
      );
    },
  },

  // port-integrity: daily at 05:15 server local — P1-02 Unit B, item 5.
  // Belt-and-suspenders alongside the launch-time ACK guard in cc-start.sh:
  // that guard stops a NEW drift from ever booting; this catches an ALREADY
  // running process that drifted after boot (e.g. a manually-launched
  // `next start -p 3000` that bypassed cc-start.sh entirely — the residual
  // bypass risk P1-02(b).3 names explicitly). Asserts the actual listen port
  // is the canonical 4000 (live self-probe, not just the env var) and, when
  // the Cloudflare tunnel ingress is readable on this box, that it targets
  // :4000 too. Any mismatch alerts the OPERATOR lane only (MOVE-IN-SILENCE —
  // never the client). Disable with DISABLE_PORT_INTEGRITY_CHECK=1.
  {
    name: 'port-integrity',
    expr: '15 5 * * *',
    fn: async () => {
      if (
        process.env.DISABLE_PORT_INTEGRITY_CHECK === '1' ||
        process.env.DISABLE_PORT_INTEGRITY_CHECK === 'true'
      ) {
        console.log('[cron] port-integrity: DISABLE_PORT_INTEGRITY_CHECK set, skipping');
        return;
      }
      const result = await runPortIntegrityCheck();
      if (result.alerted) {
        console.warn(
          `[cron] port-integrity: DRIFT — listenPort=${result.listenPort} listenPortOk=${result.listenPortOk} ` +
            `tunnelChecked=${result.tunnelChecked} tunnelOk=${result.tunnelOk} (${result.tunnelDetail ?? 'n/a'})`,
        );
      } else {
        console.log(
          `[cron] port-integrity: ok — listenPort=${result.listenPort}, tunnelChecked=${result.tunnelChecked}`,
        );
      }
    },
  },

  // board-hygiene: hourly — P1-06 "nothing stuck on the board". Codifies the
  // five lane SLAs (blocked owner re-ping/escalate, review force-score +
  // qc_starved, done > 30d soft-archive, stale backlog/inbox > 21d nudge +
  // 7d-no-reply soft-archive). NEVER auto-archives a blocked task at any age
  // — see board-hygiene.ts rule 2. Disable with DISABLE_BOARD_HYGIENE=1.
  {
    name: 'board-hygiene',
    expr: BOARD_HYGIENE_CRON,
    fn: async () => {
      const result = await runBoardHygiene();
      if (result.skippedReason) {
        console.log(`[cron] board-hygiene: skipped — ${result.skippedReason}`);
      } else {
        console.log(
          `[cron] board-hygiene: owner-repinged=${result.ownerRepinged}, operator-escalated=${result.operatorEscalated}, ` +
            `review-force-scored=${result.reviewForceScored}, qc-starved=${result.qcStarved}, ` +
            `done-archived=${result.doneArchived}, stale-nudged=${result.staleNudged}, stale-archived=${result.staleArchived}`,
        );
      }
      return result;
    },
  },

  // operator-column-age-digest: daily at 06:45 America/New_York — U102 /
  // C12.3 item 10a. Reads every non-archived task in the nine non-terminal
  // columns, groups by (department, status), and sends ONE batched
  // notifySystem() digest carrying the count + oldest card per non-empty
  // group. Cooldown-guarded (not just cron-gated) so a restart or a double
  // tick on the same day never sends a second copy; an empty board sends
  // nothing. Disable with DISABLE_OPERATOR_COLUMN_AGE_DIGEST=1.
  {
    name: 'operator-column-age-digest',
    expr: OPERATOR_COLUMN_AGE_DIGEST_CRON_EXPR,
    timezone: OPERATOR_COLUMN_AGE_DIGEST_CRON_TIMEZONE,
    fn: async () => {
      const result = await runOperatorColumnAgeDigest();
      if (result.skippedReason) {
        console.log(`[cron] operator-column-age-digest: skipped — ${result.skippedReason}`);
      } else {
        console.log(
          `[cron] operator-column-age-digest: sent — ${result.departmentCount} department(s), ${result.totalTasks} task(s)`,
        );
      }
    },
  },

  // social-cycle: every 5 minutes — F07/F17 (W3 union migration 139). THE
  // durable weekly invitation cycle: per company, ensure the client-local
  // week's cycle row, send the invitation through the theme-intake outbox,
  // fire bounded reminders, apply cutoff dispositions, roll next week. SHORT
  // row-at-a-time work. Also claims the F17 engine-ownership record (one
  // active scheduler owner per company; legacy cron names become superseded)
  // and stamps next_run_at so the ONB forwarding adapters VERIFY the durable
  // engine owns the schedule. RESTORED (F21/WF13): the W3 integration dropped
  // these entries from the JOBS array while keeping the modules — a box
  // booted with no weekly cycle runner. Disable with DISABLE_SOCIAL_CYCLE=1.
  {
    name: 'social-cycle',
    expr: SOCIAL_CYCLE_CRON,
    fn: async () => {
      // Mainline kill-switch pattern (general-task-recurrence / port-integrity /
      // model-refresh / env-audit): '1' || 'true', inside the job fn.
      if (
        process.env.DISABLE_SOCIAL_CYCLE === '1' ||
        process.env.DISABLE_SOCIAL_CYCLE === 'true'
      ) {
        console.log('[cron] social-cycle: DISABLE_SOCIAL_CYCLE set, skipping');
        return { skippedReason: 'disabled' };
      }
      const senders = makeOutboxSenders();
      const result = await runSocialCycleSweep({ send: senders.send, sendReminder: senders.sendReminder });
      // F17: the durable engine asserts ownership + a future schedule each
      // tick. next_run_at = now + cadence (the next node-cron tick window).
      claimEngineOwnership(new Date(Date.now() + 5 * 60_000).toISOString());
      recordOwnershipTick(new Date(Date.now() + 5 * 60_000).toISOString());
      if (result.invited || result.reminded || result.cutoffs || result.nextCycles || result.errors) {
        console.log(
          `[cron] social-cycle: scanned ${result.scanned}, invited ${result.invited}, reminded ${result.reminded}, ` +
            `cutoffs ${result.cutoffs}, next ${result.nextCycles}, errors ${result.errors}`,
        );
      }
      return result;
    },
  },
  // social-expiry-recovery: every 5 minutes — F35 backoff loop (W3 union).
  // Retries TRANSIENT expiry rows on their backoff ladder; authentication/
  // scope rows wait for reconnection (never blind-retried). The asset-repair
  // branch runs inside the same tick via the asset sweep with a plain
  // fetcher. Restore rationale identical to social-cycle above (F21/WF13).
  {
    name: 'social-expiry-recovery',
    expr: '*/5 * * * *',
    fn: async () => {
      // Mainline kill-switch pattern (see social-cycle above).
      if (
        process.env.DISABLE_SOCIAL_EXPIRY_RECOVERY === '1' ||
        process.env.DISABLE_SOCIAL_EXPIRY_RECOVERY === 'true'
      ) {
        console.log('[cron] social-expiry-recovery: DISABLE_SOCIAL_EXPIRY_RECOVERY set, skipping');
        return { skippedReason: 'disabled' };
      }
      const result = await runExpiryRecoverySweep();
      if (result.retried || result.recovered || result.awaiting_reconnect) {
        console.log(
          `[cron] social-expiry-recovery: scanned ${result.scanned}, retried ${result.retried}, ` +
            `recovered ${result.recovered}, awaiting_reconnect ${result.awaiting_reconnect}`,
        );
      }
      return result;
    },
  },
  // hq-retention: once per minute — B06 age-only bounded retention sweep for
  // the Company Headquarters tables (migration 169, B01). Caps at 500 rows
  // per family per run; receipts first per S6 ("cleanup first removes expired
  // receipts"). Kill flag lives inside runHqRetention (DISABLE_HQ_RETENTION):
  // on skip it returns skippedReason and wrap() records the tick 'disabled',
  // never a false-green 'ok' — same contract as db-retention (MR-31).
  {
    name: 'hq-retention',
    expr: HQ_RETENTION_CRON_EXPR,
    fn: async () => {
      const result = await runHqRetention();
      console.log(
        result.skippedReason
          ? `[cron] hq-retention: skipped — ${result.skippedReason}`
          : `[cron] hq-retention: ${formatHqRetentionSummary(result)}`,
      );
      return result;
    },
  },
  // hq-chat-reconcile: once per minute — B13 bounded stale-turn
  // reconciliation for SPEC S9 durable turns. One pass, at most 500 rows;
  // a missing HQ schema is zero work ('schema_absent'), never an exception.
  // No correlation probe is passed here: V07 has not verified the exact
  // gateway method/correlation fields in the installed version, so per B13's
  // own contract the job runs probeless and bounded-window expiry ends turns
  // `unresolved` rather than guessing a gateway API. wrap() sees skippedReason
  // and records 'disabled', never a false-green 'ok'.
  {
    name: 'hq-chat-reconcile',
    expr: HQ_CHAT_RECONCILE_CRON,
    fn: async () => {
      const result = await runHqChatReconcile({ now: () => Date.now() });
      if (result.skippedReason) {
        console.log(`[cron] hq-chat-reconcile: skipped — ${result.skippedReason}`);
      } else if (
        result.expiredToReconciling.length > 0 ||
        result.provenReplied.length > 0 ||
        result.unresolved.length > 0
      ) {
        console.log(
          `[cron] hq-chat-reconcile: scanned ${result.scanned}, ` +
            `to-reconciling ${result.expiredToReconciling.length}, ` +
            `replied ${result.provenReplied.length}, unresolved ${result.unresolved.length}`,
        );
      }
      return result;
    },
  },

  // owner-morning-report: every 10 minutes, and the job itself decides. The
  // plan's 07:30 local send (section 10) is checked against
  // OWNER_MORNING_REPORT_TIME; a tick before it, inside quiet hours, or after
  // the day's one send does nothing. The claim is an `events` row keyed on the
  // client's local date, so a restart or a double tick never sends twice.
  // Disable with DISABLE_OWNER_MORNING_REPORT=1.
  {
    name: 'owner-morning-report',
    expr: OWNER_MORNING_REPORT_CRON_EXPR,
    fn: async () => {
      const result = await runOwnerMorningReport();
      if (result.skippedReason) {
        console.log(`[cron] owner-morning-report: skipped — ${result.skippedReason}`);
      } else {
        console.log(`[cron] owner-morning-report: sent to ${result.sent} channel(s)`);
      }
      return result;
    },
  },
  // ufa-tick: every 15 minutes — F52/F50. Runs Skill 86's tick script (F50) with
  // no model in the loop, then its pending-commands script (F09) for every
  // client with a funnel run. Kill switch: DISABLE_UFA_TICK=1. A missing engine
  // script answers "disabled" (a skippedReason, recorded as 'disabled') and
  // nothing is started.
  { name: 'ufa-tick', expr: '*/15 * * * *', timeoutMs: 600_000, fn: runFunnelTick },
  // funnel-cloud-sync: every minute — F119. Pulls the app's events after the
  // stored point with the box's signed read_events call, hands each one to
  // F52's storeFunnelEvent, then stores the point. Kill switch:
  // DISABLE_FUNNEL_CLOUD_SYNC=1 (skippedReason "disabled"). No OpenClaw call.
  {
    name: 'funnel-cloud-sync',
    expr: FUNNEL_CLOUD_SYNC_CRON,
    fn: async () => {
      const result = await syncFunnelCloudEvents({ trigger: 'minute' });
      if (result.skippedReason) {
        console.log(`[cron] funnel-cloud-sync: skipped — ${result.skippedReason}`);
      } else if (result.status === 'unreachable' || result.status === 'refused' || result.status === 'error') {
        console.log(`[cron] funnel-cloud-sync: ${result.status}${result.error ? ` — ${result.error}` : ''}`);
      } else if (result.pulled > 0) {
        console.log(
          `[cron] funnel-cloud-sync: pulled ${result.pulled}, stored ${result.stored}, ` +
            `replayed ${result.replayed}, moved ${result.moved}`,
        );
      }
      return result;
    },
  },
];

/** Test-only accessor: hand back a job's `fn` so a test can call it directly
 *  without registering any timer. Never used by the scheduler itself. */
export function __jobFnForTests(name: string) {
  return JOBS.find((j) => j.name === name)?.fn;
}

/**
 * Register every job. Safe to call multiple times.
 */
/**
 * The one operator-facing log line for a board-jobs-watchdog tick, or null when
 * there is nothing true to say. Pure, exported, and tested — because every
 * defect this function has had was a defect in a SENTENCE, and a sentence is
 * only checkable if something can call it.
 *
 * A job an operator switched off is a STANDING STATE, not an event. Logging it
 * on every 2-minute tick wrote the same line ~720 times a day and filled the pm2
 * error log on boxes where the sweeps are disabled on purpose — the noise that
 * hides the one line that matters. It is therefore logged on the FIRST
 * observation and then only when the SET of switched-off jobs changes. Silence
 * (NOT RUNNING) is a live fault and still warns on every tick.
 *
 * TWO FALSE STATEMENTS THIS FIXES, both in the old suffix:
 *
 *   WARM-UP. Right after a start every liveness row reads silent, so
 *     `staleJobs` is non-empty and `alerted` is false, and the line came out as
 *     "NOT RUNNING — intake-advance, qc-review-sweep (cooldown, already
 *     alerted)". Both halves were untrue: nothing had alerted, and the jobs had
 *     not stopped — they had not started yet. runBoardJobsWatchdog() has already
 *     logged the honest boot line ("that is a boot and not a stall") by the time
 *     it returns this status, so there is nothing left to say and this returns
 *     null.
 *   UNAVAILABLE. `alerted` is also false when the notification could not be
 *     sent at all, and "already alerted" is the opposite of what happened: NOBODY
 *     was told. That case now says so, which is the difference between an
 *     operator ignoring a duplicate and an operator learning their alerting is
 *     down.
 */
export function boardJobsWatchdogLogLine(
  result: BoardJobsWatchdogRunResult,
  offChanged: boolean,
): string | null {
  if (result.notificationStatus === 'warmup') return null;
  const parts: string[] = [];
  if (result.staleJobs.length > 0) parts.push(`NOT RUNNING — ${result.staleJobs.join(', ')}`);
  if (result.disabledJobs.length > 0 && offChanged) parts.push(`SWITCHED OFF — ${result.disabledJobs.join(', ')}`);
  if (result.selfRestart && result.selfRestart !== 'none') parts.push(`self-restart: ${result.selfRestart}`);
  if (parts.length === 0) return null;
  const suffix = result.alerted
    ? ' (alerted)'
    : result.notificationStatus === 'unavailable'
      ? ' (NOT alerted — the notification channel is unavailable)'
      : ' (cooldown, already alerted)';
  return `[cron] board-jobs-watchdog: ${parts.join(' | ')}${suffix}`;
}

export function registerCronJobs(): RegisteredJob[] {
  if (alreadyRegistered()) {
    return listJobs();
  }

  for (const job of JOBS) {
    if (!cron.validate(job.expr)) {
      console.error(`[cron] invalid expression for ${job.name}: ${job.expr}`);
      continue;
    }
    const scheduleOptions: { name: string; timezone?: string; noOverlap: boolean } = { name: job.name, noOverlap: true };
    if (job.timezone) scheduleOptions.timezone = job.timezone;
    cron.schedule(job.expr, wrap(job.name, job.fn, job.timeoutMs), scheduleOptions);
  }

  markRegistered();
  const registered = listJobs();
  console.log(
    '[cron] Cron jobs registered:',
    registered.map((j) => j.name).join(', ')
  );

  // F6 OBSERVABILITY: announce the stale-task-sweep kill-flag state on EVERY
  // boot — ENABLED or DISABLED, and by which source. Before this, a sweep that
  // a deploy silently RE-ENABLED (operator's emergency stop dropped => the
  // escalation flood returns) produced no log line at all, and a sweep left
  // DISABLED indefinitely (stuck tasks rot un-escalated) only whispered once
  // per tick. Never throws — observability must not be able to break boot.
  logKillFlagBanner();

  return registered;
}

/**
 * List currently registered jobs with their next-run timestamps. Returns the
 * jobs in the order they were defined regardless of node-cron's internal map
 * ordering.
 */
export function listJobs(): RegisteredJob[] {
  const tasks = cron.getTasks();
  const byName = new Map<string, ScheduledHandle>();
  tasks.forEach((task) => {
    const handle = task as unknown as ScheduledHandle;
    if (handle.name) byName.set(handle.name, handle);
  });

  return JOBS.map((j) => {
    const handle = byName.get(j.name);
    let nextRun: string | null = null;
    try {
      const next = handle?.getNextRun?.() ?? null;
      nextRun = next ? next.toISOString() : null;
    } catch {
      nextRun = null;
    }
    return { name: j.name, cron: j.expr, nextRun };
  });
}
