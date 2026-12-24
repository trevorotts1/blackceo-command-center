/**
 * QC Review Sweep — catch tasks stuck in the `review` column.
 *
 * Problem: tasks that arrived in `review` before the QC scorer was wired to the
 * agent-completion / execution-watcher paths never had `runQCOnReview()` called.
 * They rot in the Review/QC column indefinitely because no scorer ever fires.
 *
 * This job runs every 2 minutes and scores any `review` task that has NOT
 * received a `qc_review` event in the last 10 minutes. `runQCOnReview` already
 * guards `status === 'review'` internally, so calling it on an already-processed
 * task is a safe no-op.
 *
 * PROVIDER-DOWN DEFERRAL (Point 6 fix 1): a task the QC scorer parked with a
 * [QC-DEFERRED-PROVIDER-DOWN] marker (a key is configured but the provider was
 * down) is NOT human-required — it must be auto-rescored as soon as the provider
 * returns. Such markers are excluded from the 10-minute "recently scored" block
 * and instead governed by a SHORTER retry window (QC_DEFERRED_RETRY_MINUTES,
 * default 5), so QC recovers fast on a blip without hammering a still-down
 * provider. When the provider is back the re-score produces an `llm` result and
 * the task flows through the normal pass / fail / reroute path.
 *
 * NO-KEY TERMINAL (QC-02): a keyless box can NEVER auto-advance review→done. To
 * stop re-scoring such a task every ~10 min forever, the QC scorer escalates it
 * ONCE (after QC_HEURISTIC_NO_KEY_MAX_PASSES passes, default 3) to a terminal
 * [QC-HEURISTIC-FINAL] "needs-key / manual-promote" state. This sweep excludes
 * that marker PERMANENTLY (no time window) — distinct from [QC-DEFERRED-PROVIDER-
 * DOWN], which keeps retrying. The card stays board-visible in Review / QC for a
 * human to manually promote (or to add an LLM key, which re-enables scoring).
 *
 * JUDGE-FAILURE TERMINAL: the deferral above retries on the assumption the
 * provider RETURNS. When that assumption is false it retried forever and told no
 * one — one live board sat SIX DAYS because the judge (a REASONING model) was
 * starved by a 300-token completion budget, answered with EMPTY content, and the
 * scorer called that "provider-down". The scorer now bounds the deferrals
 * (QC_JUDGE_FAILURE_MAX_PASSES, default 12 ≈ 1h at the 5-min cadence) and then
 * escalates ONCE to a terminal [QC-JUDGE-FAILED-FINAL] naming the OBSERVED
 * failure (unreachable vs empty vs malformed), the judge model, and the exact
 * endpoint it dialled. This sweep excludes THAT marker PERMANENTLY too — it is
 * the escalated "a human must look at the judge" state, and re-scoring it would
 * just restore the silent loop the bound exists to kill.
 *
 * The terminal marker is deliberately NOT named "…PROVIDER-DOWN-FINAL": on the
 * real incident the provider was UP the whole time. An escalation that asserts a
 * guessed category is what cost the six days in the first place.
 *
 * IDENTICAL-RESULT LOOP DETECTOR (LOOP-FIX-20260827 — the never-again
 * guarantee): the terminal escalations above (QC-HEURISTIC-FINAL,
 * QC-JUDGE-FAILED-FINAL) and the QC-UNROUTEABLE immediate-block (qc-scorer.ts)
 * cover every KNOWN zombie shape. This is the defensive backstop for an
 * UNKNOWN one: if the QC_RESULT_LOOP_THRESHOLD (default 3) most recent failing
 * `llm`-scored task_qc_results rows for a task are IDENTICAL (same score,
 * passed, scoring_path), re-scoring it again cannot produce a different
 * outcome — the task is blocked instead, with one loud [QC-LOOP-DETECTED]
 * escalation, before runQCOnReview is even called for that tick. Scoped to
 * scoring_path='llm' ONLY: 'heuristic' rows are deliberately identical across
 * passes by design (deterministic heuristic over unchanged content) and
 * already have their own dedicated, bounded escape hatches above — this
 * detector must never preempt those.
 *
 * Disable: DISABLE_QC_REVIEW_SWEEP=1
 *
 * Structure mirrors weekly-done-clear.ts / general-task-recurrence.ts.
 */

import { parseDbTime, queryAll, queryOne, sqlTime, timeNow } from '@/lib/db';
import { runQCOnReview, blockTaskForQC, classifyQCBlockAudience } from '@/lib/qc-scorer';

/**
 * How many of the most recent failing IDENTICAL `llm` QC results (same score,
 * passed, scoring_path) trigger the loop-detector block. Override with
 * QC_RESULT_LOOP_THRESHOLD; minimum 2 (a threshold of 1 would block on a
 * single result, which is the un-reroutable path's job, not the loop
 * detector's). Default 3.
 */
export const QC_RESULT_LOOP_THRESHOLD = Math.max(
  2,
  parseInt(process.env.QC_RESULT_LOOP_THRESHOLD || '3', 10) || 3,
);

/**
 * The judge-heal canary is a real judge call. A still-dead judge used to cost
 * one failing call EVERY tick (every 2 minutes); it now costs at most one every
 * QC_JUDGE_HEAL_INTERVAL_MINUTES (default 30). A healed card still opens the
 * gate for the rest inside the same tick that heals it.
 */
let lastJudgeHealAttemptMs = 0;
const judgeHealIntervalMs = () =>
  Math.max(1, parseInt(process.env.QC_JUDGE_HEAL_INTERVAL_MINUTES || '30', 10) || 30) * 60_000;

/** Test-only: forget the last heal attempt so the next tick may run the canary. */
export function __resetJudgeHealClock(): void {
  lastJudgeHealAttemptMs = 0;
}

interface QCResultLoopRow {
  score: number;
  passed: number;
  scoring_path: string;
}

/**
 * When the work currently under review began. QC rows older than this are the
 * card's HISTORY, not evidence of a loop.
 *
 * v7.6.43 made `task_qc_results.passed` honest, which had the side effect of
 * leaving repaired cards carrying real `passed=0` rows from the false-fail era.
 * On a live box those three identical rows tripped the loop detector the moment
 * the card was re-queued — before the scorer ever ran — so a card that had just
 * been repaired could never be re-scored to prove it. A loop is a claim about
 * the CURRENT attempt repeating itself, so the window starts at the later of
 * the newest execution and the newest departure from `blocked`. Each source is
 * read independently: a pre-migration box missing either table simply
 * contributes no boundary, and with no boundary at all the whole history counts
 * exactly as it did before.
 */
function currentAttemptBoundaryMs(taskId: string): number {
  const marks: number[] = [];
  try {
    const row = queryOne<{ at: string | null }>(
      'SELECT MAX(created_at) AS at FROM task_executions WHERE task_id = ?', [taskId],
    );
    const ms = parseDbTime(row?.at);
    if (!Number.isNaN(ms)) marks.push(ms);
  } catch { /* no task_executions on this box — contributes no boundary */ }
  try {
    const row = queryOne<{ at: string | null }>(
      "SELECT MAX(created_at) AS at FROM task_events WHERE task_id = ? AND from_status = 'blocked'", [taskId],
    );
    const ms = parseDbTime(row?.at);
    if (!Number.isNaN(ms)) marks.push(ms);
  } catch { /* no task_events on this box — contributes no boundary */ }
  return marks.length ? Math.max(...marks) : NaN;
}

/**
 * Returns the shared (score, passed, scoring_path) triple when the most
 * most recent `threshold` failing task_qc_results rows for `taskId` are all
 * identical AND all scored via the `llm` path, else null. Never throws — a query failure
 * (pre-migration DB, missing table) is treated as "no loop detected" so the
 * detector can never itself block a task.
 */
export function detectIdenticalQCResultLoop(
  taskId: string,
  threshold: number = QC_RESULT_LOOP_THRESHOLD,
): QCResultLoopRow | null {
  try {
    const boundary = currentAttemptBoundaryMs(taskId);
    // Filtered here rather than in SQL: `scored_at` and `created_at` are written
    // in two different formats across this codebase, so they are compared
    // through parseDbTime, never lexicographically. A card has a handful of QC
    // rows; reading them all and slicing is cheaper than getting that wrong.
    const rows = queryAll<QCResultLoopRow & { scored_at: string }>(
      `SELECT score, passed, scoring_path, scored_at FROM task_qc_results
       WHERE task_id = ? AND passed = 0
       ORDER BY scored_at DESC, id DESC`,
      [taskId],
    ).filter((r) => Number.isNaN(boundary) || parseDbTime(r.scored_at) > boundary)
      .slice(0, threshold);
    if (rows.length < threshold) return null;
    const [first, ...rest] = rows;
    if (first.scoring_path !== 'llm') return null;
    const allIdentical = rest.every(
      (r) => r.score === first.score && r.passed === first.passed && r.scoring_path === first.scoring_path,
    );
    return allIdentical ? first : null;
  } catch {
    return null;
  }
}

/**
 * QC result scalars live in task_qc_results; its diagnostic text is persisted
 * in the matching [QC-AUTO] qc_review event. Return the newest failing
 * diagnostic message, if one exists, without letting an event-query problem
 * interfere with the loop detector's safe fallback.
 */
function getLatestFailingQCDiagnosticText(taskId: string): string | null {
  try {
    const row = queryOne<{ message: string }>(
      `SELECT message FROM events
       WHERE task_id = ?
         AND type = 'qc_review'
         AND message LIKE '[QC-AUTO]%'
         AND message LIKE '%FAIL%'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [taskId],
    );
    return row?.message?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * A task whose N most recent failing QC results are identical cannot be fixed
 * by re-scoring it again — block it for the same OWNER/SYSTEM audience
 * classification used by the QC reroute-cap path instead.
 * Returns true only when the block actually landed (false on a lost CAS race,
 * in which case the caller should still skip re-scoring this tick).
 */
async function handleQCResultLoopDetected(
  taskId: string,
  taskTitle: string,
  loop: QCResultLoopRow,
  threshold: number,
): Promise<boolean> {
  const task = queryOne<{ description: string | null }>(
    'SELECT description FROM tasks WHERE id = ?',
    [taskId],
  );
  const summary = `identical result ${threshold}+ times in a row (score ${loop.score.toFixed(1)}/10, passed=${loop.passed}, path=${loop.scoring_path})`;
  const diagnosticText = getLatestFailingQCDiagnosticText(taskId);
  // The [QC-AUTO] message contains the persisted reason/gaps from the most
  // recent failing result. Keep the loop summary last for audit context; if
  // historical data has no diagnostic event, retain the existing fallback.
  const classifierInput = diagnosticText ? [diagnosticText, summary] : [summary];
  const audience = classifyQCBlockAudience(classifierInput);
  const needs = audience === 'SYSTEM'
    ? `System fix required: QC has produced the ${summary} without the task ever advancing. Investigate the scorer/routing for this task before re-enabling scoring.`
    : `Owner action required: the quality check gave the same result ${threshold} times in a row, so this task was paused. Reply here to unblock or reassign.`;

  return blockTaskForQC({
    taskId,
    taskTitle,
    taskDescription: task?.description ?? null,
    fromStatus: 'review',
    actor: 'qc-review-sweep',
    attempts: null, // distinct guard from the qc-scorer reroute cap — leave it untouched
    gaps: [summary],
    needs,
    audience,
    blockReason: `qc_result_loop_detected: ${summary}`,
    timelineEventMessage: `[QC-LOOP-BLOCKED] Task "${taskTitle}" re-scored ${threshold}+ times with an IDENTICAL result (score ${loop.score.toFixed(1)}/10, passed=${loop.passed}, path=${loop.scoring_path}) — QC re-scoring is stuck. Blocked for ${audience === 'SYSTEM' ? 'system' : 'owner'} review.`,
    escalationMessage: `[QC-LOOP-DETECTED] "${taskTitle}" has been re-scored ${threshold}+ times with an IDENTICAL result (score ${loop.score.toFixed(1)}/10, passed=${loop.passed}, path=${loop.scoring_path}) and never advanced. This is a QC loop — investigate the scorer output / routing for this task before clearing the block.`,
  });
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface QCReviewSweepResult {
  scanned: number;
  scored: number;
  ranAt: string;
  skippedReason?: string;
  /** Tasks blocked this tick by the identical-result loop detector (never rescored). */
  loopBlocked?: number;
}

// ── Main sweep ───────────────────────────────────────────────────────────────

/**
 * Scan `review` tasks that have no recent (≤10 min) `qc_review` event and
 * call `runQCOnReview()` for each. Fire-and-forget safe; any per-task error
 * is caught internally by `runQCOnReview` and leaves the task in review.
 */
export async function runQCReviewSweep(): Promise<QCReviewSweepResult> {
  const ranAt = timeNow();

  if (
    process.env.DISABLE_QC_REVIEW_SWEEP === '1' ||
    process.env.DISABLE_QC_REVIEW_SWEEP === 'true'
  ) {
    return { scanned: 0, scored: 0, ranAt, skippedReason: 'DISABLE_QC_REVIEW_SWEEP env is set' };
  }

  // Provider-down deferred tasks retry on a SHORTER cadence than the general
  // 10-minute window (default 5 min; QC_DEFERRED_RETRY_MINUTES-overridable) so QC
  // recovers quickly once the scorer is back, without hammering a still-down one.
  const deferredRetryMin = Math.max(
    1,
    parseInt(process.env.QC_DEFERRED_RETRY_MINUTES || '5', 10) || 5,
  );

  // Select review tasks that haven't been QC'd in the last 10 minutes.
  // The NOT EXISTS guard prevents double-scoring tasks that are already being
  // processed by a concurrent webhook call. A [QC-DEFERRED-PROVIDER-DOWN] marker
  // is a qc_review event but must NOT count toward that 10-minute block — it is
  // governed by the shorter deferred-retry window instead so it is re-scored the
  // moment the window elapses (auto-rescore on provider recovery).
  //
  // FIX 39 ENGINE-OWNED EXCLUSION: a `build_deck_phase` card is owned by the
  // deck pipeline (the engine writes its own phase attestations and re-dispatches
  // its own phases). It must never enter this sweep — QC judging it can only
  // produce false [QC-AF-I14] fails and blocks the engine never asked for. The
  // runQCOnReview gate carries the same guard (defense in depth: a card that
  // arrives via the PATCH path still gets one idempotent [QC-ENGINE-OWNED]
  // event and no score), but excluding it here keeps the engine-owned card out
  // of the candidate set entirely.
  //
  // QC-02 PERMANENT EXCLUSION: a keyless box escalates a stuck no-key task ONCE
  // to a terminal [QC-HEURISTIC-FINAL] "needs-key / manual-promote" state (see
  // qc-scorer). Such a task can NEVER auto-advance, so re-scoring it every 10 min
  // forever is pure churn — exclude it PERMANENTLY (no time window). This is kept
  // DISTINCT from [QC-DEFERRED-PROVIDER-DOWN], which KEEPS retrying on the short
  // cadence because a key exists and the provider is expected to return.
  const stuckRows = queryAll<{ id: string; title: string }>(
    `SELECT t.id, t.title
     FROM tasks t
     WHERE t.status = 'review'
       AND t.archived_at IS NULL
       AND COALESCE(t.source, '') NOT IN ('build_deck_phase', 'ad-to-text-system')
       AND NOT EXISTS (
         SELECT 1 FROM events e
         WHERE e.task_id = t.id
           AND e.type = 'qc_review'
           AND e.message LIKE '%[QC-HEURISTIC-FINAL]%'
       )
       AND NOT EXISTS (
         SELECT 1 FROM events e
         WHERE e.task_id = t.id
           AND e.type = 'qc_review'
           AND e.message LIKE '%[QC-JUDGE-FAILED-FINAL]%'
       )
       AND NOT EXISTS (
         SELECT 1 FROM events e
         WHERE e.task_id = t.id
           AND e.type = 'qc_review'
           AND e.message NOT LIKE '%[QC-DEFERRED-PROVIDER-DOWN]%'
           AND ${sqlTime('e.created_at')} >= datetime('now', '-10 minutes')
       )
       AND NOT EXISTS (
         SELECT 1 FROM events e
         WHERE e.task_id = t.id
           AND e.type = 'qc_review'
           AND e.message LIKE '%[QC-DEFERRED-PROVIDER-DOWN]%'
           AND ${sqlTime('e.created_at')} >= datetime('now', ?)
       )
     ORDER BY t.updated_at ASC
     LIMIT ?`,
    [
      `-${deferredRetryMin} minutes`,
      Math.max(1, parseInt(process.env.QC_REVIEW_SWEEP_BATCH || '25', 10) || 25),
    ],
  );

  // HEAL: a card parked at [QC-JUDGE-FAILED-FINAL] because its judge MODEL was
  // gone (new marker [JUDGE-MODEL-GONE], or a legacy 404/410 in the detail) is
  // re-scored once a working judge exists (configured one fixed, or the box
  // default model via the scorer's fallback). One canary card per tick: only a
  // real `llm` verdict opens the gate for the rest, so a still-dead judge costs
  // one failing call per tick, not one per card.
  const healRows = queryAll<{ id: string; title: string }>(
    `SELECT t.id, t.title
     FROM tasks t
     WHERE t.status = 'review'
       AND t.archived_at IS NULL
       AND COALESCE(t.source, '') NOT IN ('build_deck_phase', 'ad-to-text-system')
       AND NOT EXISTS (
         SELECT 1 FROM events e WHERE e.task_id = t.id AND e.type = 'qc_review'
           AND e.message LIKE '%[QC-HEURISTIC-FINAL]%'
       )
       AND EXISTS (
         SELECT 1 FROM events e WHERE e.task_id = t.id AND e.type = 'qc_review'
           AND e.message LIKE '%[QC-JUDGE-FAILED-FINAL]%'
           AND (e.message LIKE '%[JUDGE-MODEL-GONE]%' OR e.message LIKE '%failed: 410%' OR e.message LIKE '%failed: 404%')
       )
     ORDER BY t.updated_at ASC`,
    [],
  );
  if (healRows.length > 0 && Date.now() - lastJudgeHealAttemptMs >= judgeHealIntervalMs()) {
    lastJudgeHealAttemptMs = Date.now();
    let healed = 0;
    for (const row of healRows) {
      try {
        const r = await runQCOnReview(row.id);
        if (!r || r.scoringPath !== 'llm') break; // judge still dead — stop after the canary
        healed++;
      } catch (err) {
        console.error(`[qc-review-sweep] Error re-scoring judge-failed task ${row.id}:`, (err as Error).message);
        break;
      }
    }
    if (healed > 0) console.log(`[qc-review-sweep] Healed ${healed} judge-model-gone card(s) — judge works again`);
  }

  if (stuckRows.length === 0) {
    return { scanned: 0, scored: 0, ranAt };
  }

  console.log(`[qc-review-sweep] Found ${stuckRows.length} stuck review task(s) — scoring now`);

  let scored = 0;
  let loopBlocked = 0;
  for (const row of stuckRows) {
    try {
      // LOOP-FIX-20260827: check for an identical-result loop BEFORE spending
      // another scoring pass. If the last QC_RESULT_LOOP_THRESHOLD results are
      // already identical, re-scoring again cannot change the outcome — block
      // the task and skip the score entirely this tick (whether or not the
      // block lands, the point is to STOP rescoring, so we never fall through
      // to runQCOnReview below).
      const loop = detectIdenticalQCResultLoop(row.id);
      if (loop) {
        const landed = await handleQCResultLoopDetected(row.id, row.title, loop, QC_RESULT_LOOP_THRESHOLD);
        if (landed) {
          loopBlocked++;
          console.warn(
            `[qc-review-sweep] Task "${row.title}" (${row.id}): IDENTICAL-RESULT LOOP detected ` +
              `(${QC_RESULT_LOOP_THRESHOLD}x score ${loop.score.toFixed(1)}/10, passed=${loop.passed}, path=${loop.scoring_path}) — BLOCKED, not rescored`,
          );
        } else {
          console.warn(`[qc-review-sweep] Task "${row.title}" (${row.id}): loop detected but block lost a race (task already left review) — skipping rescore this tick anyway`);
        }
        continue;
      }

      const result = await runQCOnReview(row.id);
      if (result !== null) {
        scored++;
        // B9: the previous string logged 'FAIL→backlog' for EVERY non-pass, but a
        // heuristic (no-key / provider-down) score does NOT move the task — it
        // STAYS in review for human promotion. Only an `llm` fail reroutes. Report
        // the outcome the task actually took so the operator log is truthful.
        const outcome = result.pass
          ? 'PASS→done'
          : result.scoringPath === 'heuristic'
            ? 'HELD in review (heuristic — human review required)'
            : 'FAIL→reroute';
        console.log(
          `[qc-review-sweep] Task "${row.title}" (${row.id}): ` +
            `score ${result.score.toFixed(1)}/10 — ${outcome}`,
        );
      }
    } catch (err) {
      console.error(`[qc-review-sweep] Error scoring task ${row.id}:`, (err as Error).message);
    }
  }

  return { scanned: stuckRows.length, scored, ranAt, loopBlocked };
}
