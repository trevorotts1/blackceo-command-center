/**
 * Durable, tenant-scoped interview-completion evidence.
 *
 * The canonical interview files live in the host's effective workspace. When
 * that workspace is missing (isolated HOME, restore, move), a completed owner
 * must not be shown the false 'interview is not yet complete' state. This
 * module keeps a small, append-only DB record bound to the EXACT resolved
 * tenant triplet: tenantId + companyId + installationId.
 *
 * It is not a transcript, QC/build result, prior-completion attestation, or a
 * bypass. It records only a completed observation from an accepted source:
 *   build-state (interviewComplete:true), completion-receipt, complete-latch,
 *   or an explicit owner-session recovery attestation.
 *
 * Rules:
 *   - first write wins; INSERT OR IGNORE only -- never delete/downgrade;
 *   - an exact-triple match is required; another tenant never sees it;
 *   - never copy transcript/answers; only digest + small metadata;
 *   - new/incomplete users have no row and keep the existing false path;
 *   - evidence still answers after the workspace files disappear.
 */
import { createHash } from 'node:crypto';
import { queryOne, run } from '@/lib/db';

export type CompletionEvidenceKind =
  | 'build-state'
  | 'completion-receipt'
  | 'complete-latch'
  | 'owner-recovery';

export interface CompletionEvidenceScope {
  tenantId: string;
  companyId: string;
  installationId: string;
}

export interface InterviewCompletionEvidence extends CompletionEvidenceScope {
  ownerSubject: string | null;
  evidenceKind: CompletionEvidenceKind;
  evidenceSha256: string;
  evidenceRef: string;
  observedAt: string;
  recordedAt: string;
  recordedBy: string;
  details: string;
}

export interface CompletionEvidenceInput {
  evidenceKind: CompletionEvidenceKind;
  evidenceSha256: string;
  evidenceRef: string;
  observedAt?: string;
  recordedAt?: string;
  recordedBy?: string;
  ownerSubject?: string | null;
  details?: Record<string, unknown>;
}

const KINDS: readonly CompletionEvidenceKind[] = [
  'build-state', 'completion-receipt', 'complete-latch', 'owner-recovery',
];
const SHA256 = /^[a-f0-9]{64}$/;

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256OfEvidence(value: unknown): string {
  return sha(JSON.stringify(value));
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function assertScope(scope: CompletionEvidenceScope): void {
  if (!scope || !nonEmpty(scope.tenantId) || !nonEmpty(scope.companyId) || !nonEmpty(scope.installationId)) {
    throw new Error('completion evidence requires a complete tenant scope');
  }
}

const SELECT_COLUMNS = 'tenant_id AS tenantId, company_id AS companyId, ' +
  'installation_id AS installationId, owner_subject AS ownerSubject, ' +
  'evidence_kind AS evidenceKind, evidence_sha256 AS evidenceSha256, ' +
  'evidence_ref AS evidenceRef, observed_at AS observedAt, recorded_at AS recordedAt, ' +
  'recorded_by AS recordedBy, details';

function rowFrom(row: any): InterviewCompletionEvidence | null {
  if (!row) return null;
  return {
    tenantId: row.tenantId,
    companyId: row.companyId,
    installationId: row.installationId,
    ownerSubject: row.ownerSubject ?? null,
    evidenceKind: row.evidenceKind as CompletionEvidenceKind,
    evidenceSha256: row.evidenceSha256,
    evidenceRef: row.evidenceRef,
    observedAt: row.observedAt,
    recordedAt: row.recordedAt,
    recordedBy: row.recordedBy,
    details: row.details ?? '{}',
  };
}

/** The durable evidence for this EXACT tenant scope; null when none exists. Throws if DB is unavailable. */
export function completionEvidence(scope: CompletionEvidenceScope): InterviewCompletionEvidence | null {
  assertScope(scope);
  const row = queryOne<Record<string, unknown>>(
    'SELECT ' + SELECT_COLUMNS + ' FROM interview_completion_evidence ' +
    'WHERE tenant_id=? AND company_id=? AND installation_id=?',
    [scope.tenantId, scope.companyId, scope.installationId],
  );
  return rowFrom(row);
}

/** Record positive evidence once. Returns the original row if one already exists. */
export function recordCompletionEvidence(
  scope: CompletionEvidenceScope,
  input: CompletionEvidenceInput,
): InterviewCompletionEvidence {
  assertScope(scope);
  if (!KINDS.includes(input.evidenceKind)) throw new Error('unsupported completion evidence kind');
  if (!SHA256.test(input.evidenceSha256)) throw new Error('evidenceSha256 must be 64 lowercase hex');
  if (!nonEmpty(input.evidenceRef)) throw new Error('evidenceRef is required');
  const now = new Date().toISOString();
  const details = JSON.stringify(input.details ?? {});
  run(
    'INSERT OR IGNORE INTO interview_completion_evidence ' +
      '(tenant_id, company_id, installation_id, owner_subject, evidence_kind, ' +
      'evidence_sha256, evidence_ref, observed_at, recorded_at, recorded_by, details) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [scope.tenantId, scope.companyId, scope.installationId, input.ownerSubject ?? null,
     input.evidenceKind, input.evidenceSha256, input.evidenceRef,
     input.observedAt ?? now, input.recordedAt ?? now,
     input.recordedBy ?? 'system:completion-evaluator', details],
  );
  const saved = completionEvidence(scope);
  if (!saved) throw new Error('interview completion evidence was not saved');
  return saved;
}

/** Build evidence from canonical build-state ONLY when it says interviewComplete:true. */
export function evidenceFromBuildState(buildState: unknown): CompletionEvidenceInput | null {
  if (!buildState || typeof buildState !== 'object' || Array.isArray(buildState)) return null;
  const state = buildState as Record<string, unknown>;
  if (state.interviewComplete !== true) return null;
  const digest = sha256OfEvidence(buildState);
  const qc = state.interviewQc && typeof state.interviewQc === 'object'
    ? state.interviewQc as Record<string, unknown> : {};
  return {
    evidenceKind: 'build-state',
    evidenceSha256: digest,
    evidenceRef: 'build-state:interviewComplete:true:sha256:' + digest,
    details: {
      interviewCompletedAt: typeof state.interviewCompletedAt === 'string' ? state.interviewCompletedAt : null,
      interviewQcStatus: typeof qc.status === 'string' ? qc.status : null,
      departmentCount: Array.isArray(state.departments) ? state.departments.length : null,
    },
  };
}

/** Build evidence from a completion receipt document. */
export function evidenceFromReceipt(receipt: unknown): CompletionEvidenceInput | null {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const r = receipt as Record<string, unknown>;
  if (Object.keys(r).length === 0) return null;
  const digest = sha256OfEvidence(receipt);
  return {
    evidenceKind: 'completion-receipt',
    evidenceSha256: digest,
    evidenceRef: 'completion-receipt:sha256:' + digest,
    details: {
      when: typeof r.when === 'string' ? r.when : null,
      how: typeof r.how === 'string' ? r.how : null,
      qualityVerdict: typeof r.qualityVerdict === 'string' ? r.qualityVerdict : null,
      companyName: typeof r.companyName === 'string' ? r.companyName : null,
    },
  };
}

/** Build evidence from the command-center completion latch. */
export function evidenceFromLatch(latch: unknown): CompletionEvidenceInput | null {
  if (!latch || typeof latch !== 'object' || Array.isArray(latch)) return null;
  const l = latch as Record<string, unknown>;
  if (l.interviewComplete !== true) return null;
  const digest = sha256OfEvidence(latch);
  return {
    evidenceKind: 'complete-latch',
    evidenceSha256: digest,
    evidenceRef: 'complete-latch:sha256:' + digest,
    details: {
      interviewCompletedAt: typeof l.interviewCompletedAt === 'string' ? l.interviewCompletedAt : null,
      latchedAt: typeof l.latchedAt === 'string' ? l.latchedAt : null,
    },
  };
}

/** Explicit owner-session recovery: evidence sha must be 64 hex; no source copy, no flag write. */
export function recordOwnerRecoveryEvidence(
  scope: CompletionEvidenceScope,
  input: { evidenceSha256: string; evidenceRef: string; recordedBy: string; ownerSubject?: string | null },
): InterviewCompletionEvidence {
  assertScope(scope);
  return recordCompletionEvidence(scope, {
    evidenceKind: 'owner-recovery',
    evidenceSha256: input.evidenceSha256,
    evidenceRef: input.evidenceRef,
    recordedBy: input.recordedBy,
    ownerSubject: input.ownerSubject ?? null,
    details: { recoveredBy: input.recordedBy },
  });
}

/** Explicit legacy reconciliation from a completed pre-stamp build-state. */
export function reconcileLegacyCompletionEvidence(
  scope: CompletionEvidenceScope,
  legacyBuildState: unknown,
  opts: { ownerSubject?: string | null; observedAt?: string } = {},
): InterviewCompletionEvidence {
  assertScope(scope);
  const state = legacyBuildState as Record<string, unknown> | null;
  if (!state || state.interviewComplete !== true) {
    throw new Error('legacy evidence does not say interviewComplete: true');
  }
  for (const key of ['tenantId', 'companyId', 'installationId'] as const) {
    const stamped = state[key];
    if (typeof stamped === 'string' && stamped.length > 0 && stamped !== scope[key]) {
      throw new Error('legacy evidence belongs to a different tenant');
    }
  }
  const built = evidenceFromBuildState(state);
  if (!built) throw new Error('legacy evidence is not a completion state');
  return recordCompletionEvidence(scope, {
    ...built,
    evidenceKind: 'owner-recovery',
    evidenceRef: built.evidenceRef + ':legacy-reconcile',
    ownerSubject: opts.ownerSubject ?? null,
    observedAt: opts.observedAt,
    recordedBy: 'system:legacy-reconcile',
    details: { ...(built.details ?? {}), reconciledFrom: 'legacy-build-state' },
  });
}
