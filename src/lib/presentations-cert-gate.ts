/**
 * presentations-cert-gate.ts — FIX C: enforce the deck no-skip proof at the board.
 *
 * The onboarding-side prove-deck.py emits a PROCESS-CERTIFICATE (a sha256) for a
 * deck run. This pure decision function is what makes that proof ENFORCED: a
 * presentations task can reach its terminal state (`done`) ONLY with a matching
 * `process_certificate_sha`. Extracted from the PATCH /api/tasks/[id] route so
 * it is unit-testable without spinning the full Next.js handler.
 *
 * CONTRACT (single-valued, self-consistent): a completed deck closes via task
 * `status='done'` + a matching `process_certificate_sha`. `'delivered'` is a
 * NOTE the onboarding caller may record, NOT a task status — it is deliberately
 * NOT a terminal status here, because it is NOT a member of the authoritative
 * TaskStatus enum in src/lib/validation.ts (a PATCH of status='delivered' is
 * rejected with a 400 by the schema before it ever reaches this gate). The
 * terminal-status set below MUST stay a SUBSET of that enum — enforced by
 * tests/unit/presentations-cert-contract.test.ts so no orphan can recur.
 *
 * Decision matrix (only when the task is presentations AND moving to a terminal
 * state it is not already in):
 *   • no stored cert AND none presented        → REQUIRED  (must run prove-deck.py)
 *   • a cert already registered on the task     → the mover MUST present the SAME
 *                                                 sha (anti-spoof) → else MISMATCH
 *                                                 / REQUIRED
 *   • a valid sha presented, none stored        → PASS, and persist it as the
 *                                                 certificate of record
 */

import fs from 'fs';
import path from 'path';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { getRunBinding, withinApprovedRoots } from '@/lib/presentation-run-bindings';
import { operatorPresentationRunDir } from '@/lib/presentation-run-roots';
import {
  getActiveReceipt,
  proofRegistryEnabled,
} from '@/lib/presentation-proof-registry';

/** The registry-leg gate's own result shape (structural, keeps this module's
 * pure contract decoupled from the registry's imports at type level). */
export interface CompletionProofLegResult {
  applies: boolean;
  ok: boolean;
  code?: 'process_certificate_required' | 'process_proof_required' | 'process_proof_stale';
  error?: string;
  remediation?: string;
}

/**
 * The terminal status(es) a presentations task may transition INTO under the
 * no-skip proof rule. SINGLE-VALUED by contract: a completed deck closes via
 * `status='done'` + a matching `process_certificate_sha`. This set MUST remain
 * a SUBSET of the authoritative TaskStatus enum in src/lib/validation.ts — the
 * subset invariant is asserted by tests/unit/presentations-cert-contract.test.ts
 * so an orphan status (e.g. the removed `'delivered'`, which the schema rejects
 * with a 400) can never recur and silently strand a card off any terminal state.
 * Exported for that contract test.
 */
export const PRESENTATIONS_TERMINAL_STATUSES = new Set(['done']);

export interface PresentationsGateInput {
  /** task.department (canonical or label) — canonicalized internally. */
  department: string | null | undefined;
  /** the task's CURRENT status. */
  currentStatus: string | null | undefined;
  /** the status the PATCH is trying to set. */
  targetStatus: string | null | undefined;
  /** the cert already registered on the task (tasks.process_certificate_sha). */
  storedCert: string | null | undefined;
  /** the cert presented in the PATCH body. */
  providedCert: string | null | undefined;
}

export interface PresentationsGateResult {
  /** true when this is a presentations terminal transition the gate governs. */
  applies: boolean;
  /** true when the transition is allowed. */
  ok: boolean;
  code?: 'process_certificate_required' | 'process_certificate_mismatch';
  error?: string;
  remediation?: string;
  /** a newly-presented cert to persist on the task when ok (null = nothing new). */
  persistCert?: string | null;
}

/**
 * The shape prove-deck.py emits: hashlib.sha256(...).hexdigest() -> 64 lowercase
 * hex characters. Exported so the route, the schema test and the contract test
 * all measure against ONE definition instead of three copies of a regex.
 */
export const PROCESS_CERTIFICATE_SHA_RE = /^[0-9a-f]{64}$/;

/**
 * Normalise AND validate. A value that is not a sha256 digest is treated as
 * ABSENT, never as a certificate -- so it can neither satisfy the gate nor be
 * persisted as the certificate of record (U033 / audit E3).
 */
function normCert(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim().toLowerCase();
  if (!t.length) return null;
  return PROCESS_CERTIFICATE_SHA_RE.test(t) ? t : null;
}

// ── U32 (R43) — the ledger says done; the board never blocks ────────────────
// The new runner writes RUN.json, units.json and ledger.jsonl in the run folder.
// When the ledger says every unit is done (and its file is on disk), the card
// closes WITHOUT a certificate. The certificate is still recorded when present.
// An unbound task, a missing/incomplete ledger, or any read error returns false,
// so the existing certificate/proof gate stays in force.

const RUN_LEDGER_DONE_EVENTS = new Set(['done', 'skipped_done']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readRunJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** A non-empty regular file strictly inside the run folder, or null. */
function fileInsideRun(runDir: string, rel: unknown): string | null {
  if (typeof rel !== 'string' || !rel) return null;
  try {
    const root = fs.realpathSync(runDir);
    const target = fs.realpathSync(path.resolve(root, rel));
    if (!target.startsWith(root + path.sep)) return null;
    const stat = fs.statSync(target);
    return stat.isFile() && stat.size > 0 ? target : null;
  } catch {
    return null;
  }
}

/**
 * True when the run folder's ledger says the whole run is finished:
 *   1. units.json has units, and every one is state "done" with its file on disk;
 *   2. else ledger.jsonl's last line for each unit is done/skipped_done with its
 *      file on disk;
 *   3. else (no unit list at all) RUN.json's state is "done".
 * A unit list that exists and is NOT all done refuses — a stale RUN.json state
 * never overrides an unfinished ledger. Fail-soft: any unreadable input is false.
 */
export function ledgerSaysDone(runDir: string): boolean {
  try {
    if (!fs.statSync(runDir).isDirectory()) return false;

    const units = asRecord(asRecord(readRunJson(path.join(runDir, 'units.json')))?.units);
    if (units && Object.keys(units).length > 0) {
      for (const rec of Object.values(units)) {
        const row = asRecord(rec);
        if (!row || row.state !== 'done' || !fileInsideRun(runDir, row.file)) return false;
      }
      return true;
    }

    const ledgerPath = path.join(runDir, 'ledger.jsonl');
    if (fs.existsSync(ledgerPath)) {
      let raw: string;
      try {
        raw = fs.readFileSync(ledgerPath, 'utf8');
      } catch {
        return false;
      }
      const last = new Map<string, Record<string, unknown>>();
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const rec = asRecord(JSON.parse(line));
          const unit = typeof rec?.unit === 'string' ? rec.unit : '';
          const event = typeof rec?.event === 'string' ? rec.event : '';
          if (rec && unit && event) last.set(unit, rec);
        } catch {
          // a torn or half-written line is skipped, never a crash
        }
      }
      if (last.size > 0) {
        for (const rec of last.values()) {
          if (!RUN_LEDGER_DONE_EVENTS.has(String(rec.event)) || !fileInsideRun(runDir, rec.file)) {
            return false;
          }
        }
        return true;
      }
    }

    return asRecord(readRunJson(path.join(runDir, 'RUN.json')))?.state === 'done';
  } catch {
    return false;
  }
}

/** The run folder for one task: registered binding first, operator convention second. */
export function presentationRunDirForTask(taskId: string): string | null {
  if (!taskId) return null;
  try {
    const binding = getRunBinding(taskId);
    if (binding) {
      const declared = binding.run_root.replace(/^~/, process.env.HOME || '');
      const contained = withinApprovedRoots(declared);
      if (contained.ok && contained.resolved && fs.existsSync(path.join(contained.resolved, 'RUN.json'))) {
        return contained.resolved;
      }
    }
  } catch { /* binding table absent: fall through to the operator run dir */ }
  try {
    const operatorDir = operatorPresentationRunDir(taskId);
    if (fs.existsSync(path.join(operatorDir, 'RUN.json'))) return operatorDir;
  } catch { /* no operator run dir */ }
  return null;
}

/** Ledger-done for the task's own run folder; never another task's. */
export function ledgerDoneForTask(taskId: string): boolean {
  const runDir = presentationRunDirForTask(taskId);
  return runDir ? ledgerSaysDone(runDir) : false;
}

/**
 * PRES-022 — THE single completion gate for a presentations terminal move.
 * Composes, in one place, the two checks every status-changing path must
 * satisfy before `done`:
 *
 *   1. VERIFIED PROOF (registry leg): an ACTIVE verification receipt must be
 *      on record for the task, CURRENT against the artifacts it covered (a
 *      post-proof mutation stales it), and CONSISTENT with the stored
 *      anti-spoof identifier. A bare sha256 digest — however well-formed —
 *      registers nothing and satisfies nothing.
 *   2. ANTI-SPOOF (identifier leg): the legacy evaluatePresentationsDoneGate
 *      contract for the presented-vs-stored identifier, unchanged.
 *
 * Every status-changing route (PATCH, bulk move, QC promotion, webhook
 * epilogue, promote) calls THIS function — no path keeps a private door.
 * The registry leg is fail-closed: an unavailable registry holds the task.
 *
 * Returns the composed decision; `proofGate` carries the registry leg's own
 * code so a route can name whether the refusal was missing proof vs stale
 * proof. Persisting a newly-presented identifier remains the pure function's
 * `persistCert` contract — but under the registry the value persisted is the
 * ACTIVE receipt's identifier (registerVerifiedReceipt writes it), never a
 * client-presented digest alone.
 */
export function evaluatePresentationsCompletionGate(input: {
  taskId: string;
  department: string | null | undefined;
  currentStatus: string | null | undefined;
  targetStatus: string | null | undefined;
  storedCert: string | null | undefined;
  providedCert: string | null | undefined;
}): PresentationsGateResult & { proofGate?: CompletionProofLegResult } {
  const deptCanon =
    canonicalDeptSlug(input.department || '') || (input.department ?? '');
  const isTerminalMove =
    PRESENTATIONS_TERMINAL_STATUSES.has((input.targetStatus ?? '').toString()) &&
    input.currentStatus !== input.targetStatus &&
    deptCanon === 'presentations';

  // ── ANTI-SPOOF leg (mismatch only) ────────────────────────────────────────
  // A presented digest that DIFFERS from the stored one is a re-brand attempt:
  // refused. Presenting nothing is NOT itself a refusal here anymore — under
  // the registry the ACTIVE RECEIPT is the proof of record and the stored
  // identifier is its mirror, so "stored, nothing presented" is the normal
  // completion shape (the QC scorer, bulk and webhook paths present nothing).
  const storedNorm = normCert(input.storedCert);
  const providedNorm = normCert(input.providedCert);
  if (isTerminalMove && storedNorm && providedNorm && providedNorm !== storedNorm) {
    return {
      applies: true,
      ok: false,
      code: 'process_certificate_mismatch',
      error: 'Forbidden: process_certificate_sha does not match the certificate registered for this deck',
      remediation:
        `Present the registered process_certificate_sha, or clear the mismatch with the operator. ` +
        `A presentations card may not re-brand its certificate on a terminal move.`,
    };
  }
  // U32 (R43): when the task's own run ledger says done, the ledger is the proof
  // — the card closes without a certificate (recorded when present).
  if (isTerminalMove && ledgerDoneForTask(input.taskId)) {
    return {
      applies: true,
      ok: true,
      persistCert: providedNorm && providedNorm !== storedNorm ? providedNorm : null,
      proofGate: { applies: true, ok: true },
    };
  }
  // Rollback mode (registry disabled): the pure legacy contract governs verbatim.
  if (!proofRegistryEnabled() || !isTerminalMove) {
    return evaluatePresentationsDoneGate({
      department: input.department,
      currentStatus: input.currentStatus,
      targetStatus: input.targetStatus,
      storedCert: input.storedCert,
      providedCert: input.providedCert,
    });
  }

  // ── VERIFIED PROOF leg (registry): presence + currency + consistency ──────
  const proof = evaluatePresentationsCompletionProofLeg({
    department: input.department,
    activeReceipt: getActiveReceipt(input.taskId),
    storedCert: input.storedCert,
  });
  if (proof.applies && !proof.ok) {
    return {
      applies: true,
      ok: false,
      code: 'process_certificate_required',
      error: proof.error,
      remediation: proof.remediation,
      proofGate: proof,
    };
  }
  // Both legs pass. Under the registry the identifier of record is the ACTIVE
  // receipt's — nothing client-presented is persisted here (the registry
  // already rotated tasks.process_certificate_sha atomically at registration).
  return { applies: true, ok: true, persistCert: null, proofGate: proof };
}

/**
 * The registry proof LEG, factored so the composed gate (and every route that
 * needs the registry verdict alone) consumes ONE implementation.
 * Delegates to the registry module when enabled; when the flag is off the leg
 * applies trivially (rollback = pre-PRES-022 identifier-only contract).
 */
export function evaluatePresentationsCompletionProofLeg(input: {
  department: string | null | undefined;
  activeReceipt: ReturnType<typeof getActiveReceipt>;
  storedCert: string | null | undefined;
}): CompletionProofLegResult {
  if (!proofRegistryEnabled()) {
    const stored = typeof input.storedCert === 'string' ? input.storedCert.trim().toLowerCase() : '';
    if (stored.length > 0) return { applies: true, ok: true };
    return {
      applies: true, ok: false, code: 'process_certificate_required',
      error: 'a presentations task requires a registered process_certificate_sha to be marked done',
    };
  }
  return evaluatePresentationsCompletionProofDelegate(input);
}

// Indirect import: keeps the registry module lazily loaded so this module stays
// import-safe in pure (no-DB) unit tests.
import { evaluatePresentationsCompletionProof as evaluatePresentationsCompletionProofDelegate } from '@/lib/presentation-proof-registry';

/**
 * Decide whether a status change is allowed for a presentations task under the
 * no-skip proof rule. Pure: no I/O, no DB — the route maps the result to HTTP.
 */
export function evaluatePresentationsDoneGate(
  input: PresentationsGateInput,
): PresentationsGateResult {
  const target = (input.targetStatus ?? '').toString();

  // ── FIX 7 — REGISTRATION LEG AT REVIEW ─────────────────────────────────────
  // The engine's close() (phases.py _board_register_close) PATCHes the parent
  // card to `review` with the run's process_certificate_sha BEFORE any QC
  // scoring. Until this leg existed, the gate returned {applies:false} for
  // every non-terminal target, so the presented cert was never persisted and
  // the card reached review with an empty anti-spoof slot — review→done could
  // then never pass requiresRegisteredCertificate() (stored cert missing), so
  // zero presentations cards ever reached done without a human PATCH.
  //
  // Registration (not matching): presenting a VALID sha on a review move where
  // none is stored REGISTERS it. This does not weaken the no-skip proof —
  // review→done still requires the registered cert through the U031 gate at
  // transition() and the anti-spoof MATCH leg below at the PATCH route — it
  // only moves the REGISTER step to the one place a producer legitimately
  // presents a fresh cert.
  //
  // Fail-closed semantics preserved:
  //   • junk presented (normCert → null) with nothing stored → {applies:false}
  //     (a review move needs no cert at all; a junk value is simply not a
  //     registration attempt, exactly as U033 treats it on done)
  //   • DIFFERENT valid sha presented while one is already stored → MISMATCH
  //     (anti-spoof applies from review onward: a card may not re-brand its
  //     certificate mid-flight)
  //   • same sha re-presented → idempotent no-op (persistCert null)
  if (
    target === 'review' &&
    input.currentStatus !== target &&
    canonicalDeptSlug(input.department || '') || false
  ) {
    const deptCanonReview =
      canonicalDeptSlug(input.department || '') || (input.department ?? '');
    if (deptCanonReview === 'presentations') {
      const storedReview = normCert(input.storedCert);
      const providedReview = normCert(input.providedCert);
      if (storedReview && providedReview && providedReview !== storedReview) {
        return {
          applies: true,
          ok: false,
          code: 'process_certificate_mismatch',
          error: 'Forbidden: process_certificate_sha does not match the certificate registered for this deck',
          remediation:
            `Present the registered process_certificate_sha, or clear the mismatch with the operator. ` +
            `A presentations card may not re-brand its certificate on a review move.`,
        };
      }
      if (providedReview && !storedReview) {
        return { applies: true, ok: true, persistCert: providedReview };
      }
      return { applies: false, ok: true };
    }
  }

  const isTerminal = PRESENTATIONS_TERMINAL_STATUSES.has(target);
  const changing = input.currentStatus !== target;
  if (!isTerminal || !changing) return { applies: false, ok: true };

  const deptCanon =
    canonicalDeptSlug(input.department || '') || (input.department ?? '');
  if (deptCanon !== 'presentations') return { applies: false, ok: true };

  const stored = normCert(input.storedCert);
  const provided = normCert(input.providedCert);

  const remediation =
    `Generate the deck proof with prove-deck.py (it writes PROCESS-CERTIFICATE.json), then ` +
    `PATCH this task with {"status":"${target}","process_certificate_sha":"<sha256>"}. ` +
    `A presentations deck cannot be marked ${target} without its no-skip proof.`;

  if (!stored && !provided) {
    return {
      applies: true,
      ok: false,
      code: 'process_certificate_required',
      error: `Forbidden: a presentations task requires a process_certificate_sha to be marked ${target}`,
      remediation,
    };
  }
  if (stored && provided && provided !== stored) {
    return {
      applies: true,
      ok: false,
      code: 'process_certificate_mismatch',
      error: 'Forbidden: process_certificate_sha does not match the certificate registered for this deck',
      remediation,
    };
  }
  if (stored && !provided) {
    return {
      applies: true,
      ok: false,
      code: 'process_certificate_required',
      error: `Forbidden: present the registered process_certificate_sha to mark this deck ${target}`,
      remediation,
    };
  }

  // PASS. Persist the certificate of record when a new one was presented.
  return {
    applies: true,
    ok: true,
    persistCert: provided && provided !== stored ? provided : null,
  };
}


export interface PresentationsRegistrationInput {
  department: string | null | undefined;
  currentStatus: string | null | undefined;
  targetStatus: string | null | undefined;
  storedCert: string | null | undefined;
  sopAuthoringForTaskId?: string | null;
  source?: string | null;
  /** U32 (R43): lets the ledger-done proof apply when the caller has the task id. */
  taskId?: string | null;
}

// Skill 53 (book-writer) cards live in the marketing department; their
// review->done promotion must present the run's PROCESS-CERTIFICATE sha the
// same way presentation decks do.
const CERT_REQUIRED_DEPT_SOURCE: Array<{ dept: string; source?: string }> = [
  { dept: 'presentations' },
  { dept: 'marketing', source: 'book-writer' },
];

export function requiresRegisteredCertificate(
  input: PresentationsRegistrationInput,
): { applies: boolean; ok: boolean; code?: 'process_certificate_required'; error?: string; remediation?: string } {
  const target = (input.targetStatus ?? '').toString();
  if (!PRESENTATIONS_TERMINAL_STATUSES.has(target)) return { applies: false, ok: true };
  if (input.currentStatus === target) return { applies: false, ok: true };
  const deptCanon = canonicalDeptSlug(input.department || '') || (input.department ?? '');
  const source = (input.source ?? '').toString().trim().toLowerCase();
  const gate = CERT_REQUIRED_DEPT_SOURCE.find(
    (g) => g.dept === deptCanon && (!g.source || g.source === source),
  );
  if (!gate) return { applies: false, ok: true };
  if (input.sopAuthoringForTaskId) return { applies: false, ok: true };
  // U32 (R43): the run ledger saying done is proof enough for presentations.
  if (gate.dept === 'presentations' && input.taskId && ledgerDoneForTask(input.taskId)) {
    return { applies: true, ok: true };
  }
  const stored = typeof input.storedCert === 'string' ? input.storedCert.trim().toLowerCase() : '';
  if (stored.length > 0) return { applies: true, ok: true };
  return {
    applies: true, ok: false, code: 'process_certificate_required',
    error:
      gate.source === 'book-writer'
        ? `Forbidden: a book-writer task requires a registered process_certificate_sha to be marked ${target}`
        : `Forbidden: a presentations task requires a registered process_certificate_sha to be marked ${target}`,
    remediation:
      gate.source === 'book-writer'
        ? `Run the Book Writer assembler to completion (it writes PROCESS-CERTIFICATE.json), then ` +
          `PATCH this task with {"status":"${target}","process_certificate_sha":"<sha256>"} so the ` +
          `certificate is registered on the card. Only then can any path mark it ${target}.`
        : `Generate the deck proof with prove-deck.py (it writes PROCESS-CERTIFICATE.json), then ` +
          `PATCH this task with {"status":"${target}","process_certificate_sha":"<sha256>"} so the ` +
          `certificate is registered on the card. Only then can any path mark it ${target}.`,
  };
}

/**
 * PRES-022 — the registration AND verification gate for presentations
 * `done` promotion (the QC-scorer path and any raw writer that owns its own
 * pre-checks). `requiresRegisteredCertificate` alone accepted ANY stored
 * sha; this successor additionally requires the ACTIVE VERIFIED receipt via
 * evaluatePresentationsCompletionProofLeg. The presentations dept falls
 * through to the proof leg; book-writer (marketing) keeps the identifier
 * contract until its own engine registers receipts.
 */
export function requiresRegisteredProof(
  input: PresentationsRegistrationInput & { taskId?: string | null },
): { applies: boolean; ok: boolean; code?: 'process_certificate_required'; error?: string; remediation?: string } {
  const reg = requiresRegisteredCertificate(input);
  if (!reg.applies) return reg;
  const deptCanon = canonicalDeptSlug(input.department || '') || (input.department ?? '');
  // U32 (R43): the ledger saying done closes the card; no certificate/proof leg.
  if (deptCanon === 'presentations' && input.taskId && ledgerDoneForTask(input.taskId)) {
    return { applies: true, ok: true };
  }
  if (!reg.ok) return reg;
  // Registered identifier present. Presentations tasks now also need the
  // verified, current proof leg.
  if (deptCanon !== 'presentations') return reg;
  const proof = evaluatePresentationsCompletionProofLeg({
    department: input.department,
    activeReceipt: input.taskId ? getActiveReceipt(input.taskId) : null,
    storedCert: input.storedCert,
  });
  if (proof.ok) return reg;
  return {
    applies: true,
    ok: false,
    code: 'process_certificate_required',
    error: proof.error ?? 'verified completion proof required',
    remediation: proof.remediation ?? reg.remediation,
  };
}
