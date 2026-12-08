'use client';

/**
 * ReviewScreen — Phase 6 of the AI Workforce Interview (P2-6).
 *
 * The last screen before the build fires: the owner reads back everything they
 * told us, fixes anything that came out wrong, clears the questions they skipped,
 * and only THEN presses the one gated "Build my company" button. It is the human
 * mirror of every build-side anti-fabrication gate — the button here can no more
 * arm on an unfinished interview than the enforcer can.
 *
 * ── What it shows (top → bottom) ──────────────────────────────────────────────
 *   1. SYNTHESIS — a warm, plain-English read-back of who the owner is and what
 *      we heard, so review feels like being understood, not filling a form. Comes
 *      from the agent's handoff synthesis (passed in as `synthesis`).
 *   2. GROUPED ANSWER LIST — every recorded answer, grouped by phase, scannable
 *      and editable side-by-side. Each row can flip into an inline editor.
 *   2b. TEAM BY DEPARTMENT — the saved keep/remove decisions grouped under their
 *      home department (ten departments, then "Your custom teams"). Read-only:
 *      it shows the decisions, it never changes them.
 *   3. SKIPPED-QUESTION CIRCLE-BACK QUEUE — the questions the owner passed on
 *      (from GET /api/interview/state → resume.skippedQuestions), each with a
 *      "answer this now" affordance that hands control back to the conversation
 *      (via `onCircleBack`).
 *   4. THE GATED BUILD — "Build my company", disabled until ALL THREE gate flags
 *      are true, exactly as in InterviewClient/DepartmentBoard. On click it POSTs
 *      /api/interview/complete (the same script the Telegram agent presses) and
 *      routes: pass and needs-review → /onboarding/building (one meaning, one
 *      destination), fail → drill-back list, 409 → the plain reasons the gate
 *      gave plus an "Answer now" for every question still open, 429 → wait and
 *      press again. AI Workforce standard-first (PHASE 6 item 6): on
 *      a STANDARD_READY box (the `standardReady` prop from the host's
 *      /api/interview/gate-status read) the trigger reads "Apply my
 *      customizations" — the interview EDITS the prebuilt foundation instead of
 *      building from scratch. Same three gate flags arm it; gate #3 is already
 *      relaxed server-side to declines+adds (KEEPS are implicit).
 *
 * ── Inline edit → the answer replaces that question's answer ─────────────────
 * An edit POSTs /api/interview/answer with `{questionId, answer}` — the typed
 * text IS the answer, with no "Updated on …" note and no verbatim `prompt`
 * appended to it (the route records the registry prompt for that id itself).
 * A row with no questionId cannot be addressed by the gate, so it is shown
 * read-only. We never hand-write the file, never touch build-state with TS/jq,
 * and never send a color/logo answer through here (those keep their strict
 * storeOn validation on the conversational path); free-text answers only.
 *
 * ── Data & doctrine ───────────────────────────────────────────────────────────
 *   • Gate flags + skipped queue + coverage are read LIVE from GET
 *     /api/interview/state (files, not a divergent DB copy). Fail-closed: any read
 *     error leaves the flags all-false and the Build button locked.
 *   • The answer list is passed in (`answers`) by the host, which sources it from
 *     the read-mirror index; this screen renders and edits it but is not its
 *     write authority.
 *   • Imports NOTHING from the Node-only seam — it talks only to API routes and a
 *     server action, mirroring their JSON with local types, so it stays a clean
 *     client bundle (same posture as InterviewClient/DepartmentBoard).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Pencil,
  Check,
  X,
  Loader2,
  Building2,
  Lock,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  ClipboardList,
  Sparkles,
  CornerUpLeft,
  RotateCcw,
} from 'lucide-react';
import {
  iv,
  ivcx,
  ivScreenVariants,
  ivStaggerParent,
  ivStaggerChild,
} from './interview-theme';
import { DEPARTMENTS, departmentOf } from '@/lib/routing/department-groups';
import { refreshInterviewGate } from '@/components/interview/gate-actions';
import { fetchWithCsrfHeal, INTERVIEW_FINISH_LINES } from '@/lib/interview/browser-recovery';

/* -------------------------------------------------------------------------- */
/* public shapes                                                               */
/* -------------------------------------------------------------------------- */

/** One recorded answer, as the host hands it to the review screen. */
export interface ReviewAnswer {
  /** Stable row key (the mirror row id, or any unique string). */
  id: string;
  /** The exact question that was asked — recorded verbatim on edit. */
  question: string;
  /** The current answer text. */
  answer: string;
  /** The numeric slot, when the answer has one (drives the circle-back match). */
  questionNumber?: number | null;
  /** Phase this answer belongs to (used only to group the list). */
  phase?: string | null;
  /** Any provenance note already on the block (confirmed-from-context / updated-on). */
  provenance?: string | null;
  /** The interview-questions.ts id, when known (passed straight through on write). */
  questionId?: string | null;
  /**
   * Editable inline? Defaults to true. Set false for structured branding answers
   * (color/logo) so they keep their strict storeOn validation on the card path
   * instead of being re-typed as free text here.
   */
  editable?: boolean;
}

export interface ReviewScreenProps {
  /** The grouped answer list to render (from the read-mirror index). */
  answers?: ReviewAnswer[];
  /** The agent's plain-English read-back paragraph shown at the top. */
  synthesis?: string;
  /** Pin writes to an existing interview session; else the seam resolves one. */
  sessionId?: string;
  /** Skip the initial /state auto-load (tests / storybook). */
  autoLoad?: boolean;
  /**
   * Hand control back to the conversation to answer a skipped question. Receives
   * the question number (or null) so the host can resume the interview there.
   */
  onCircleBack?: (questionNumber: number | null) => void;
  /**
   * Hand control back to the conversation for one structured question the
   * completion gate says is still open (the "Answer now" buttons on a refusal).
   * Receives the question id.
   */
  onCircleBackStructured?: (questionId: string) => void;
  /** Notified after a successful inline edit, with the updated row. */
  onEdited?: (updated: ReviewAnswer) => void;
  className?: string;
  /**
   * AI Workforce standard-first (PHASE 6 item 6): true on a standard-prebuilt
   * box (build-state `standardPrebuild.status === "done"` — the STANDARD_READY
   * state read by the host from /api/interview/gate-status). The gated trigger
   * then reads "Apply my customizations" (the interview EDITS the prebuilt
   * foundation); legacy boxes (false/absent) keep "Build my company"
   * byte-identical. The gate mechanics are unchanged — the same three flags arm
   * the button; gate #3 is relaxed server-side for this lane (KEEPS implicit).
   */
  standardReady?: boolean;
}

/* -------------------------------------------------------------------------- */
/* JSON shapes (mirror /api/interview/state; no Node import leaks into bundle) */
/* -------------------------------------------------------------------------- */

interface GateFlags {
  genuineTranscriptReady: boolean;
  decisionCoverageComplete: boolean;
  noUnprovenancedDeclines: boolean;
}

/**
 * `gate` on GET /api/interview/state — the step gate's own status (BU-13).
 * `null` when this box runs no gate (a client tenant is never served the
 * operator's gate state) or the gate could not be read.
 */
interface GateSnapshot {
  missingRequired: string[];
  requiredTotal?: number;
  requiredAnswered?: number;
  percent?: number;
}

interface StateResponse {
  ok: boolean;
  flags: GateFlags;
  gate?: GateSnapshot | null;
  resume: {
    status: string | null;
    nextQuestionNumber: number | null;
    skippedQuestions: number[];
    totalQuestionsAnswered: number | null;
    handoffExists: boolean;
  };
  decisionCoverage: {
    complete: boolean;
    missing: string[];
    rejections: string[];
    /** Specialty ids the owner kept (`decisionCoverage.covered` on the state route). */
    covered?: string[];
    /** Specialty ids the owner removed (`decisionCoverage.declined` on the state route). */
    declined?: string[];
  };
  progress: {
    lastQuestionNumber: number | null;
    phasesComplete: string[];
    percent: number;
  };
}

/** GET /api/interview/answers — the grouped read-back this screen renders. */
interface AnswersResponseAnswer {
  id: string;
  questionId?: string;
  question: string;
  answer: string;
  loggedAt?: string;
  provenance?: string;
  editable: boolean;
}

interface AnswersResponseGroup {
  phase: string;
  label: string;
  answers: AnswersResponseAnswer[];
}

interface AnswersResponse {
  groups: AnswersResponseGroup[];
  synthesis?: string;
  skipped: number[];
}

interface CompleteMissingItem {
  gate: 'transcript' | 'decision_coverage' | 'unprovenanced_declines';
  reason: string;
  departments?: string[];
  rejections?: string[];
}

interface CompleteResponse {
  ok?: boolean;
  status?: 'pass' | 'needs-review' | 'fail';
  redirect?: string;
  reasons?: string[];
  /** Question ids the gate says are still open — each gets an "Answer now". */
  missingQuestionIds?: string[];
  message?: string;
  error?: string;
  missing?: CompleteMissingItem[];
  alreadyComplete?: boolean;
}

/**
 * A 409 from /api/interview/complete: plain-sentence reasons plus the open
 * question ids, so the screen can name what to fix and take the owner there.
 */
interface Refusal {
  reasons: string[];
  missingQuestionIds: string[];
}

/* -------------------------------------------------------------------------- */
/* constants                                                                   */
/* -------------------------------------------------------------------------- */

const ALL_GATES_FALSE: GateFlags = {
  genuineTranscriptReady: false,
  decisionCoverageComplete: false,
  noUnprovenancedDeclines: false,
};

/** The one terminal screen the /complete verdict can route us to (pass and
 *  needs-review both redirect away). */
type Outcome = { kind: 'fail'; reasons: string[] };

/* -------------------------------------------------------------------------- */
/* helpers                                                                     */
/* -------------------------------------------------------------------------- */

/** Human date in the transcript's own style (matches the answer route's stamp). */
function humanDate(): string {
  return new Date().toLocaleString('en-US', {
    month: 'long',
    day: '2-digit',
    year: 'numeric',
  });
}

/** Group answers by phase, preserving first-seen order (falls back to one group). */
function groupByPhase(answers: ReviewAnswer[]): Array<{ phase: string; rows: ReviewAnswer[] }> {
  const order: string[] = [];
  const buckets = new Map<string, ReviewAnswer[]>();
  for (const a of answers) {
    const key = (a.phase && a.phase.trim()) || 'Your answers';
    if (!buckets.has(key)) {
      buckets.set(key, []);
      order.push(key);
    }
    buckets.get(key)!.push(a);
  }
  return order.map((phase) => ({ phase, rows: buckets.get(phase)! }));
}

/**
 * Flatten the grouped GET /api/interview/answers payload into the flat
 * ReviewAnswer[] this screen edits and re-groups. The group's display `label`
 * becomes each row's `phase` so the screen's own groupByPhase reproduces the same
 * groups. loggedAt is folded into the visible provenance line when the block
 * carries no explicit provenance note of its own.
 */
function flattenAnswers(resp: AnswersResponse): ReviewAnswer[] {
  const out: ReviewAnswer[] = [];
  for (const group of resp.groups ?? []) {
    for (const a of group.answers ?? []) {
      out.push({
        id: a.id,
        question: a.question,
        answer: a.answer,
        phase: group.label,
        questionId: a.questionId ?? null,
        provenance: a.provenance ?? (a.loggedAt ? `Recorded ${a.loggedAt}` : null),
        editable: a.editable,
      });
    }
  }
  return out;
}

/** Turn a 409 /complete body into one human sentence (mirrors InterviewClient). */
function formatMissing(data: CompleteResponse): string {
  const items = data.missing ?? [];
  if (items.length === 0) {
    return (
      data.message ??
      'A few things still need finishing before we can build. Clear the list above and the button will light up.'
    );
  }
  return items
    .map((m) =>
      m.gate === 'decision_coverage' && m.departments?.length
        ? `${m.reason} (${m.departments.length} left)`
        : m.reason,
    )
    .join(' ');
}

/* -------------------------------------------------------------------------- */
/* team decisions grouped by department (UI-03)                                */
/* -------------------------------------------------------------------------- */

/** The heading for client-created identities with no shipped home department. */
export const CUSTOM_DEPARTMENTS_LABEL = 'Your custom teams';

/** One specialty's saved decision inside the department-grouped review. */
export interface ReviewSpecialtyDecision {
  id: string;
  /** True when the owner kept it, false when they removed it. */
  kept: boolean;
}

/** A department in the review, with its saved specialty decisions beneath it. */
export interface ReviewDepartmentGroup {
  id: string;
  label: string;
  specialties: ReviewSpecialtyDecision[];
}

/**
 * Group the saved team decisions by their home department — the ten departments
 * in master-document order, then "Your custom teams" last.
 *
 * Read-only: it only reads the covered (kept) and declined (removed) id lists
 * the state route already returns, and never changes a saved decision.
 */
export function groupDecisionsByDepartment(
  covered: readonly string[],
  declined: readonly string[],
): ReviewDepartmentGroup[] {
  const buckets = new Map<string, ReviewSpecialtyDecision[]>();
  const add = (id: string, kept: boolean) => {
    const department = departmentOf(id);
    const bucket = buckets.get(department);
    if (bucket) bucket.push({ id, kept });
    else buckets.set(department, [{ id, kept }]);
  };
  for (const id of covered) add(id, true);
  for (const id of declined) add(id, false);

  const groups: ReviewDepartmentGroup[] = [];
  for (const department of DEPARTMENTS) {
    const specialties = buckets.get(department.id);
    if (specialties && specialties.length > 0) {
      groups.push({ id: department.id, label: department.label, specialties });
    }
  }
  const custom = buckets.get('custom');
  if (custom && custom.length > 0) {
    groups.push({ id: 'custom', label: CUSTOM_DEPARTMENTS_LABEL, specialties: custom });
  }
  return groups;
}

/* -------------------------------------------------------------------------- */
/* component                                                                   */
/* -------------------------------------------------------------------------- */

export default function ReviewScreen({
  answers = [],
  synthesis,
  autoLoad = true,
  onCircleBack,
  onCircleBackStructured,
  onEdited,
  className,
  standardReady = false,
}: ReviewScreenProps) {
  const router = useRouter();

  // Live server truth (gate flags + skipped queue + coverage).
  const [state, setState] = useState<StateResponse | null>(null);

  // The host may pass a synthesis prop; otherwise we load it from the answers
  // route. A host-provided synthesis always wins over the fetched one.
  const [loadedSynthesis, setLoadedSynthesis] = useState<string | null>(null);
  const displaySynthesis = synthesis ?? loadedSynthesis ?? undefined;

  // Did the host hand us an answer list? When it did, we render that and never
  // clobber it with the self-fetch (the fetch is the empty-state replacement).
  const hostProvidedAnswers = answers.length > 0;

  // Local, editable copy of the answer list (seeded from props, updated on save).
  const [rows, setRows] = useState<ReviewAnswer[]>(answers);
  // Re-seed if the host swaps the answer set (e.g. after a re-fetch).
  const answersKey = answers.map((a) => `${a.id}:${a.answer}`).join('|');
  useEffect(() => {
    setRows(answers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answersKey]);

  // Build trigger.
  const [submitting, setSubmitting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  /** A 409 refusal, as plain sentences + the question ids to go back to. */
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  /** True when the server already had interviewComplete set (idempotency guard)
   *  — next press should POST with retryKick to re-fire a potentially lost kick. */
  const [needsRetryKick, setNeedsRetryKick] = useState(false);

  const flags = state?.flags ?? ALL_GATES_FALSE;
  // The step gate's own list of required questions still open (BU-16). A box
  // with no gate (a client tenant) adds no lock of its own here; whenever the
  // gate does answer, its list is the authority — an open required question
  // keeps the button locked even when the three legacy flags are all true.
  const gateMissing = state?.gate?.missingRequired ?? [];
  const gateSatisfied = !state?.gate || gateMissing.length === 0;
  const allGatesPass =
    flags.genuineTranscriptReady &&
    flags.decisionCoverageComplete &&
    flags.noUnprovenancedDeclines &&
    gateSatisfied;

  // AI Workforce standard-first (PHASE 6 item 6): the third-state trigger copy.
  // On a STANDARD_READY box the interview EDITS the prebuilt foundation (apply
  // the diff: archive confirmed declines, materialize customs, personalize the
  // kept departments), so the gated trigger reads "Apply my customizations".
  // Legacy boxes keep "Build my company" byte-identical. The gate mechanics are
  // unchanged — the same three flags arm it (gate #3 relaxed server-side).
  const triggerLabel = standardReady ? 'Apply my customizations' : 'Build my company';

  const skipped = state?.resume?.skippedQuestions ?? [];
  const missingDepts = state?.decisionCoverage?.missing?.length ?? 0;

  // The answer list is built from both reads: the recorded answers come from
  // GET /api/interview/answers, and the questions still open come from the
  // gate on GET /api/interview/state. A 409 refusal's own ids win while they
  // are on screen (they are the newest answer). Each gets an "Answer now".
  const openQuestionIds =
    refusal?.missingQuestionIds.length ? refusal.missingQuestionIds : gateMissing;

  /* ---- live state (flags + skipped queue + coverage) ---- */

  const loadState = useCallback(async () => {
    try {
      const res = await fetch('/api/interview/state', { cache: 'no-store' });
      const data = (await res.json()) as StateResponse;
      setState(data);
    } catch {
      // Fail-closed: keep the last known state; the Build button stays honest.
    }
  }, []);

  useEffect(() => {
    if (!autoLoad) return;
    void loadState();
  }, [autoLoad, loadState]);

  /* ---- live answer list (grouped read-back from the canonical files) ---- */

  const loadAnswers = useCallback(async () => {
    try {
      const res = await fetch('/api/interview/answers', { cache: 'no-store' });
      if (!res.ok) return; // fail-soft: keep the empty state, never throw
      const data = (await res.json()) as AnswersResponse;
      setRows(flattenAnswers(data));
      if (data.synthesis && data.synthesis.trim()) {
        setLoadedSynthesis(data.synthesis.trim());
      }
    } catch {
      // Fail-soft: the built-in empty state stays; the Build gate is unaffected.
    }
  }, []);

  useEffect(() => {
    // Self-load the read-back only when the host did not supply one (it renders
    // props.answers in that case). This is the replacement for the empty state.
    if (!autoLoad || hostProvidedAnswers) return;
    void loadAnswers();
  }, [autoLoad, hostProvidedAnswers, loadAnswers]);

  /* ---- inline edit (the typed text becomes that question's answer) ---- */

  const saveEdit = useCallback(
    async (row: ReviewAnswer, nextValue: string): Promise<boolean> => {
      const trimmed = nextValue.trim();
      if (!row.questionId) return false; // read-only: nothing to address it by
      if (!trimmed || trimmed === row.answer.trim()) return true; // no-op

      const res = await fetch('/api/interview/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // The answer IS the typed text: no "Updated on …" note, no `prompt`
        // (the route records the registry prompt for this question id itself).
        body: JSON.stringify({
          questionId: row.questionId,
          answer: trimmed,
        }),
      });

      if (!res.ok) return false;

      // Reflect the edit locally: the new answer plus an on-screen "updated"
      // marker. Nothing is appended to the answer body.
      const provenance = `Updated on ${humanDate()}`;
      const updated: ReviewAnswer = { ...row, answer: trimmed, provenance };
      setRows((prev) => prev.map((r) => (r.id === row.id ? updated : r)));
      onEdited?.(updated);
      // Re-read gate flags — an edit can flip genuineTranscriptReady.
      void loadState();
      return true;
    },
    [loadState, onEdited],
  );

  /* ---- the gated build trigger (same three flags as everywhere) ---- */

  const submitComplete = useCallback(async () => {
    if (!allGatesPass || submitting) return; // belt-and-suspenders
    setSubmitting(true);
    setCompleteError(null);
    setRefusal(null);
    setNeedsRetryKick(false);
    try {
      // The complete route's schema accepts {retryKick?: boolean} after MR-37 —
      // when the idempotency guard returned alreadyComplete on a prior attempt,
      // we include retryKick:true so the script re-presses and re-fires the kick.
      const res = await fetchWithCsrfHeal('/api/interview/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(needsRetryKick ? { retryKick: true } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as CompleteResponse;

      if (res.ok && data.status === 'pass') {
        // If the server already had interviewComplete set (idempotency guard hit),
        // THIS call did not re-press the script — so the build kick may have been
        // lost on the original run. Do NOT silently redirect into a possibly-dead
        // build; flag a retry so the next press sends retryKick:true and re-fires
        // the kick (MR-37). The operator gets a one-click retry, not a dead-end.
        if (data.alreadyComplete) {
          setNeedsRetryKick(true);
          // Names the trigger by its CURRENT label so the retry guidance stays
          // accurate in the standard-first third state ("Apply my customizations").
          setCompleteError(
            `This interview was already completed. If the build hasn’t started, press “${triggerLabel}” again to re-send it.`,
          );
          return;
        }
        try {
          await refreshInterviewGate();
        } catch {
          /* non-fatal — the layout's InterviewGateSync refreshes it too */
        }
        router.push(data.redirect || '/onboarding/building');
        return;
      }
      if (res.ok && data.status === 'needs-review') {
        // needs-review means the same thing as pass for the owner: the build
        // runs. Same refresh, same redirect — one outcome, one screen.
        try {
          await refreshInterviewGate();
        } catch {
          /* non-fatal — the layout's InterviewGateSync refreshes it too */
        }
        router.push(data.redirect || '/onboarding/building');
        return;
      }
      if (res.ok && data.status === 'fail') {
        setOutcome({ kind: 'fail', reasons: data.reasons ?? [] });
        return;
      }
      if (res.status === 409) {
        // If the 409 includes alreadyComplete + the interview is indeed done, flag
        // the next submission as a retry-kick so the operator can recover a lost kick.
        if (data.alreadyComplete) setNeedsRetryKick(true);
        const reasons = data.reasons ?? [];
        if (reasons.length > 0) {
          // Name what to fix: one plain sentence per reason, plus an "Answer now"
          // for every question the gate says is still open.
          setRefusal({ reasons, missingQuestionIds: data.missingQuestionIds ?? [] });
        } else {
          setCompleteError(formatMissing(data));
        }
        void loadState();
        return;
      }
      if (res.status === 429) {
        setCompleteError(data.message ?? 'Please wait a few minutes and press the button again.');
        return;
      }
      // Catch-all: flag alreadyComplete so the next press retries with a kick.
      if (data.alreadyComplete) setNeedsRetryKick(true);
      setCompleteError(
        data.message ?? "We couldn't start the build just yet. Please try again.",
      );
    } catch {
      setCompleteError('Network error — please try again.');
    } finally {
      setSubmitting(false);
    }
  }, [allGatesPass, loadState, needsRetryKick, router, submitting, triggerLabel]);

  /* ---- renders: terminal screens first ---- */

  if (outcome?.kind === 'fail') {
    return (
      <FailScreen
        reasons={outcome.reasons}
        onReview={() => {
          setOutcome(null);
          void loadState();
        }}
      />
    );
  }

  // Plain computation (not a hook) — it sits after the conditional terminal
  // returns above, so it must not be a useMemo (rules of hooks).
  const grouped = groupByPhase(rows);

  // The saved team decisions, grouped under their home department. Read-only:
  // this only displays what was already decided; it never changes a decision.
  const departmentDecisions = groupDecisionsByDepartment(
    state?.decisionCoverage?.covered ?? [],
    state?.decisionCoverage?.declined ?? [],
  );

  return (
    <div className={ivcx(iv.root, className)}>
      <div className={iv.stage} style={{ maxWidth: '52rem' }}>
        {/* ── synthesis ─────────────────────────────────────────────────── */}
        <motion.header variants={ivScreenVariants} initial="initial" animate="animate">
          <p className={iv.eyebrow}>Review</p>
          <h1 className={iv.question} style={{ fontSize: 'clamp(1.6rem, 1.1rem + 2vw, 2.4rem)' }}>
            Here&apos;s everything you told us
          </h1>
          {displaySynthesis ? (
            <div
              className={iv.card}
              style={{ marginTop: '0.9rem', display: 'flex', gap: '0.7rem', alignItems: 'flex-start' }}
            >
              <Sparkles
                className="h-5 w-5"
                aria-hidden
                style={{ color: 'var(--iv-accent-strong)', flexShrink: 0, marginTop: '0.15rem' }}
              />
              <p style={{ margin: 0, fontSize: '0.95rem', lineHeight: 1.6, color: 'var(--iv-ink-soft)', whiteSpace: 'pre-wrap' }}>
                {displaySynthesis}
              </p>
            </div>
          ) : (
            <p className={iv.lede} style={{ marginTop: '0.5rem' }}>
              Read it over, fix anything that isn&apos;t quite right, then build your company.
            </p>
          )}
        </motion.header>

        {/* ── grouped, editable answer list ─────────────────────────────── */}
        {rows.length === 0 ? (
          <div className={iv.card} style={{ textAlign: 'center', color: 'var(--iv-ink-faint)' }}>
            <ClipboardList className="h-6 w-6" aria-hidden style={{ margin: '0 auto 0.5rem' }} />
            <p style={{ margin: 0, fontSize: '0.9rem' }}>
              Your answers will appear here as you go through the interview.
            </p>
          </div>
        ) : (
          grouped.map((group) => (
            <motion.section
              key={group.phase}
              variants={ivStaggerParent}
              initial="initial"
              animate="animate"
              style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}
            >
              <h2
                style={{
                  margin: 0,
                  fontSize: '0.8rem',
                  fontWeight: 700,
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  color: 'var(--iv-ink-faint)',
                }}
              >
                {group.phase}
              </h2>
              {group.rows.map((row) => (
                <AnswerRow
                  key={row.id}
                  row={row}
                  onSave={(next) => saveEdit(row, next)}
                />
              ))}
            </motion.section>
          ))
        )}

        {/* ── team decisions, grouped by department ──────────────────────
            Each saved keep/remove shows under its home department, so the
            read-back mirrors the team screen. Read-only — nothing here changes
            a decision the owner already made. */}
        {departmentDecisions.length > 0 && (
          <motion.section
            aria-label="Your team, by department"
            variants={ivStaggerParent}
            initial="initial"
            animate="animate"
            style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}
          >
            <h2
              style={{
                margin: 0,
                fontSize: '0.8rem',
                fontWeight: 700,
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                color: 'var(--iv-ink-faint)',
              }}
            >
              Your team, by department
            </h2>
            {departmentDecisions.map((department) => (
              <motion.div
                key={department.id}
                variants={ivStaggerChild}
                className={iv.card}
                style={{ padding: '0.9rem 1rem' }}
              >
                <h3
                  style={{
                    margin: 0,
                    fontSize: '0.95rem',
                    fontWeight: 600,
                    color: 'var(--iv-ink)',
                  }}
                >
                  {department.label}
                </h3>
                <ul
                  style={{
                    listStyle: 'none',
                    margin: '0.45rem 0 0',
                    padding: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.3rem',
                  }}
                >
                  {department.specialties.map((specialty) => (
                    <li
                      key={specialty.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '0.45rem',
                        fontSize: '0.9rem',
                        color: 'var(--iv-ink-soft)',
                      }}
                    >
                      {specialty.kept ? (
                        <CheckCircle2
                          className="h-4 w-4"
                          aria-hidden
                          style={{ color: 'var(--iv-accent-strong)', flexShrink: 0 }}
                        />
                      ) : (
                        <X
                          className="h-4 w-4"
                          aria-hidden
                          style={{ color: 'var(--iv-ink-faint)', flexShrink: 0 }}
                        />
                      )}
                      <span>{specialty.id}</span>
                      <span style={{ fontSize: '0.78rem', color: 'var(--iv-ink-faint)' }}>
                        {specialty.kept ? 'Kept' : 'Removed'}
                      </span>
                    </li>
                  ))}
                </ul>
              </motion.div>
            ))}
          </motion.section>
        )}

        {/* ── keep a copy: the durable questions-and-answers document ──────
            A byte-faithful download of the canonical answers file (every
            question asked + every answer given), served read-only by
            /api/interview/answers/export. */}
        {rows.length > 0 && (
          <p style={{ margin: 0, textAlign: 'right' }}>
            <a
              href="/api/interview/answers/export?download=1"
              className={iv.btnQuiet}
              download
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}
            >
              <ClipboardList className="h-4 w-4" aria-hidden />
              Download a copy of your answers
            </a>
          </p>
        )}

        {/* ── skipped-question circle-back queue ────────────────────────── */}
        {skipped.length > 0 && (
          <SkippedQueue skipped={skipped} onCircleBack={onCircleBack} />
        )}

        {/* ── the gate checklist + gated build ──────────────────────────── */}
        <BuildGate
          flags={flags}
          allGatesPass={allGatesPass}
          missingDepts={missingDepts}
          submitting={submitting}
          completeError={completeError}
          refusal={refusal}
          openQuestionIds={openQuestionIds}
          onAnswerNow={onCircleBackStructured}
          onBuild={() => void submitComplete()}
          standardReady={standardReady}
        />
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* answer row (scannable + inline editor side-by-side)                         */
/* -------------------------------------------------------------------------- */

function AnswerRow({
  row,
  onSave,
}: {
  row: ReviewAnswer;
  onSave: (next: string) => Promise<boolean>;
}) {
  // A row with no question id is read-only: an edit posts {questionId, answer},
  // and there is no id to address the answer by.
  const editable = row.editable !== false && Boolean(row.questionId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(row.answer);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);

  const begin = useCallback(() => {
    setDraft(row.answer);
    setError(null);
    setEditing(true);
  }, [row.answer]);

  useEffect(() => {
    if (editing) taRef.current?.focus();
  }, [editing]);

  const cancel = useCallback(() => {
    setEditing(false);
    setError(null);
  }, []);

  const commit = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    const ok = await onSave(draft);
    setSaving(false);
    if (ok) setEditing(false);
    else setError("That didn't save — please try again.");
  }, [draft, onSave, saving]);

  return (
    <motion.div variants={ivStaggerChild} className={iv.card} style={{ padding: '0.9rem 1rem' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem' }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 600, color: 'var(--iv-ink)' }}>
            {row.question}
          </p>

          {!editing ? (
            <p
              style={{
                margin: '0.35rem 0 0',
                fontSize: '0.95rem',
                lineHeight: 1.5,
                color: 'var(--iv-ink-soft)',
                whiteSpace: 'pre-wrap',
              }}
            >
              {row.answer}
            </p>
          ) : (
            <div style={{ marginTop: '0.5rem' }}>
              <textarea
                ref={taRef}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void commit();
                  }
                  if (e.key === 'Escape') cancel();
                }}
                rows={3}
                className={iv.input}
                style={{
                  width: '100%',
                  resize: 'vertical',
                  background: 'var(--iv-surface-2)',
                  border: '1px solid var(--iv-line-strong)',
                  borderRadius: 'var(--iv-radius-sm)',
                  padding: '0.55rem 0.7rem',
                  color: 'var(--iv-ink)',
                  fontSize: '0.95rem',
                  lineHeight: 1.5,
                }}
              />
              {error && (
                <p style={{ margin: '0.4rem 0 0', fontSize: '0.8rem', color: '#b42318' }}>{error}</p>
              )}
              <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.55rem' }}>
                <button
                  type="button"
                  onClick={() => void commit()}
                  disabled={saving || !draft.trim()}
                  className={iv.btnPrimary}
                >
                  {saving ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  ) : (
                    <Check className="h-4 w-4" aria-hidden />
                  )}
                  Save
                </button>
                <button type="button" onClick={cancel} disabled={saving} className={iv.btnGhost}>
                  <X className="h-4 w-4" aria-hidden />
                  Cancel
                </button>
              </div>
            </div>
          )}

          {!editing && row.provenance && (
            <p style={{ margin: '0.3rem 0 0', fontSize: '0.72rem', color: 'var(--iv-ink-faint)' }}>
              {row.provenance}
            </p>
          )}
        </div>

        {!editing && editable && (
          <button
            type="button"
            onClick={begin}
            aria-label={`Edit answer: ${row.question}`}
            className={iv.btnQuiet}
            style={{ flexShrink: 0, padding: '0.35rem 0.6rem', fontSize: '0.8rem' }}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden />
            Edit
          </button>
        )}
      </div>
    </motion.div>
  );
}

/* -------------------------------------------------------------------------- */
/* skipped-question circle-back queue                                          */
/* -------------------------------------------------------------------------- */

function SkippedQueue({
  skipped,
  onCircleBack,
}: {
  skipped: number[];
  onCircleBack?: (questionNumber: number | null) => void;
}) {
  return (
    <motion.section
      variants={ivScreenVariants}
      initial="initial"
      animate="animate"
      className={iv.card}
      style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
        <CornerUpLeft className="h-4 w-4" aria-hidden style={{ color: 'var(--iv-accent-strong)' }} />
        <h2 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 600, color: 'var(--iv-ink)' }}>
          Questions to circle back to
        </h2>
      </div>
      <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--iv-ink-faint)' }}>
        You skipped {skipped.length} question{skipped.length === 1 ? '' : 's'}. Answer them now for a
        richer workforce, or leave them — they won&apos;t block your build.
      </p>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
        {skipped.map((n) => (
          <li
            key={n}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              padding: '0.5rem 0.6rem',
              borderRadius: 'var(--iv-radius-sm)',
              background: 'var(--iv-surface-2)',
            }}
          >
            <span style={{ fontSize: '0.9rem', color: 'var(--iv-ink-soft)' }}>Question {n}</span>
            <button
              type="button"
              onClick={() => onCircleBack?.(n)}
              disabled={!onCircleBack}
              className={iv.btnGhost}
              style={{ padding: '0.3rem 0.6rem', fontSize: '0.8rem' }}
            >
              Answer this now
            </button>
          </li>
        ))}
      </ul>
    </motion.section>
  );
}

/* -------------------------------------------------------------------------- */
/* gate checklist + gated build button                                         */
/* -------------------------------------------------------------------------- */

function BuildGate({
  flags,
  allGatesPass,
  missingDepts,
  submitting,
  completeError,
  refusal,
  openQuestionIds,
  onAnswerNow,
  onBuild,
  standardReady,
}: {
  flags: GateFlags;
  allGatesPass: boolean;
  missingDepts: number;
  submitting: boolean;
  completeError: string | null;
  /** A 409 refusal: plain reasons + the question ids still open. */
  refusal: Refusal | null;
  /** Required questions the gate says are still open (or a refusal's ids). */
  openQuestionIds: string[];
  /** Hands one open structured question back to the conversation. */
  onAnswerNow?: (questionId: string) => void;
  onBuild: () => void;
  /** AI Workforce standard-first (PHASE 6 item 6): the third-state copy — the
   *  trigger reads "Apply my customizations" and the checklist heading speaks
   *  tailoring, since the foundation is ALREADY BUILT and this press applies
   *  the owner's diff. Legacy (false) keeps the build-from-scratch wording. */
  standardReady: boolean;
}) {
  // One label for every state of the trigger button (busy / armed / locked) so
  // the standard-first wording cannot drift between button states.
  const triggerLabel = standardReady ? 'Apply my customizations' : 'Build my company';
  return (
    <motion.section
      variants={ivScreenVariants}
      initial="initial"
      animate="animate"
      className={iv.card}
      style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}
    >
      <h2 className="flex items-center" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.95rem', fontWeight: 600, color: 'var(--iv-ink)' }}>
        <ShieldCheck className="h-4 w-4" aria-hidden style={{ color: 'var(--iv-accent-strong)' }} />
        {standardReady ? 'Before we apply your customizations' : 'Before we can build'}
      </h2>
      {/* UX-A: what pressing the trigger really does — three short lines, no
          minute promise and no message that a blocked finalization may never
          send. The live progress lives on the next page and the dashboard. */}
      <ul
        data-testid="interview-finish-lines"
        style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '0.3rem' }}
      >
        {INTERVIEW_FINISH_LINES.map((line) => (
          <li key={line} style={{ fontSize: '0.85rem', color: 'var(--iv-ink-soft)' }}>
            {line}
          </li>
        ))}
      </ul>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
        <GateRow done={flags.genuineTranscriptReady} label="Interview recorded" />
        <GateRow
          done={flags.decisionCoverageComplete}
          label={
            flags.decisionCoverageComplete
              ? 'Departments decided'
              : `Departments decided${missingDepts ? ` (${missingDepts} left)` : ''}`
          }
        />
        <GateRow done={flags.noUnprovenancedDeclines} label="Choices confirmed" />
      </ul>

      {completeError && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: '0.5rem',
            borderRadius: 'var(--iv-radius-sm)',
            border: '1px solid #e5c07a',
            background: '#fdf6e3',
            padding: '0.7rem 0.8rem',
            fontSize: '0.85rem',
            color: '#8a6d1f',
          }}
        >
          <AlertTriangle className="h-4 w-4" aria-hidden style={{ flexShrink: 0, marginTop: '0.1rem' }} />
          <p style={{ margin: 0 }}>{completeError}</p>
        </div>
      )}

      {/* A refusal names what to fix, in plain sentences. */}
      {refusal && (
        <div
          role="alert"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: '0.6rem',
            borderRadius: 'var(--iv-radius-sm)',
            border: '1px solid #e5c07a',
            background: '#fdf6e3',
            padding: '0.7rem 0.8rem',
            fontSize: '0.85rem',
            color: '#8a6d1f',
          }}
        >
          <p style={{ margin: 0 }}>
            Almost there. One more thing we need:
          </p>
          <ul
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: '0.4rem',
            }}
          >
            {refusal.reasons.map((reason, i) => (
              <li
                key={i}
                style={{ display: 'flex', alignItems: 'flex-start', gap: '0.45rem' }}
              >
                <AlertTriangle
                  className="h-4 w-4"
                  aria-hidden
                  style={{ flexShrink: 0, marginTop: '0.1rem' }}
                />
                <span>{reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* The gate's own open required questions are listed here even before the
          trigger is pressed, so a locked button always says what is missing. */}
      {openQuestionIds.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem' }}>
          {openQuestionIds.map((questionId) => (
            <button
              key={questionId}
              type="button"
              onClick={() => onAnswerNow?.(questionId)}
              disabled={!onAnswerNow}
              className={iv.btnGhost}
              style={{ padding: '0.3rem 0.6rem', fontSize: '0.8rem' }}
            >
              Answer now
            </button>
          ))}
        </div>
      )}

      <button
        type="button"
        onClick={onBuild}
        disabled={!allGatesPass || submitting}
        aria-disabled={!allGatesPass || submitting}
        className={ivcx(iv.btnPrimary, (!allGatesPass || submitting) && 'is-busy')}
        style={{
          width: '100%',
          justifyContent: 'center',
          opacity: !allGatesPass || submitting ? 0.55 : 1,
          cursor: !allGatesPass || submitting ? 'not-allowed' : 'pointer',
        }}
      >
        {submitting ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
            {standardReady ? 'Applying…' : 'Building…'}
          </>
        ) : allGatesPass ? (
          <>
            <Building2 className="h-5 w-5" aria-hidden />
            {triggerLabel}
          </>
        ) : (
          <>
            <Lock className="h-4 w-4" aria-hidden />
            {triggerLabel}
          </>
        )}
      </button>
      {!allGatesPass && (
        <p style={{ margin: 0, textAlign: 'center', fontSize: '0.78rem', color: 'var(--iv-ink-faint)' }}>
          Finish the checklist above to unlock.
        </p>
      )}
    </motion.section>
  );
}

function GateRow({ done, label }: { done: boolean; label: string }) {
  return (
    <li style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', fontSize: '0.9rem' }}>
      {done ? (
        <CheckCircle2 className="h-4 w-4" aria-hidden style={{ color: 'var(--iv-accent-strong)', flexShrink: 0 }} />
      ) : (
        <Lock className="h-4 w-4" aria-hidden style={{ color: 'var(--iv-ink-faint)', flexShrink: 0 }} />
      )}
      <span style={{ color: done ? 'var(--iv-ink)' : 'var(--iv-ink-faint)' }}>{label}</span>
    </li>
  );
}

/* -------------------------------------------------------------------------- */
/* terminal screens: needs-review + fail (distinct renders)                    */
/* -------------------------------------------------------------------------- */

function FailScreen({ reasons, onReview }: { reasons: string[]; onReview: () => void }) {
  return (
    <div className={iv.root}>
      <div className={iv.stage} style={{ maxWidth: '34rem' }}>
        <div style={{ textAlign: 'center' }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              height: '4rem',
              width: '4rem',
              borderRadius: 'var(--iv-radius)',
              background: '#fdecec',
              marginBottom: '0.5rem',
            }}
          >
            <AlertTriangle className="h-8 w-8" aria-hidden style={{ color: '#b42318' }} />
          </div>
          <h1 className={iv.question} style={{ fontSize: '1.6rem' }}>
            A few answers need another look
          </h1>
          <p className={iv.lede}>
            We couldn&apos;t start the build yet. Here&apos;s what to revisit, then try again.
          </p>
        </div>

        {reasons.length > 0 && (
          <div className={iv.card}>
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              {reasons.map((r, i) => (
                <li key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: '0.55rem', fontSize: '0.9rem', color: 'var(--iv-ink-soft)' }}>
                  <AlertTriangle className="h-4 w-4" aria-hidden style={{ color: '#b42318', flexShrink: 0, marginTop: '0.1rem' }} />
                  <span>{r}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <button type="button" onClick={onReview} className={iv.btnPrimary} style={{ width: '100%', justifyContent: 'center' }}>
          <RotateCcw className="h-5 w-5" aria-hidden />
          Review my answers
        </button>
      </div>
    </div>
  );
}
