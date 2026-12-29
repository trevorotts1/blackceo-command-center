/**
 * presentation-engine-resume.ts — Item 19 (FIX-PLAN): resume a parked
 * presentation run from the board, truthfully.
 *
 * THE CONTRACT:
 *   * A run folder is one of two kinds (runner/engine_switch.py may_start):
 *     a folder with RUN.json belongs to the NEW slide maker (runner/); a
 *     folder with only state.json was started by the old slide maker, which
 *     onboarding #5110 removed — it can only be started again as a new deck,
 *     in engine_switch.OLD_DECK_WORDS.
 *   * A new run is resumed through the SAME door the on-box poller uses for
 *     a new-maker run (presentation-intake-poll.sh):
 *       python -m runner.doors.openclaw start --run-dir <run_dir>
 *     through presentation-engine-launcher.ts. The door keeps a live runner
 *     alive (answers its pid) and otherwise starts `python -m runner.runner
 *     --run-dir <run_dir>` detached; the runner picks the run up from its
 *     own ledger. No second resume mechanism is invented here, and this
 *     module never writes run state and never moves the board task — a
 *     board-side status flip would be a fabricated state change.
 *   * The result is read back from the run's own record: after a successful
 *     start the run's state (RUN.json, or state.json on an old box) is
 *     re-read until the park the engine recorded is actually gone (or it
 *     re-parked, or reached a terminal — a consumed resume), and THAT state
 *     is what the caller renders.
 *   * Every refusal is surfaced with its reason: unbound run, unavailable
 *     binding, no run state, old deck (the old slide maker is gone),
 *     terminal run (DONE / ABANDONED / STOPPED), not parked, the new
 *     maker's runner not found, and the door's own refusal output verbatim.
 *
 *   * Which scripts folder: the four-candidate order in the launcher module
 *     (PRESENTATION_ENGINE_SCRIPTS_DIR, the run's recorded
 *     `engine_origin.package_dir`, the department scripts folder under the
 *     OpenClaw workspace, the vendored working directory), each counted
 *     only when it carries the new maker's runner. The new runner records
 *     no engine version (runner/run_folder.py RunFolder.create writes run,
 *     title, created, state, asked, mode, models only), so there is no
 *     recorded digest to compare; the outcome names the folder and the
 *     interpreter that were used.
 *
 * SERVER-ONLY. Never import from a 'use client' module.
 */

import { existsSync } from 'fs';
import path from 'path';
import {
  engineStateIsParked,
  getTaskEngineView,
  type TaskEngineView,
} from '@/lib/presentation-engine-state';
import {
  launchEngineResume,
  readEngineOrigin,
  resolveEngineScriptsDirDetail,
  resolvePipelineInterpreter,
} from '@/lib/presentation-engine-launcher';

/**
 * runner/engine_switch.py OLD_DECK_WORDS, word for word: the one sentence
 * every door on the box gives for a deck the older slide maker started.
 */
export const OLD_DECK_WORDS =
  'This deck was started by the older slide maker, which is no longer installed, ' +
  'so it must be started again as a new deck.';

export type ResumeOutcome =
  | {
      kind: 'resumed';
      detail: string;
      view: TaskEngineView;
      /** The engine directory the dispatch ran from. */
      scriptsDir: string;
      /** The interpreter the dispatch ran under. */
      interpreter: string;
    }
  | {
      kind: 'dispatched_pending';
      detail: string;
      view: TaskEngineView;
      scriptsDir: string;
      interpreter: string;
    }
  | {
      kind: 'refused';
      code:
        | 'run_unbound'
        | 'run_unavailable'
        | 'no_engine_state'
        | 'old_deck'
        | 'engine_terminal'
        | 'not_parked'
        | 'runner_not_found'
        | 'launcher_refused';
      refusal: string;
      view: TaskEngineView | null;
    };

const DEFAULT_SETTLE_MS = 15_000;
const SETTLE_POLL_MS = 250;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Resume the parked engine run bound to a board task.
 *
 * `settleMs` bounds how long the call waits for the spawned engine's own
 * state write to land before answering `dispatched_pending` (the dispatch
 * succeeded; the state has not caught up — reported as exactly that,
 * never as a completed resume). Tests pass a small settle bound or a
 * launcher stub that settles the state synchronously.
 */
export async function resumeParkedEngineRun(
  taskId: string,
  opts?: { settleMs?: number },
): Promise<ResumeOutcome> {
  const view = getTaskEngineView(taskId);

  if (view.resolution.kind === 'unavailable') {
    return {
      kind: 'refused',
      code: 'run_unavailable',
      refusal: `${view.resolution.detail} ${view.resolution.remediation}`,
      view,
    };
  }
  if (!view.runDir) {
    return {
      kind: 'refused',
      code: 'run_unbound',
      refusal:
        view.resolution.kind === 'unbound'
          ? view.resolution.remediation
          : 'No presentation run directory is available for this task.',
      view,
    };
  }
  // A folder with only state.json was started by the old slide maker, which
  // onboarding #5110 removed. Nothing on the box can resume it: it can only be
  // started again as a new deck (runner/engine_switch.py OLD_DECK_WORDS).
  const hasRunJson = existsSync(path.join(view.runDir, 'RUN.json'));
  if (!hasRunJson && existsSync(path.join(view.runDir, 'state.json'))) {
    return {
      kind: 'refused',
      code: 'old_deck',
      refusal: OLD_DECK_WORDS,
      view,
    };
  }
  if (!view.state) {
    return {
      kind: 'refused',
      code: 'no_engine_state',
      refusal:
        'This job has no run state (RUN.json or state.json) in its run directory, so there is no parked run to resume. ' +
        'A job that failed before the engine started is recovered through the pre-engine recovery path, not this action.',
      view,
    };
  }
  if (
    view.state.terminal === 'DONE' ||
    view.state.terminal === 'ABANDONED' ||
    view.state.terminal === 'STOPPED'
  ) {
    return {
      kind: 'refused',
      code: 'engine_terminal',
      refusal: `The engine records this run as ${view.state.terminal}; a terminal run cannot be resumed.`,
      view,
    };
  }
  if (!engineStateIsParked(view.state)) {
    return {
      kind: 'refused',
      code: 'not_parked',
      refusal:
        'The engine state for this run is not parked (no blocked record, terminal is ' +
        `${view.state.terminal ?? 'not set'}); there is nothing to resume.`,
      view,
    };
  }

  // Which scripts folder and which interpreter: the four-candidate order in
  // the launcher module (env, recorded package dir, department folder,
  // vendored cwd), each counted only when it carries the new maker's runner
  // (runner/runner.py + runner/engine_switch.py).
  const origin = readEngineOrigin(view.runDir);
  const engine = resolveEngineScriptsDirDetail(process.env, process.cwd(), {
    recordedPackageDir: origin?.packageDir ?? null,
  });
  if (!engine) {
    return {
      kind: 'refused',
      code: 'runner_not_found',
      refusal:
        "The presentation slide maker's runner was not found on this box (checked PRESENTATION_ENGINE_SCRIPTS_DIR, the scripts folder recorded in the run state, the department scripts folder under the OpenClaw workspace, and the Command Center directory for runner/runner.py); the resume cannot be dispatched.",
      view,
    };
  }

  const scriptsDir = engine.dir;
  const interpreter = resolvePipelineInterpreter(process.env).path;
  const dispatchLine = ` The resume ran the slide maker at ${scriptsDir} under ${interpreter}.`;

  const before = {
    blockedAt: view.state.blocked?.at ?? null,
    resumeHistoryCount: view.state.resumeHistoryCount,
    terminal: view.state.terminal,
  };

  const launch = await launchEngineResume(view.runDir, scriptsDir, interpreter);
  if (launch.exitCode !== 0) {
    return {
      kind: 'refused',
      code: 'launcher_refused',
      refusal:
        launch.output ||
        `The slide maker refused the resume (exit ${launch.exitCode ?? 'unknown'}) with no output.`,
      view: getTaskEngineView(taskId),
    };
  }

  // The door started the new runner detached. The resume is REAL only when
  // the run's own state shows it: the park cleared, a resume-history entry
  // appended, or a fresh park at a new stamp (a consumed resume that
  // re-parked further along). Poll the state briefly; the runner's startup
  // writes land within its first seconds.
  const settleMs = opts?.settleMs ?? DEFAULT_SETTLE_MS;
  const deadline = Date.now() + settleMs;
  for (;;) {
    const fresh = getTaskEngineView(taskId);
    if (fresh.state) {
      const consumed =
        !engineStateIsParked(fresh.state) ||
        fresh.state.resumeHistoryCount > before.resumeHistoryCount ||
        (fresh.state.blocked?.at ?? null) !== before.blockedAt ||
        fresh.state.terminal !== before.terminal;
      if (consumed) {
        return {
          kind: 'resumed',
          detail:
            (engineStateIsParked(fresh.state)
              ? 'The engine consumed the resume and re-parked; the card shows the new park from the engine state.'
              : 'The engine consumed the resume; the park is cleared in the engine state.') +
            dispatchLine,
          view: fresh,
          scriptsDir,
          interpreter,
        };
      }
    }
    if (Date.now() >= deadline) {
      return {
        kind: 'dispatched_pending',
        detail:
          'The slide maker accepted the resume and started the runner, but the run state still shows the same state. ' +
          'Nothing was changed on the board; the card updates from the engine state as it lands.' +
          dispatchLine,
        view: fresh,
        scriptsDir,
        interpreter,
      };
    }
    await sleep(SETTLE_POLL_MS);
  }
}
