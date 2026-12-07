/**
 * BU-23 (WF-023) — the TypeScript half of the ONE reader for "is the interview
 * complete" (interface contract, 01-BUILD-SPEC.md section 2.3).
 *
 * The Python reader is the onboarding repository's `scripts/interview_status.py`.
 * This module is a port of the same decision table, not a second opinion: both
 * are driven by ONE fixture file, `tests/fixtures/interview-status-cases.json`
 * (the same bytes live in the onboarding repository), so the two tables cannot
 * drift without a test going red on one side.
 *
 * PLAIN MODULE, ON PURPOSE: it imports nothing from Next.js, touches no request
 * object and takes an already-parsed build-state. That is what lets
 * `gate-status/route.ts`, a server action and a job all ask the same question,
 * and what lets the Command Center's task routing (`isWorkforceProvisioned`)
 * import it without pulling the framework in. The ONE file it reads is the
 * completion receipt, and only when a caller does not hand one in (DEC6 DONE-B,
 * mirroring DONE-A's `interview_receipt.py`).
 *
 * States, in decision order:
 *   BUILT        completionVerification.status === "verified"
 *   BUILDING     interviewComplete true and the build has started
 *                (confirmationsComplete true, or a departments[] entry is
 *                pending / building / done)
 *   COMPLETE     an interview completion receipt exists, or interviewComplete true
 *   PLACEHOLDER  companyMode "standard-placeholder" with standardPlaceholder.status "active"
 *   DECLARED     the caller says its declarations table holds a row
 *   READY        the gate's complete-check passes (gate facts supplied by caller)
 *   IN_PROGRESS  the gate holds at least one answer, or interviewProgress
 *                .lastQuestionNumber is above 0
 *   NOT_STARTED  none of the above
 *   UNDETERMINED the caller could not read the state file — NEVER reported as
 *                NOT_STARTED
 *
 * COMPLETE, BUILDING and BUILT behave identically for every consumer; the split
 * exists for reports only.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveWorkspaceDir } from './paths';

/** Filenames DONE-A's `scripts/interview_receipt.py` writes; keep the two in step. */
const RECEIPT_NAME = 'interview-completion-receipt.json';
const ROOT_RECEIPT_NAME = '.interview-completion-receipt.json';

export type InterviewStatusName =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'READY'
  | 'COMPLETE'
  | 'BUILDING'
  | 'BUILT'
  | 'PLACEHOLDER'
  | 'DECLARED'
  | 'UNDETERMINED';

/** Gate facts the READY rule needs. Omit them when the caller cannot read the gate. */
export interface InterviewGateFacts {
  answers: number;
  missingRequired: readonly string[];
}

export interface InterviewStatusOptions {
  /** The caller's declarations table holds a row for this company. */
  declared?: boolean;
  /** Parsed gate facts, or null/omitted when the gate state could not be read. */
  gate?: InterviewGateFacts | null;
  /** The caller could not read the build-state file. */
  unreadable?: boolean;
  /**
   * The completion receipt, parsed. Left undefined the receipt for this box is
   * looked up on disk (DONE-A `scripts/interview_receipt.py` writes it); pass a
   * parsed object to supply one, or `null` to say there is none. A receipt is
   * the record that survives a lost, moved or rewritten state file, so it
   * decides COMPLETE before the flag — but never invents BUILT or BUILDING,
   * which need facts only the build-state holds.
   */
  receipt?: Record<string, unknown> | null;
}

/** Every place DONE-A's `interview_receipt.py` may have written. Most specific first. */
function receiptCandidates(): string[] {
  const root =
    process.env.OPENCLAW_ROOT ||
    process.env.OC_CONFIG ||
    process.env.OC_ROOT ||
    path.join(os.homedir(), '.openclaw');
  const found = [path.join(resolveWorkspaceDir(), 'company-discovery', RECEIPT_NAME)];
  if (process.env.OPENCLAW_WORKSPACE_PATH) {
    found.unshift(path.join(process.env.OPENCLAW_WORKSPACE_PATH, 'company-discovery', RECEIPT_NAME));
  }
  found.push(path.join(root, ROOT_RECEIPT_NAME));
  return found;
}

/** The first receipt found on disk, or null. Never throws. */
export function readCompletionReceipt(): Record<string, unknown> | null {
  for (const candidate of receiptCandidates()) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* absent or unreadable is "no receipt here", never an error state */
    }
  }
  return null;
}

/**
 * States in which the dashboard shell lock is open (2.3, "Shell lock (shell
 * reachable)"). DECLARED opens the shell but is never interview completion.
 */
export const SHELL_LOCK_STATES: readonly InterviewStatusName[] = [
  'COMPLETE',
  'BUILDING',
  'BUILT',
  'PLACEHOLDER',
  'DECLARED',
];

const BUILDING_DEPARTMENT_STATUSES = ['pending', 'building', 'done'];

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function count(value: unknown): number {
  if (typeof value === 'boolean') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value !== 'string') return 0;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The decision table. Same order as the Python reader; same fixture. */
export function interviewStatus(
  buildState: unknown,
  options: InterviewStatusOptions = {},
): InterviewStatusName {
  const build = record(buildState);
  if (record(build.completionVerification).status === 'verified') return 'BUILT';
  // A receipt outlives the state file, so it is the FIRST rule after BUILT.
  // `undefined` means "look for one"; `null` means the caller checked and there
  // is none (which is how the shared fixture says "no receipt"). Same order as
  // the onboarding reader's state_of().
  const receipt = options.receipt === undefined
    ? (options.unreadable === true ? null : readCompletionReceipt())
    : options.receipt;
  const complete =
    build.interviewComplete === true || build.interview_complete === true || receipt !== null;
  if (complete) {
    const departments = Array.isArray(build.departments) ? build.departments : [];
    const started =
      build.confirmationsComplete === true ||
      departments.some((entry) =>
        BUILDING_DEPARTMENT_STATUSES.includes(String(record(entry).status ?? '')),
      );
    return started ? 'BUILDING' : 'COMPLETE';
  }
  if (options.unreadable === true) return 'UNDETERMINED';
  if (
    build.companyMode === 'standard-placeholder' &&
    record(build.standardPlaceholder).status === 'active'
  ) {
    return 'PLACEHOLDER';
  }
  if (options.declared === true) return 'DECLARED';
  const gate = options.gate;
  if (gate && Array.isArray(gate.missingRequired) && gate.missingRequired.length === 0) {
    if (typeof gate.answers === 'number') return 'READY';
  }
  if (count(gate?.answers) > 0 || count(record(build.interviewProgress).lastQuestionNumber) > 0) {
    return 'IN_PROGRESS';
  }
  return 'NOT_STARTED';
}

/** True for the states in which the interview shell lock is open. */
export function opensShell(status: InterviewStatusName): boolean {
  return SHELL_LOCK_STATES.includes(status);
}
