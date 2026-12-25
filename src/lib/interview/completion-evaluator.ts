/**
 * ONE shared evaluator for the returning-owner interview completion answer.
 *
 * Used by /api/interview/state, /api/interview/gate-status and the
 * refreshInterviewGate server action so those surfaces cannot disagree: the
 * old state route ignored the completion receipt/latch, while gate-status
 * honoured them. It also folds in durable tenant-scoped completion evidence
 * whose canonical workspace files have gone missing (isolated HOME, restore).
 *
 * Completion is terminal. A canonical completion state/receipt/latch is
 * recorded once into interview_completion_evidence (only after a non-mismatched
 * state identity), and from then on survives an absent/unreadable workspace.
 * A mismatched or legacy-unbound state never opens; a missing/incomplete user
 * stays locked. `unreadable` is an outcome, not `not complete`: routes return
 * 503 with retryable:true; the banner hides itself; middleware stays locked.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readBuildStateOutcome } from '@/lib/interview/seam';
import { readCompletionReceipt } from '@/lib/interview/interview-status';
import { resolveWorkspaceDir } from '@/lib/interview/paths';
import { classifyStateIdentity } from '@/lib/interview/state-identity';
import {
  completionEvidence,
  evidenceFromBuildState,
  evidenceFromLatch,
  evidenceFromReceipt,
  recordCompletionEvidence,
  type CompletionEvidenceScope,
  type InterviewCompletionEvidence,
} from './completion-evidence';

export type SelfStateIdentity =
  | 'scoped'
  | 'unstamped'
  | 'mismatched'
  | 'absent'
  | 'legacy-unbound';

export interface SelfCompletionEvaluation {
  scope: CompletionEvidenceScope;
  stateOutcome: 'ok' | 'absent' | 'unreadable';
  stateIdentity: SelfStateIdentity;
  buildState: any;
  buildInterviewComplete: boolean;
  buildCompleted: boolean;
  receipt: Record<string, unknown> | null;
  latch: unknown;
  latchPresent: boolean;
  canonicalInterviewComplete: boolean;
  durableEvidence: InterviewCompletionEvidence | null;
  evidenceUnavailable: boolean;
  interviewComplete: boolean;
  completionSource: 'build-state' | 'completion-receipt' | 'complete-latch' | 'owner-recovery' | 'none';
  priorCompletionUnavailable: boolean;
  retryable: boolean;
}

const ID_FIELDS = ['tenantId', 'companyId', 'installationId'] as const;

function nestedVerificationVerdict(
  state: any,
  scope: CompletionEvidenceScope,
): 'matches' | 'mismatched' | 'legacy-unbound' | 'absent' {
  const v = state?.commandCenterTenantVerification;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'absent';
  const fields = ID_FIELDS.filter((key) => typeof v[key] === 'string' && v[key].trim());
  if (fields.length === 0) return 'absent';
  if (fields.every((key) => v[key] === scope[key])) return 'matches';
  // The pre-tenant-stamp shape (self/default/local) is a legacy placeholder,
  // NOT a tenant binding. Do not silently accept it: require owner recovery.
  if (v.tenantId === 'self' && v.companyId === 'default' && v.installationId === 'local') {
    return 'legacy-unbound';
  }
  return 'mismatched';
}

export function readCompletionLatch(): unknown {
  const p = path.join(resolveWorkspaceDir(), '.interview-complete-latch.json');
  try {
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readLatchPresent(latch: unknown): boolean {
  return !!latch && typeof latch === 'object' && (latch as any).interviewComplete === true;
}

export function evaluateSelfInterviewCompletion(
  scope: CompletionEvidenceScope,
  opts: { subject?: string | null; record?: boolean; priorCompletionUnavailable?: boolean } = {},
): SelfCompletionEvaluation {
  const outcome = readBuildStateOutcome();
  const state: any = outcome.state;
  const live = state?.interviewComplete;
  const buildCompleted = typeof state?.buildCompletedAt === 'string' && state.buildCompletedAt.trim() !== '';

  let stateIdentity: SelfStateIdentity;
  if (!state) {
    stateIdentity = 'absent';
  } else {
    stateIdentity = classifyStateIdentity(state, scope) as SelfStateIdentity;
    // Nested commandCenterTenantVerification only matters for an UNSTAMPED
    // state. If the top-level stamps are all present and match this tenant, a
    // stale nested legacy block must not invalidate a legitimately scoped state.
    if (stateIdentity === 'unstamped') {
      const nested = nestedVerificationVerdict(state, scope);
      if (nested === 'mismatched') stateIdentity = 'mismatched';
      else if (nested === 'legacy-unbound') stateIdentity = 'legacy-unbound';
    }
  }
  const blockedByIdentity = stateIdentity === 'mismatched' || stateIdentity === 'legacy-unbound';

  const receipt = readCompletionReceipt();
  const latch = readCompletionLatch();
  const latchPresent = readLatchPresent(latch);

  // Canonical sources, combined the same way gate-status always has:
  //   live interviewComplete:true OR completion receipt OR latch (only when the
  //   live flag is not a boolean). A present-and-foreign identity blocks them.
  let canonicalInterviewComplete = false;
  if (!blockedByIdentity) {
    if (outcome.outcome === 'ok' && live === true) canonicalInterviewComplete = true;
    if (receipt !== null) canonicalInterviewComplete = true;
    if (!canonicalInterviewComplete && latchPresent && typeof live !== 'boolean') canonicalInterviewComplete = true;
  }

  let durableEvidence: InterviewCompletionEvidence | null = null;
  let evidenceUnavailable = false;
  try {
    durableEvidence = completionEvidence(scope);
  } catch {
    evidenceUnavailable = true;
  }

  let recorded = false;
  if (opts.record !== false && canonicalInterviewComplete && durableEvidence === null && !evidenceUnavailable) {
    let candidate = null as ReturnType<typeof evidenceFromBuildState>;
    if (outcome.outcome === 'ok' && live === true) candidate = evidenceFromBuildState(state);
    if (!candidate && receipt !== null) candidate = evidenceFromReceipt(receipt);
    if (!candidate && latchPresent) candidate = evidenceFromLatch(latch);
    if (candidate) {
      try {
        durableEvidence = recordCompletionEvidence(scope, {
          ...candidate,
          ownerSubject: opts.subject ?? null,
          recordedBy: opts.subject ?? 'system:completion-evaluator',
        });
        recorded = true;
      } catch {
        // Best effort: canonical completion still answers this request.
      }
    }
  }

  const interviewComplete = canonicalInterviewComplete || durableEvidence !== null;
  let completionSource: SelfCompletionEvaluation['completionSource'] = 'none';
  if (durableEvidence && !canonicalInterviewComplete) completionSource = durableEvidence.evidenceKind;
  else if (canonicalInterviewComplete) {
    if (outcome.outcome === 'ok' && live === true) completionSource = 'build-state';
    else if (receipt !== null) completionSource = 'completion-receipt';
    else completionSource = 'complete-latch';
  }

  return {
    scope,
    stateOutcome: outcome.outcome,
    stateIdentity,
    buildState: state,
    buildInterviewComplete: live === true,
    buildCompleted: blockedByIdentity ? false : buildCompleted,
    receipt,
    latch,
    latchPresent,
    canonicalInterviewComplete,
    durableEvidence,
    evidenceUnavailable,
    interviewComplete,
    completionSource,
    priorCompletionUnavailable: opts.priorCompletionUnavailable === true,
    // Any incomplete read is unavailable, never a definitive 'not complete':
    // an unreadable state, an evidence-store failure, or a priorCompletion DB
    // outage all mean the caller must retry rather than see the banner lie.
    retryable: !interviewComplete && (
      outcome.outcome === 'unreadable' || evidenceUnavailable || opts.priorCompletionUnavailable === true
    ),
  };
}
