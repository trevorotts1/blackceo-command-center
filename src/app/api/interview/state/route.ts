import { priorCompletion } from '@/lib/interview/prior-completion';
import { evaluateSelfInterviewCompletion, type SelfCompletionEvaluation } from '@/lib/interview/completion-evaluator';
import { sha256OfEvidence } from '@/lib/interview/completion-evidence';
import { standardPlaceholderActive } from '@/lib/interview/build-verification';
import { queryAll, queryOne, run } from '@/lib/db';
import { ensureTenantInterview, tenantAnswers } from '@/lib/interview/remote-store';
import { readRemoteInterviewState, drainInterviewOperations } from '@/lib/interview/remote-protocol';
import { updateClient } from '@/lib/clients';
/**
 * GET /api/interview/state
 *
 * The readiness + gate-flag surface for the /interview experience. Node-runtime
 * (better-sqlite3/fs are available here; the Edge middleware reads a cookie set
 * elsewhere, never this route). Returns everything the Build button, progress
 * rail, resume screen, and decision-board completion badge read:
 *
 *   • progress-rail data  — lastQuestionNumber, phasesComplete, derived percent
 *   • resume position     — nextQuestionNumber, skippedQuestions, status
 *   • decision-board readiness — coverage.complete + missing[] (expected depts)
 *   • the three UI gate flags that enable/disable "Build my company":
 *       genuineTranscriptReady   (gate #2 — genuine, non-fabricated transcript)
 *       decisionCoverageComplete (gate #3 — every expected dept has a
 *                                 provenanced decision)
 *       noUnprovenancedDeclines  (gate #8 — zero un-provenanced declines)
 *
 * DOCTRINE: reads the canonical FILES (.workforce-build-state.json,
 * interview-handoff.md, workforce-interview-answers.md) via the P0-1 seam, NOT a
 * divergent DB copy. It NEVER writes interviewComplete or a decision — this is a
 * pure read. All gate math (coverage, provenance, the live canonical floor) lives
 * in the seam so the UI gate can never drift from the build-side enforcer.
 *
 * The percent is DERIVED (schema stores none): min(100, round(q/planned*100)),
 * where "planned" is the interview's OWN questionCountPlanned (falls back to 30
 * when unknown), and a completed interview is always 100% regardless of counts —
 * computed once here so the rail and the client agree.
 *
 * Fail-closed: if anything unexpected throws, the flags come back all-false so
 * the Build button stays disabled rather than green-lighting an unverifiable
 * state.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  derivedPercent,
  getInterviewGateSnapshot,
  readAnswerBlocks,
  runGate,
  type GateFlags,
} from '@/lib/interview/seam';
import { resolveInterviewTenant, refuseUnverifiedTenant } from '@/lib/interview/tenant';
import { getClientInterviewState } from '@/lib/interview/client-interview-state';
import { refreshInterviewMirror } from '@/lib/interview/mirror';
import {
  computeAnsweredIds,
  computeStructuredResume,
  mergeSkippedIds,
} from '@/lib/interview/structured-progress';
import { INTERVIEW_QUESTIONS } from '@/lib/interview-questions';
import { getClientContext } from '@/lib/clients';
import { loadCompanyConfig } from '@/lib/company-config';

/* -------------------------------------------------------------------------- */
/* known-context (memory) — facts already on file the interview can CONFIRM    */
/* -------------------------------------------------------------------------- */

/**
 * Facts the box already holds (clients row + company config) keyed by the
 * structured question that asks for them. The UI prefills the matching card and
 * offers "confirm or correct"; a confirm posts confirmedFromContext so the QC
 * gate classifies it as confirmed-from-context, never fabricated. Values are
 * read-only here; template/default values are filtered out so the owner is
 * never asked to "confirm" a placeholder.
 */
async function readKnownContext(): Promise<Record<string, { value: string; source: string }>> {
  const known: Record<string, { value: string; source: string }> = {};
  try {
    const client = await getClientContext();
    const name = (client?.name ?? '').trim();
    // Placeholder names (fresh-box auto-seed rows) are NOT known facts.
    const placeholderName = /^(default|this box(\s*\(operator\))?|operator)$/i.test(name);
    if (name && !placeholderName) {
      known.company_name = { value: name, source: 'client-record' };
    }
    if (client?.brand_color && String(client.brand_color).trim()) {
      known.brand_primary_color = {
        value: String(client.brand_color).trim(),
        source: 'client-record',
      };
    }
    if (client?.logo_url && String(client.logo_url).trim()) {
      known.brand_logo = { value: String(client.logo_url).trim(), source: 'client-record' };
    }
  } catch {
    /* fail-soft: no client context → nothing known */
  }
  try {
    const cfg = loadCompanyConfig();
    // Second known-fact source for company_name: config/company-config.json's own
    // companyName (e.g. "BlackCEO"), used only when the client record above didn't
    // already resolve one. Template/default values are filtered the same way the
    // client-record placeholder check above is, so a fresh/unbranded box is never
    // "confirmed" against a placeholder.
    if (!known.company_name) {
      const cfgName = (cfg.companyName ?? '').trim();
      const placeholderCfgName = /^(your company|command center)$/i.test(cfgName);
      if (cfgName && !placeholderCfgName) {
        known.company_name = { value: cfgName, source: 'company-settings' };
      }
    }
    const industry = (cfg.industry ?? '').trim();
    if (industry && !/^(unknown|general|template)$/i.test(industry)) {
      known.industry = { value: industry, source: 'company-settings' };
    }
    const ccName = (cfg.commandCenterName ?? '').trim();
    if (ccName && ccName.toLowerCase() !== 'command center') {
      known.command_center_name = { value: ccName, source: 'company-settings' };
    }
  } catch {
    /* fail-soft */
  }
  return known;
}

/**
 * Known facts for a CLIENT tenant, read from that client's own row.
 *
 * Deliberately does NOT call readKnownContext(): that helper resolves the
 * operator's context (getClientContext() → the self row) and the operator's
 * company-config. Serving it to a client showed her the OPERATOR's company name
 * and branding to "confirm" — cross-tenant leakage. A client confirms only what
 * her own row already holds.
 */
function readClientKnownContext(
  client: { name?: string | null; brand_color?: string | null; logo_url?: string | null },
): Record<string, { value: string; source: string }> {
  const known: Record<string, { value: string; source: string }> = {};
  try {
    const name = (client.name ?? '').trim();
    const placeholderName = /^(default|this box(\s*\(operator\))?|operator)$/i.test(name);
    if (name && !placeholderName) {
      known.company_name = { value: name, source: 'client-record' };
    }
    if (client.brand_color && String(client.brand_color).trim()) {
      known.brand_primary_color = {
        value: String(client.brand_color).trim(),
        source: 'client-record',
      };
    }
    if (client.logo_url && String(client.logo_url).trim()) {
      known.brand_logo = { value: String(client.logo_url).trim(), source: 'client-record' };
    }
  } catch {
    /* fail-soft: nothing known */
  }
  return known;
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const revalidate = 0;

/**
 * ILJ-004: server-side skip marks for tenant interview sessions.
 *
 * WHY NOT client_interview_state / tenant_interview_answers / an handoff edit:
 *   • client_interview_state is the OPERATOR-box per-client resume table for the
 *     SELF tenant kind — a client tenant session never writes it, and the seam's
 *     interview-handoff.md is the operator's file (writing it would mix stores).
 *   • tenant_interview_answers is an ENCRYPTED answer mirror — a skip carries no
 *     answer text, so recording one there would fabricate transcript-shaped rows.
 *   • Question ids are structural metadata, not secrets (same class as the
 *     answeredIds the state route already serves): stored PLAINTEXT so the state
 *     GET can read them with zero key material, exactly like answeredIds.
 *
 * Schema: tenant_interview_skips(tenant_id, interview_id, question_id, created_at)
 * PK(tenant_id, interview_id, question_id) — the composite key scopes one
 * tenant's skip set to ONE interview session: a reissued/skipped deck can never
 * leak marks into the next session. Writes go through ensureTenantInterview so
 * the interview_id is always the session's canonical id, never caller-supplied.
 */
export const SKIP_TABLE_DDL =
  'CREATE TABLE IF NOT EXISTS tenant_interview_skips (' +
  'tenant_id TEXT NOT NULL, interview_id TEXT NOT NULL, question_id TEXT NOT NULL, ' +
  'created_at TEXT NOT NULL, PRIMARY KEY (tenant_id, interview_id, question_id))';

function ensureSkipTable(): void {
  try {
    run(SKIP_TABLE_DDL);
  } catch {
    /* fail-soft: reads below degrade to the pre-ILJ-004 empty set */
  }
}

/** Known structured question ids (INTERVIEW_QUESTIONS is the deck contract). */
function knownStructuredIds(): Set<string> {
  return new Set(INTERVIEW_QUESTIONS.map((q) => q.id));
}

/**
 * Read one session's server skip set (sanitized: known ids only, unanswered
 * only). Answered ids are supplied by the caller (the tenant's own answers);
 * answering a question clears its skip — an answer always wins.
 */
export function readSessionSkips(
  tenantId: string,
  interviewId: string,
  answeredIds: readonly string[] = [],
): string[] {
  ensureSkipTable();
  const answered = new Set(answeredIds);
  try {
    const rows = queryAll<{ question_id: string }>(
      'SELECT question_id FROM tenant_interview_skips WHERE tenant_id = ? AND interview_id = ?',
      [tenantId, interviewId],
    );
    return mergeSkippedIds(
      INTERVIEW_QUESTIONS,
      rows.map((r) => r.question_id),
      [],
      Array.from(answered),
    );
  } catch {
    return [];
  }
}

/** Record one skip mark. Idempotent (INSERT OR IGNORE); fail-soft → false. */
export function recordSessionSkip(
  tenantId: string,
  interviewId: string,
  questionId: string,
): boolean {
  if (!tenantId || !interviewId || !questionId) return false;
  if (!knownStructuredIds().has(questionId)) return false;
  ensureSkipTable();
  try {
    run(
      'INSERT OR IGNORE INTO tenant_interview_skips (tenant_id, interview_id, question_id, created_at) VALUES (?, ?, ?, datetime(\'now\'))',
      [tenantId, interviewId, questionId],
    );
    return true;
  } catch {
    return false;
  }
}

/** Clear one skip mark (answering a skipped question). Fail-soft. */
export function clearSessionSkip(
  tenantId: string,
  interviewId: string,
  questionId: string,
): void {
  ensureSkipTable();
  try {
    run('DELETE FROM tenant_interview_skips WHERE tenant_id = ? AND interview_id = ? AND question_id = ?',
      [tenantId, interviewId, questionId]);
  } catch {
    /* fail-soft */
  }
}

/**
 * BU-13: there is no POST here any more. Recording (or clearing) a structured
 * skip moved to POST /api/interview/skip, which runs the step gate for this
 * box's own interview and keeps the ILJ-004 tenant store for a client tenant.
 * The skip-store helpers above stay exported for that route.
 */

/** Parse a comma-separated query param into a trimmed, de-duped string list. */
function parseIdList(raw: string | null): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  );
}

export async function GET(request: NextRequest) {
  // Owner-added custom depts (and configured implicit-YES customs) can be passed
  // by the board so decisionCoverage reflects them; both default to none. The
  // canonical floor (mandatory + universal-primary) is always read live from the
  // Skill-23 script inside the snapshot — never hardcoded here.
  const url = new URL(request.url);
  const customDeptIds = parseIdList(url.searchParams.get('customDeptIds'));
  const implicitYesCustomIds = parseIdList(url.searchParams.get('implicitYesCustomIds'));

  // TENANT-INTERVIEW-FIX: a remote client's hostname must be served from ITS
  // clients-row flag — never the operator's canonical files. Self reads the
  // canonical snapshot exactly as before (regression requirement).
  const tenant = await resolveInterviewTenant(request);
  const refusedTenant = refuseUnverifiedTenant(tenant);
  if (refusedTenant) return refusedTenant;
  let priorCompletionDeclared = false;
  let priorCompletionUnavailable = false;
  try { priorCompletionDeclared = priorCompletion(tenant.context!) !== null; }
  catch { priorCompletionUnavailable = true; /* outage, never a completed or failed declaration */ }
  let selfCompletion: SelfCompletionEvaluation | null = null;
  if (tenant.kind === 'self') {
    selfCompletion = evaluateSelfInterviewCompletion(tenant.context!, {
      subject: tenant.context!.subject, priorCompletionUnavailable,
    });
    if (selfCompletion.retryable) {
      return NextResponse.json({ error: 'completion_state_unavailable', retryable: true }, { status: 503 });
    }
  }
  if (tenant.kind === 'client' && tenant.client) {
    // The client's OWN state — never the operator's files, and never the stub
    // this branch used to return. Before this, answeredIds was hardcoded to []
    // and nextIndex to 0, so a returning client restarted the deck at card 1
    // on every single page load no matter how much they had answered.
    let persisted;
    let savedAnswers;
    try { persisted=ensureTenantInterview(tenant.context!.tenantId); savedAnswers=tenantAnswers(tenant.context!.tenantId); }
    catch { return NextResponse.json({error:'interview_state_unavailable'},{status:503}); }
    let remote: Record<string,any> | null = null;
    try {
      await drainInterviewOperations(tenant.context!,1);
      remote=await readRemoteInterviewState(tenant.context!,persisted.interview_id);
      // Completion is terminal; stale/partial remote reads cannot clear it.
      if (remote?.interviewComplete === true) updateClient(tenant.client.id,{interview_complete:true});
    } catch { /* Local durable answers remain usable while remote is unavailable. */ }
    const stored = {answeredIds:savedAnswers.map(a=>a.question_id),interviewSessionId:persisted.gateway_session_id};
    // ILJ-004: server-side skip marks for this session (sanitized to known,
    // unanswered ids). An answer clears its skip — answering always wins — so a
    // skipped card that later got answered never shows in either set.
    const skippedStructuredIds = readSessionSkips(
      tenant.context!.tenantId,
      persisted.interview_id,
      stored.answeredIds,
    );
    const structured = computeStructuredResume(
      INTERVIEW_QUESTIONS,
      stored?.answeredIds ?? [],
      skippedStructuredIds,
    );
    // Circle-back queue: skipped AND still unanswered ids, in deck order.
    const skippedSet = new Set(skippedStructuredIds);
    const skippedQueueIds = INTERVIEW_QUESTIONS.filter(
      (q) => skippedSet.has(q.id) && !structured.answeredIds.includes(q.id),
    ).map((q) => q.id);
    // Percent tracks the structured deck the client is actually working; a
    // client whose deck is complete reads 100 even though the operator-side
    // canonical files (which this tenant never writes) know nothing about it.
    const answeredCount = structured.answeredIds.length;
    const percent = structured.complete
      ? 100
      : structured.total > 0
        ? Math.min(100, Math.round((answeredCount / structured.total) * 100))
        : 0;
    return NextResponse.json({
      ok: true,
      companyId: tenant.context!.companyId,
      installationId: tenant.context!.installationId,
      priorCompletionDeclared,
      standardPlaceholder: false,
      interviewComplete: tenant.client.interview_complete === true || remote?.interviewComplete === true,
      remoteAvailable: remote !== null,
      remoteStatus: remote ? 'connected' : 'waiting_for_installation',
      interviewId: persisted.interview_id,
      revision: persisted.revision,
      buildCompleted: remote?.buildCompleted === true,
      qcStatus: remote?.qcStatus || 'pending',
      // BU-13: the gate belongs to this box's OWN interview; a client tenant is
      // never served the operator's gate state.
      // BU-25: a REACHABLE client box supplies its own gate over the
      // operator-hosted lane; an unreachable one reads `gate: null` beside
      // `remoteStatus: 'waiting_for_installation'`, so the page can say "we
      // cannot reach your system" instead of a lock hint.
      gate: remote?.gate ?? null,
      session: { interviewSessionId: persisted.interview_id, gatewaySessionId: persisted.gateway_session_id },
      structured: {
        total: structured.total,
        answeredIds: structured.answeredIds,
        remainingIds: structured.remainingIds,
        nextIndex: structured.nextIndex,
        complete: structured.complete,
        skippedIds: skippedQueueIds,
      },
      // ILJ-004: circle-back queue as 1-based card numbers — the additive wire
      // shape the WelcomeBack queue renders. Numbered (conversational) skips keep
      // their existing `resume.skippedQuestions` slot unchanged.
      // Known facts come from the CLIENT's own row — asking her to "confirm"
      // the operator's company name is exactly the leak this fix closes.
      knownContext: readClientKnownContext(tenant.client),
      progress: {
        lastQuestionNumber: answeredCount > 0 ? answeredCount : null,
        phasesComplete: [],
        percent,
      },
      resume: {
        status: structured.complete ? 'structured_complete' : 'in_progress',
        // 1-based card number the client resumes on; null once the deck is done.
        nextQuestionNumber:
          structured.nextIndex === null ? null : structured.nextIndex + 1,
        skippedQuestions: [],
        totalQuestionsAnswered: answeredCount,
        handoffExists: false,
      },
      transcript: remote?.transcript || {
        exists: false,
        qBlockCount: 0,
        sizeBytes: 0,
        hasSyntheticHeader: false,
        genuine: false,
      },
      decisionCoverage: remote?.decisionCoverage || {
        complete: false,
        expected: [],
        covered: [],
        missing: [],
        declined: [],
        rejections: [],
      },
      canonicalFloor: remote?.canonicalFloor || null,
      flags: remote?.flags || {
        genuineTranscriptReady: false,
        decisionCoverageComplete: false,
        noUnprovenancedDeclines: false,
      },
    });
  }

  try {
    const snap = await getInterviewGateSnapshot({ customDeptIds, implicitYesCustomIds });
    const effectiveInterviewComplete = selfCompletion ? selfCompletion.interviewComplete : snap.interviewComplete;
    const effectiveBuildCompleted = selfCompletion ? selfCompletion.buildCompleted : snap.buildCompleted;
    // In-app restore action: only a COMPLETED legacy state whose identity is
    // legacy-unbound (top-level unstamped + stale self/default/local nested) is
    // eligible. The browser shows one explicit confirmation action that POSTs
    // the same canonical digest to /api/interview/completion-recovery — never
    // a silent auto-adopt, and never for a fresh/incomplete or mismatched state.
    const completionRecoveryEligible = Boolean(
      selfCompletion && selfCompletion.stateIdentity === 'legacy-unbound' &&
      selfCompletion.buildInterviewComplete === true && !effectiveInterviewComplete,
    );
    const completionRecoveryEvidenceSha256 = completionRecoveryEligible && selfCompletion
      ? sha256OfEvidence(selfCompletion.buildState)
      : null;

    // READ-MIRROR refresh (P2-2). Re-sync the interview_sessions/interview_answers
    // index FROM the canonical files this GET just read. READ-ONLY on the session
    // id (never mints one on a GET) and best-effort: refreshInterviewMirror never
    // throws and the state response is returned regardless of the mirror outcome.
    // U013: this route IS the sanctioned read path — it returns file-derived state;
    // the mirror refresh is a side effect. See docs/interview-state-source-of-truth.md.
    refreshInterviewMirror();

    // Rail's "current question": prefer the live progress stamp, fall back to the
    // handoff tracker. Used only for display + the derived percent.
    const lastQuestionNumber =
      (typeof snap.progress.lastQuestionNumber === 'number'
        ? snap.progress.lastQuestionNumber
        : null) ?? snap.handoff.lastQuestionNumber;

    // The interview's OWN planned question count (e.g. a tailored 9-question
    // founder track) — NOT a generic 30. Falls back to 30 inside derivedPercent
    // when unknown. A completed interview is always 100%, regardless of count —
    // checked here rather than inside derivedPercent so a tailored short track
    // (e.g. 9/9 questions) never reports a stale fraction of a 30-question floor.
    const questionCountPlanned =
      typeof snap.progress.questionCountPlanned === 'number' &&
      snap.progress.questionCountPlanned > 0
        ? snap.progress.questionCountPlanned
        : null;

    const percent = effectiveInterviewComplete
      ? 100
      : derivedPercent(lastQuestionNumber, questionCountPlanned);

    // ── Structured resume position (continuity) ──────────────────────────
    // Which structured questions already carry a transcript answer, and the
    // exact card index a paused owner resumes at. Computed from the canonical
    // transcript (files win) through the same matcher the client folds over
    // its mirrored question set — a refresh can never restart the deck.
    const blocks = readAnswerBlocks(snap.buildState);
    const answeredIds = computeAnsweredIds(blocks, INTERVIEW_QUESTIONS);
    // ILJ-004: self tenants have no server skip store (operator resume lives in
    // the canonical files). The structured.skippedIds wire shape still exists —
    // empty — so every consumer reads one contract. The comment above the client
    // branch explains the placement; this is scope, not a silent no-op.
    const structured = computeStructuredResume(INTERVIEW_QUESTIONS, answeredIds, []);
    const skippedQueueIds: string[] = [];

    // BU-13: the step gate's own status is the authority on position and
    // percent. Additive — `structured`/`progress` keep their existing fields for
    // one release. A tooling failure (exit 1) is NOT a refusal: the field comes
    // back null and the derived percent above stands, so the page still renders.
    const gateStatus = await runGate(['status']);
    const gate = gateStatus.code === 0 ? gateStatus.json : null;

    return NextResponse.json({
      ok: true,
      companyId: tenant.context!.companyId,
      installationId: tenant.context!.installationId,
      buildId: snap.buildState?.buildId || null,

      // ── Stable session + structured resume + known context ───────────
      // interviewSessionId is READ-only here (never minted on a GET); the
      // client uses it to key its gateway-session persistence.
      session: {
        gatewaySessionId: queryOne<{gateway_session_id:string | null}>('SELECT gateway_session_id FROM tenant_interviews WHERE tenant_id=?',[tenant.context!.tenantId])?.gateway_session_id ?? null,
        interviewSessionId:
          (snap.buildState?.interviewSessionId as string | undefined) ?? null,
      },
      structured: {
        total: structured.total,
        answeredIds: structured.answeredIds,
        remainingIds: structured.remainingIds,
        nextIndex: structured.nextIndex,
        complete: structured.complete,
        skippedIds: skippedQueueIds,
      },
      // ILJ-004: circle-back queue as 1-based card numbers — the additive wire
      // shape the WelcomeBack queue renders. Numbered (conversational) skips keep
      // their existing `resume.skippedQuestions` slot unchanged.
      knownContext: await readKnownContext(),

      // Top-level lifecycle signals (drive the locked-shell + redirect logic).
      priorCompletionDeclared,
      standardPlaceholder: selfCompletion && (selfCompletion.stateIdentity === 'mismatched' || selfCompletion.stateIdentity === 'legacy-unbound')
        ? false
        : standardPlaceholderActive((snap.buildState as Record<string, unknown> | null) ?? null),
      interviewComplete: effectiveInterviewComplete,
      buildCompleted: effectiveBuildCompleted,
      completionStatus: effectiveInterviewComplete ? 'complete' : (selfCompletion?.stateOutcome === 'unreadable' ? 'unavailable' : 'incomplete'),
      completionSource: selfCompletion?.completionSource ?? null,
      completionEvidenceRecovered: selfCompletion ? Boolean(selfCompletion.durableEvidence && !selfCompletion.canonicalInterviewComplete) : false,
      completionStateIdentity: selfCompletion?.stateIdentity ?? null,
      completionRecoveryAvailable: completionRecoveryEligible,
      completionRecoveryEvidenceSha256,
      qcStatus: snap.qcStatus,

      // ── Progress rail ────────────────────────────────────────────────
      progress: {
        lastQuestionNumber,
        phasesComplete: snap.progress.phasesComplete ?? [],
        // BU-13: the gate's percent (round(100 × requiredAnswered / requiredTotal))
        // whenever the gate answered; the derived q/planned value only when the
        // gate is unavailable.
        percent: gate ? gate.percent : percent,
      },

      // ── The step gate's own view (BU-13) ─────────────────────────────
      gate: gate,

      // ── Resume position (welcome-back / continue) ────────────────────
      resume: {
        status: snap.handoff.status,
        nextQuestionNumber: snap.handoff.nextQuestionNumber,
        skippedQuestions: snap.handoff.skippedQuestions,
        totalQuestionsAnswered: snap.handoff.totalQuestionsAnswered,
        handoffExists: snap.handoff.exists,
      },

      // ── Transcript facts (gate #2 inputs, for debugging the rail) ────
      transcript: {
        exists: snap.answers.exists,
        qBlockCount: snap.answers.qBlockCount,
        sizeBytes: snap.answers.sizeBytes,
        hasSyntheticHeader: snap.answers.hasSyntheticHeader,
        genuine: snap.answers.genuine,
      },

      // ── Decision-board readiness (drives NOT-YET badges + complete) ──
      decisionCoverage: {
        complete: snap.coverage.complete,
        expected: snap.coverage.expected,
        covered: snap.coverage.covered,
        missing: snap.coverage.missing,
        declined: snap.coverage.declined,
        rejections: snap.coverage.rejections,
      },
      // The live floor the board renders from (null if the script is unavailable —
      // in which case decisionCoverageComplete is false, fail-closed).
      canonicalFloor: snap.canonical
        ? {
            floor: snap.canonical.floor,
            namingMapVersion: snap.canonical.naming_map_version,
            mandatoryCount: snap.canonical.mandatory_count,
            universalPrimaryCount: snap.canonical.universal_primary_count,
          }
        : null,

      // ── The three UI gate flags the Build button ANDs together ───────
      flags: snap.flags,
    });
  } catch {
    // Fail-closed snapshot: disabled Build button, empty rail. Never throws to
    // the client with a green-lightable partial state.
    const flags: GateFlags = {
      genuineTranscriptReady: false,
      decisionCoverageComplete: false,
      noUnprovenancedDeclines: false,
    };
    return NextResponse.json(
      {
        ok: false,
        error: 'completion_state_unavailable',
        retryable: true,
        completionStatus: 'unavailable',
        completionSource: selfCompletion?.completionSource ?? null,
        priorCompletionDeclared,
        standardPlaceholder: false,
        session: { interviewSessionId: null },
        structured: {
          total: INTERVIEW_QUESTIONS.length,
          answeredIds: [],
          remainingIds: INTERVIEW_QUESTIONS.map((q) => q.id),
          nextIndex: 0,
          complete: false,
        },
        knownContext: {},
        interviewComplete: selfCompletion?.interviewComplete === true,
        buildCompleted: selfCompletion?.buildCompleted === true,
        qcStatus: 'pending',
        gate: null,
        progress: { lastQuestionNumber: null, phasesComplete: [], percent: 0 },
        resume: {
          status: null,
          nextQuestionNumber: null,
          skippedQuestions: [],
          totalQuestionsAnswered: null,
          handoffExists: false,
        },
        transcript: {
          exists: false,
          qBlockCount: 0,
          sizeBytes: 0,
          hasSyntheticHeader: false,
          genuine: false,
        },
        decisionCoverage: {
          complete: false,
          expected: [],
          covered: [],
          missing: [],
          declined: [],
          rejections: [],
        },
        canonicalFloor: null,
        flags,
      },
      { status: 503 },
    );
  }
}
