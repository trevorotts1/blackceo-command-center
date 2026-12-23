'use client';

/**
 * P2-02 — TASK-DETAIL WINDOW panels.
 *
 * The task modal's tabs/fields were defined but never populated or shown. These
 * panels FILL IN and ACTUALLY USE the rich fields the `Task` interface already
 * carries but the form never surfaced: which persona is working on a task AND
 * WHY, the voice/topic/audience blend, the SOP, the planning metadata, and the
 * honest "why is this blocked / what do you need to decide" transparency.
 *
 * Every panel renders a DESIGNED empty-state when its data is absent — never a
 * dead control and never a raw NULL (P2-02 step 6).
 */

import { useEffect, useState } from 'react';
import { Bot, FileText, GitBranch, AlertTriangle, ChevronDown, Users, CheckCircle2, RotateCw, Clock, Package, Info } from 'lucide-react';
import type { Task } from '@/lib/types';
// FIX 36 — the recognized board-producer source set + normalizer now live in
// ONE canonical module (src/lib/board-sources.ts) shared with
// /api/tasks/[id]/status, so the 403 gate and this panel's honest empty-copy
// can never drift apart again. The panel adds only the human LABELS on top.
import { RECOGNIZED_BOARD_SOURCES, normalizeBoardSource, BOARD_SOURCE_LABELS } from '@/lib/board-sources';
import { explainBlock, whoFixesText } from '@/lib/block-explanations';
// U42 (C-11) — reuse the EXACT card-face chip components for the modal's
// multi-persona plan + per-page/per-part scoped-blend rows. Single source: the
// modal must never re-derive or restate what the board card already renders,
// only surface the SAME rows in the task-detail window (C+I.0 point 10 /
// spec L1176-1179).
import { PersonaSlotChips, PersonaScopeChips } from './kanban/TaskCard';
import { FunnelCardLink } from './kanban/FunnelCardLink';
// Item 19 — the engine park panel (plain-words park record + the engine's
// own resume path), shared with the presentation parent card face.
import { PresentationEnginePanel } from './kanban/PresentationEnginePanel';

// A slug like "russell-brunson" → "Russell Brunson" for display. Presentation
// only — the authoritative name is persona_name when the selector resolved one.
function humanizeSlug(slug: string): string {
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function formatScore(score?: number | null): string | null {
  if (typeof score !== 'number' || score <= 0) return null;
  // Scores are 0..1 fits; a >1 value is already a percentage-ish number.
  const pct = score <= 1 ? Math.round(score * 100) : Math.round(score);
  return `${pct}% match`;
}

/**
 * U42 (C-11) sub-item 2 — "honest engine-card persona surface". Recognized
 * board-producer sources (INGEST-10 `RECOGNIZED_BOARD_SOURCES`, now imported
 * from src/lib/board-sources.ts per FIX 36): Skill 6 (funnel/survey/
 * web-development), the Anthology Engine (anthology), and the Presentations
 * engine (build_deck / presentations / build_deck_phase /
 * presentation-interview-app / podcast-engine). Producer-ingested
 * cards are NOT routed through the CC selector the way an organic task is
 * (C+I.0 point 13 / D-C3 grounding: producer cards move themselves, no CC
 * dispatch routing fires from this card family), so the generic "one is
 * selected automatically when the task leaves Backlog" empty copy is not true
 * for them — this UI-only distinction picks an honest producer-specific empty
 * copy instead, read-only from the already-immutable `tasks.source` column
 * (falls back to the legacy `Source: <value>` description marker for a
 * pre-migration row, same fallback order `resolveBoardSource` uses).
 */
// STRANDED-02: the label map moved to src/lib/board-sources.ts, next to the
// RECOGNIZED_BOARD_SOURCES set it labels, so the board-hygiene job can name the
// owning engine without importing this 'use client' module. Re-exported here
// under its original name so every existing consumer is unchanged.
const RECOGNIZED_ENGINE_SOURCES: Record<string, string> = BOARD_SOURCE_LABELS;

const LEGACY_ENGINE_SOURCE_MARKER = /^Source:\s*(funnel|survey|web-development|anthology)\s*$/m;

// U104 (E4-7) — exported so the OTHER engine-mirrored-honesty surfaces (the
// GatePanel-adjacent Planning/Activity/Deliverables/Sessions tabs in
// TaskModal) resolve the SAME producer label this panel already proved out in
// U42, instead of re-deriving the source→label mapping a second time.
//
// FIX 36 — membership comes from the shared RECOGNIZED_BOARD_SOURCES set via
// normalizeBoardSource() (not a second hand-rolled list), and a STAMPED source
// that the set recognizes but that carries no display label still resolves to
// the normalized source itself instead of falling through to null.
export function engineSourceLabel(task: Pick<Task, 'source' | 'description'>): string | null {
  const normalized = normalizeBoardSource(task.source);
  if (normalized) return RECOGNIZED_ENGINE_SOURCES[normalized] ?? normalized;
  if (
    typeof task.source !== 'string' &&
    typeof task.description === 'string' &&
    task.description.match(LEGACY_ENGINE_SOURCE_MARKER)
  ) {
    const m = task.description.match(LEGACY_ENGINE_SOURCE_MARKER)!;
    return RECOGNIZED_ENGINE_SOURCES[m[1]] ?? null;
  }
  return null;
}

// FIX 36 — re-exported so consumers (TaskModal's mirrored tabs) can ask
// "is this a signed producer card?" from the same canonical set the 403 gate
// uses, instead of duplicating the list a third time.
export { RECOGNIZED_BOARD_SOURCES };

/**
 * "Who's Working On This" — task persona (name + mode + score) with the stored
 * one-sentence WHY, plus voice/topic/audience chips when the task went through a
 * persona blend. `blend_directive` shows on expand.
 */
export function WhoIsWorkingPanel({ task }: { task: Task }) {
  const hasPersona = Boolean(task.persona_id);
  const hasBlend = Boolean(task.voice_persona_id || task.topic_persona_id || task.audience_label);
  // U42 (C-11) sub-item 2 — only consulted for the empty-state COPY below; a
  // producer card that DOES carry a persona/blend (B-U7 producer-pinned
  // bundle, or any future producer metadata) always takes the populated
  // branch above unchanged — this never suppresses a real value.
  const engineSource = !hasPersona && !hasBlend ? engineSourceLabel(task) : null;

  const personaName =
    task.persona_name && task.persona_name !== 'N/A'
      ? task.persona_name
      : task.persona_id
        ? humanizeSlug(task.persona_id)
        : null;

  const scoreLabel = formatScore(task.persona_score);

  const voiceLabel =
    task.voice_persona_id
      ? task.voice_persona_id === task.persona_id && personaName
        ? personaName
        : humanizeSlug(task.voice_persona_id)
      : null;
  const topicLabel = task.topic_persona_id ? humanizeSlug(task.topic_persona_id) : null;

  return (
    <div className="rounded-xl border border-gray-200 bg-gray-50 p-4">
      {/* K02 — the card detail's "Open campaign" link; renders nothing for any other source. */}
      <FunnelCardLink task={task} variant="detail" />
      <div className="mb-3 flex items-center gap-2">
        <div className="rounded-full bg-indigo-100 p-1.5">
          <Bot className="h-4 w-4 text-indigo-600" />
        </div>
        <h4 className="text-sm font-semibold text-gray-900">Who&apos;s Working On This</h4>
      </div>

      {hasPersona ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-gray-900">{personaName}</span>
            {task.persona_mode && (
              <span className="inline-flex items-center rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 border border-indigo-200">
                {task.persona_mode}
              </span>
            )}
            {scoreLabel && (
              <span className="inline-flex items-center rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-600 border border-gray-200">
                {scoreLabel}
              </span>
            )}
          </div>
          {/* WHY — the stored one-sentence reason (persona_reason). Honest
              empty-state when a pin predates the reason column. */}
          {task.persona_reason ? (
            <p className="text-xs text-gray-600">
              <span className="font-medium text-gray-500">Why: </span>
              {task.persona_reason}
            </p>
          ) : (
            <p className="text-xs italic text-gray-400">
              No selection reason on record for this persona pick.
            </p>
          )}
        </div>
      ) : engineSource ? (
        <p className="text-sm italic text-gray-400" data-testid="engine-card-empty-persona">
          Captured via {engineSource} — this card family does not carry a Command Center
          persona pin unless the build reported one. No persona/voice metadata was included
          with this build.
        </p>
      ) : (
        <p className="text-sm italic text-gray-400">
          No persona assigned yet — one is selected automatically when the task leaves Backlog.
        </p>
      )}

      {/* Voice / Topic / Audience blend chips — only when the task carries the
          blend mirror columns (a content task that went through --blend). */}
      {hasBlend && (
        <div className="mt-3 border-t border-gray-200 pt-3">
          <div className="flex flex-wrap gap-2">
            {voiceLabel && (
              <span className="inline-flex items-center gap-1 rounded-md bg-purple-50 px-2 py-1 text-[11px] font-medium text-purple-700 border border-purple-200">
                VOICE: {voiceLabel}
              </span>
            )}
            {topicLabel && (
              <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-1 text-[11px] font-medium text-blue-700 border border-blue-200">
                TOPIC: {topicLabel}
              </span>
            )}
            {task.audience_label && (
              <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-1 text-[11px] font-medium text-emerald-700 border border-emerald-200">
                AUDIENCE: {task.audience_label}
              </span>
            )}
          </div>
          {task.blend_directive && (
            <details className="group mt-2">
              <summary className="flex cursor-pointer list-none items-center gap-1 text-[11px] font-medium text-gray-500 hover:text-gray-700">
                <ChevronDown className="h-3 w-3 transition-transform group-open:rotate-180" />
                Blend directive
              </summary>
              <p className="mt-1 rounded-md bg-white border border-gray-200 p-2 text-[11px] leading-relaxed text-gray-600">
                {task.blend_directive}
              </p>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * U42 (C-11) — "Task-detail card FULLY populated — personas included" (master
 * spec v2 §C+I.2, unit C-11, master id U42).
 *
 * Closes the verified gap at C+I.0 point 10: the board card already renders
 * two families of multi-persona chip rows — `PersonaSlotChips` (the
 * decomposed sub-task plan, `subtask_personas`, DEP-5/F3.7+F3.9) and
 * `PersonaScopeChips` (the per-page/per-part scoped blend, `persona_bundle_
 * scopes`, A-U5 §A.6, generalized to per-part governance by U115 §E6-1) — but
 * the task-detail modal rendered NEITHER (targeted grep confirmed NOT-FOUND
 * in `TaskModal.tsx` + `TaskOverviewPanels.tsx`). This panel surfaces BOTH,
 * reusing the exact card-face components so the modal and the card can never
 * diverge (single source, no re-derivation).
 *
 * Sub-item 4 (U115 per-part governance, E6-1, closes G7) reuses this SAME
 * `persona_bundle_scopes` table and `PersonaScopeChips` component — U115
 * persists per-part rows keyed `(task_id, part_id)` into the identical
 * `task_persona_bundle_scope` table A-U5 already writes for per-PAGE funnel
 * blends (master spec L2465: "reuses the U5 scoped-bundle table + chip
 * pattern — never a new bundle store"). No producer currently writes a
 * part-scoped row (that ingest wiring is separate, un-landed work — see
 * U115's PR), so this block has nothing to show on a live box today — never
 * invented, never a stub control.
 *
 * CORRECTION (U115 build note): an earlier version of this comment claimed
 * the render side would "require zero further change" once U115's per-part
 * rows arrive. That was FALSE for acceptance (c)'s audience half — audience
 * was absent from the schema (migration 105), the type (`TaskPersonaBundleScope`),
 * the loader (`loadPersonaBundleScopes`), and the chip (`PersonaScopeChips`).
 * U115's migration 107 + the accompanying persist/load/render changes closed
 * that gap directly in this same component chain (via `PersonaScopeChips`,
 * TaskCard.tsx) — the panel itself needed no changes, but the claim that
 * NOTHING needed to change anywhere was not accurate before this landed.
 *
 * Each block independently honors the card face's own >=2-row chip threshold
 * (`PersonaSlotChips`/`PersonaScopeChips` already return null below that), so
 * a single-persona / single-scope task renders NO plan block at all — never a
 * dead "no plan" placeholder for the common case.
 */
export function PersonaPlanPanel({
  task,
}: {
  task: Pick<Task, 'subtask_personas' | 'persona_bundle_scopes'>;
}) {
  const planCount = Array.isArray(task.subtask_personas) ? task.subtask_personas.length : 0;
  const scopeCount = Array.isArray(task.persona_bundle_scopes) ? task.persona_bundle_scopes.length : 0;
  const hasPlan = planCount >= 2;
  const hasScopes = scopeCount >= 2;

  // Nothing to show: mirrors the card face's own >=2 rule exactly, so the
  // panel never renders an empty shell for a plain single-persona task.
  if (!hasPlan && !hasScopes) return null;

  return (
    <div className="rounded-xl border border-gray-200 bg-gray-50 p-4" data-testid="persona-plan-panel">
      <div className="mb-3 flex items-center gap-2">
        <div className="rounded-full bg-violet-100 p-1.5">
          <Users className="h-4 w-4 text-violet-600" />
        </div>
        <h4 className="text-sm font-semibold text-gray-900">Persona Plan</h4>
      </div>

      {hasPlan && (
        <div className={hasScopes ? 'mb-3' : undefined}>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">
            Sub-task plan
          </p>
          <PersonaSlotChips task={task} />
        </div>
      )}

      {hasScopes && (
        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">
            Per-page / per-part blend
          </p>
          <PersonaScopeChips task={task} />
        </div>
      )}
    </div>
  );
}

/**
 * The SOP surfaced as a named link with a "change" affordance that reuses the
 * caller's existing Add-an-SOP flow (never a second one). Empty-state when no
 * SOP is attached.
 */
export function TaskSopPanel({
  task,
  onChangeSop,
  changing,
}: {
  task: Task;
  onChangeSop: () => void;
  changing?: boolean;
}) {
  const [sopTitle, setSopTitle] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // CRT-001: whether the attached sop_id resolves to a LIVE row. A 404 here
  // means the pointer is dead (id missing or soft-deleted), not that the read
  // machinery broke — and it must never render as a bare "Missing: SOP" with
  // no way forward. A 500/network failure is the opposite: unknown state, so
  // the panel says the title could not be verified and keeps the id visible.
  //
  // CRT-002: a 404 alone is NOT the whole dead-pointer set. GET /api/sops/[id]
  // has no deleted_at filter and DELETE only stamps deleted_at, so a
  // SOFT-DELETED SOP comes back 200 with its row — and this panel would render
  // it as an ordinary live link while the Triad banner (checkTriad /
  // isLiveSopId, src/lib/sops.ts) already called it missing. The liveness
  // predicate is the row's own `deleted_at`, the same column and polarity
  // isLiveSopId() reads (`!!row && !row.deleted_at`); it is checked on the row
  // this same fetch already carries, so the panel and the Triad banner cannot
  // drift apart again.
  const [sopMissing, setSopMissing] = useState(false);
  const [sopUnverified, setSopUnverified] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!task.sop_id) {
      setSopTitle(null);
      setSopMissing(false);
      setSopUnverified(false);
      return;
    }
    setLoading(true);
    setSopMissing(false);
    setSopUnverified(false);
    fetch(`/api/sops/${encodeURIComponent(task.sop_id)}`)
      .then((res) => {
        if (res.status === 404) {
          if (!cancelled) setSopMissing(true);
          return null;
        }
        if (!res.ok) {
          if (!cancelled) setSopUnverified(true);
          return null;
        }
        return res.json();
      })
      .then((data) => {
        if (cancelled || !data) return;
        // /api/sops/[id] returns the SOP row (or { sop }) — tolerate both shapes.
        const sop = data?.sop ?? data;
        // CRT-002: the GET carries deleted_at (SELECT *), so a soft-deleted row
        // arrives here as 200. Same predicate as isLiveSopId(): a row whose
        // deleted_at is set is NOT live, whatever the status code said.
        if (sop && typeof sop === 'object' && (sop as { deleted_at?: string | null }).deleted_at) {
          setSopMissing(true);
          return;
        }
        setSopTitle(sop?.title || sop?.name || null);
      })
      .catch(() => {
        if (!cancelled) setSopUnverified(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.sop_id]);

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <div className="rounded-full bg-amber-100 p-1.5">
            <FileText className="h-4 w-4 text-amber-700" />
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">SOP</p>
            {task.sop_id ? (
              sopMissing ? (
                // CRT-001: dead pointer (id missing or soft-deleted) — say so
                // explicitly and point at the one-click repair the Triad banner
                // already offers, instead of a bare id or a "Missing: SOP" pill
                // with no way forward.
                <p className="text-sm font-medium text-red-700" data-testid="task-sop-dead">
                  Attached playbook no longer exists — re-attach below.
                </p>
              ) : (
                <a
                  href={`/sops/${encodeURIComponent(task.sop_id)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate text-sm font-medium text-indigo-600 hover:underline"
                  title={sopTitle || task.sop_id}
                >
                  {loading ? 'Loading SOP…' : sopUnverified ? `Attached playbook (could not verify): ${task.sop_id}` : sopTitle || humanizeSlug(task.sop_id)}
                </a>
              )
            ) : (
              <p className="text-sm italic text-gray-400">No SOP attached</p>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onChangeSop}
          disabled={changing}
          className="flex-shrink-0 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-60"
        >
          {changing ? 'Finding…' : task.sop_id ? 'Change' : 'Add an SOP'}
        </button>
      </div>
    </div>
  );
}

/**
 * U37 (C-06, master spec v2 §C+I.2) — S2 class-b visibility panel: "routed but
 * not runnable" surfaced in the task-detail modal, not only in the activity
 * feed. Renders the hold message VERBATIM (task.dispatch_hold.message — the
 * exact string task-dispatcher.ts wrote, fix instruction included: "Wire the
 * department runtime to release."), never re-derived or paraphrased. Display
 * only — no lifecycle change; the existing block-on-cap path
 * (recordDispatchFailure) is untouched and owns its own BlockedReasonPanel
 * surface once the cap is actually hit.
 */
export function DispatchHoldPanel({ task }: { task: Task }) {
  if (!task.dispatch_hold) return null;

  return (
    <div
      className="rounded-xl border border-orange-300 bg-orange-50 p-4"
      data-testid="dispatch-hold-panel"
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 text-orange-600" />
        <h4 className="text-sm font-semibold text-orange-900">Agent not wired on this box</h4>
      </div>
      <p className="mt-2 text-xs text-orange-800" data-testid="dispatch-hold-message">
        {task.dispatch_hold.message}
      </p>
    </div>
  );
}

/**
 * U061 — The blocked-task transparency panel. Explains WHY the task is blocked,
 * what heal is doing, what artifacts are already banked, and what the client
 * can do (including a Resume action). Extends the original migration 073 panel
 * (block_reason / block_needs / block_audience) with the heal-attempt data
 * (migration 077: dispatch_attempts / next_dispatch_eligible_at) that existed
 * in the database and was rendered by nothing before this unit.
 */
export function BlockedReasonPanel({ task }: { task: Task }) {
  // Was `if (task.status !== 'blocked') return null;` here, ABOVE every hook
  // below (react-hooks/rules-of-hooks). Hook order became conditional on
  // task.status, which React requires to be identical on every render of the
  // same component instance. Fix: hoist every hook above the early return so
  // hook count/order is unconditional, and push the "blocked" gating that used
  // to skip them entirely INTO each hook's own body instead (see `isBlocked`
  // checks below) so a non-blocked render still calls the hooks (satisfying
  // rules-of-hooks) but performs none of the work the early return used to
  // prevent (no fetch, no interval) -- externally-observable behavior unchanged.
  const isBlocked = task.status === 'blocked';

  const isOwner = task.block_audience === 'OWNER';
  // E2: an "our side" stop says so. "Blocked — action needed" told a client to
  // act on something only an operator can do (every-channel report, A1–A11).
  // The raw reason code stays on the task row, the events row and the activity
  // trail — that is the operator's view; this panel is the client's.
  const heading = isOwner ? 'NEEDS YOUR DECISION' : 'Paused. A problem on our side.';
  // E2: a machine reason is translated through the one table. A plain-sentence
  // reason (QC stop, campaign hold, audience timeout) has no entry and keeps
  // rendering exactly as stored.
  const explained = explainBlock(task.block_reason);

  // block_gaps is a JSON-encoded string[] when present.
  let gaps: string[] = [];
  let gapsMalformed = false;
  if (task.block_gaps) {
    try {
      const parsed = JSON.parse(task.block_gaps);
      if (Array.isArray(parsed)) gaps = parsed.filter((g) => typeof g === 'string');
    } catch {
      gaps = [];
      gapsMalformed = true;
    }
  }

  const hasAny = Boolean(task.block_reason || task.block_needs || gaps.length > 0 || gapsMalformed);

  // Heal-attempt rendering: only when dispatch_attempts > 0
  const hasHealAttempts =
    typeof task.dispatch_attempts === 'number' && task.dispatch_attempts > 0;

  // Countdown to next_dispatch_eligible_at
  const [retryCountdown, setRetryCountdown] = useState<string>('');
  useEffect(() => {
    if (!isBlocked || !hasHealAttempts || !task.next_dispatch_eligible_at) {
      setRetryCountdown('');
      return;
    }
    const tick = () => {
      const now = Date.now();
      const target = new Date(task.next_dispatch_eligible_at!).getTime();
      const diff = target - now;
      if (diff <= 0) {
        setRetryCountdown('now');
        clearInterval(timer);
        return;
      }
      const sec = Math.floor(diff / 1000);
      const min = Math.floor(sec / 60);
      const remainSec = sec % 60;
      if (min > 0) {
        setRetryCountdown(`in ${min}m ${remainSec}s`);
      } else {
        setRetryCountdown(`in ${sec}s`);
      }
    };
    // `timer` is a const assigned once from setInterval (prefer-const fix for
    // the old `let timer` that was only ever written once). It must exist
    // before `tick` can reference it, so create the interval first and invoke
    // `tick` once manually right after for the immediate first update — same
    // two operations as before, reordered so the single assignment can be a
    // `const` instead of a `let` assigned after declaration.
    const timer = setInterval(tick, 1000);
    tick();
    return () => clearInterval(timer);
  }, [isBlocked, hasHealAttempts, task.next_dispatch_eligible_at]);

  // Artifacts-banked: fetch a count from /api/tasks/{id}/deliverables
  const [artifactCount, setArtifactCount] = useState<number | null>(null);
  const [artifactLoaded, setArtifactLoaded] = useState(false);
  useEffect(() => {
    if (!isBlocked || !task.id) return;
    let cancelled = false;
    fetch(`/api/tasks/${task.id}/deliverables`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((data: unknown[]) => {
        if (!cancelled) {
          setArtifactCount(Array.isArray(data) ? data.length : 0);
          setArtifactLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setArtifactCount(null);
      });
    return () => { cancelled = true; };
  }, [isBlocked, task.id]);

  // Resume action state
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [resumed, setResumed] = useState(false);
  const [resumedTaskId, setResumedTaskId] = useState<string | null>(null);
  const handleResume = async () => {
    if (!task.id || resuming || resumed) return;
    setResuming(true);
    setResumeError(null);
    try {
      const res = await fetch(`/api/tasks/${task.id}/resume`, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        // CRT-001: single dispatch per click — the resuming guard above plus
        // this settled flag stop double-fire while the request is in flight
        // and after it lands. The server's own idempotent resume absorbs a
        // retried request; the confirmation below carries the CURRENT status
        // the server actually returned, never a fabricated "done".
        setResumed(true);
        setResumedTaskId(typeof body?.task?.id === 'string' ? body.task.id : task.id);
      } else {
        setResumeError(body.error || body.detail || `Resume failed (status ${res.status})`);
      }
    } catch (e: unknown) {
      setResumeError(e instanceof Error ? e.message : 'Resume request failed');
    } finally {
      setResuming(false);
    }
  };

  // MR-30 — block history: when the task left the blocked column but has a
  // `last_block_event` row, render a compact grey info panel showing WHY it was
  // blocked and what was needed, so the operator can confirm resolution.
  const lastBlock = task.last_block_event;
  const hasBlockHistory = !isBlocked && lastBlock && (lastBlock.block_reason || lastBlock.block_needs);

  if (!isBlocked) {
    if (!hasBlockHistory) return null;

    // Non-blocked task with block history — compact historical panel
    const blockTime = lastBlock!.created_at
      ? new Date(lastBlock!.created_at).toLocaleDateString(undefined, {
          month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
        })
      : 'unknown date';
    const historyAudience = lastBlock!.block_audience ?? null;

    return (
      <div
        className="rounded-xl border border-gray-200 bg-gray-50 p-4"
        data-testid="blocked-reason-panel"
      >
        <div className="flex items-center gap-2">
          <Info className="h-4 w-4 text-gray-500" />
          <h4 className="text-sm font-semibold text-gray-700" data-testid="blocked-panel-heading">
            Previously blocked{' '}
            <span className="font-normal text-gray-500">({blockTime})</span>
          </h4>
        </div>
        <div className="mt-2 space-y-1.5">
          {lastBlock!.block_reason && (
            <p className="text-xs text-gray-600" data-testid="blocked-panel-reason">
              <span className="font-semibold">Reason: </span>
              {lastBlock!.block_reason}
            </p>
          )}
          {lastBlock!.block_gaps && (() => {
            let gapsText: string | null = null;
            try {
              const parsed = JSON.parse(lastBlock!.block_gaps);
              if (Array.isArray(parsed)) gapsText = parsed.filter((g: unknown) => typeof g === 'string').join(', ');
            } catch { /* ignore malformed */ }
            return gapsText ? (
              <p className="text-xs text-gray-600">
                <span className="font-semibold">What was missing: </span>
                {gapsText}
              </p>
            ) : null;
          })()}
          {lastBlock!.block_needs && (
            <p className="text-xs text-gray-600" data-testid="blocked-panel-needs">
              <span className="font-semibold">Action needed: </span>
              {lastBlock!.block_needs}
            </p>
          )}
          {historyAudience && (
            <p className="text-xs text-gray-500">
              Audience: {historyAudience === 'OWNER' ? 'Owner (client)' : 'System (operator)'}
            </p>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`rounded-xl border p-4 ${
        isOwner ? 'border-red-300 bg-red-50' : 'border-amber-300 bg-amber-50'
      }`}
      data-testid="blocked-reason-panel"
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className={`h-4 w-4 ${isOwner ? 'text-red-600' : 'text-amber-600'}`} />
        <h4 className={`text-sm font-semibold ${isOwner ? 'text-red-900' : 'text-amber-900'}`}
          data-testid="blocked-panel-heading">
          {heading}
        </h4>
      </div>

      {hasAny ? (
        <div className="mt-2 space-y-2">
          {task.block_reason && (
            <p className={`text-xs ${isOwner ? 'text-red-800' : 'text-amber-800'}`}
              data-testid="blocked-panel-reason">
              <span className="font-semibold">Reason: </span>
              {explained ? explained.happened : task.block_reason}
            </p>
          )}
          {explained && (
            <p className={`text-xs ${isOwner ? 'text-red-800' : 'text-amber-800'}`}
              data-testid="blocked-panel-explained-why">
              {explained.why}
            </p>
          )}
          {(gaps.length > 0 || gapsMalformed) && (
            <div className={`text-xs ${isOwner ? 'text-red-800' : 'text-amber-800'}`}
              data-testid="blocked-panel-gaps">
              <span className="font-semibold">What&apos;s missing:</span>
              {gapsMalformed ? (
                <p className="mt-1 italic text-red-600">The recorded detail could not be read</p>
              ) : (
                <ul className="mt-1 list-disc list-inside">
                  {gaps.map((g, i) => (
                    <li key={i}>{g}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {explained ? (
            <div className={`text-xs font-medium ${isOwner ? 'text-red-900' : 'text-amber-900'}`}
              data-testid="blocked-panel-needs">
              {explained.best && (
                <p><span className="font-semibold">Best next step: </span>{explained.best}</p>
              )}
              {(explained.others ?? []).map((other, i) => (
                <p key={i}><span className="font-semibold">Or: </span>{other}</p>
              ))}
              <p data-testid="blocked-panel-who">{whoFixesText(explained.who)}</p>
            </div>
          ) : (
            task.block_needs && (
              <p className={`text-xs font-medium ${isOwner ? 'text-red-900' : 'text-amber-900'}`}
                data-testid="blocked-panel-needs">
                <span className="font-semibold">Next step: </span>
                {task.block_needs}
              </p>
            )
          )}
        </div>
      ) : (
        <p className={`mt-2 text-xs italic ${isOwner ? 'text-red-700' : 'text-amber-700'}`}
          data-testid="blocked-panel-empty">
          This task is blocked but no machine-readable reason was recorded. Open the requester
          thread or activity trail for context.
        </p>
      )}

      {/* U061 — Heal activity and artifacts section: renders independently of
          block-transparency fields, because a task can have dispatch attempts
          even when block_reason/block_needs/block_gaps are absent */}
      {hasHealAttempts || (artifactLoaded && artifactCount !== null && artifactCount > 0) ? (
        <div className="mt-2 space-y-2">
          {hasHealAttempts && (
            <div className={`text-xs ${isOwner ? 'text-red-800' : 'text-amber-800'}`}
              data-testid="blocked-panel-heal">
              <div className="flex items-center gap-1.5">
                <RotateCw className="h-3 w-3" />
                <span className="font-semibold">Heal activity: </span>
                <span>attempt {task.dispatch_attempts}</span>
              </div>
              {retryCountdown && (
                <div className="flex items-center gap-1.5 mt-1" data-testid="blocked-panel-countdown">
                  <Clock className="h-3 w-3" />
                  <span>next retry {retryCountdown}</span>
                </div>
              )}
            </div>
          )}

          {artifactLoaded && artifactCount !== null && artifactCount > 0 && (
            <div className={`text-xs ${isOwner ? 'text-red-800' : 'text-amber-800'}`}
              data-testid="blocked-panel-artifacts">
              <div className="flex items-center gap-1.5">
                <Package className="h-3 w-3" />
                <span className="font-semibold">Artifacts already banked: </span>
                <span>{artifactCount} deliverable{artifactCount !== 1 ? 's' : ''}</span>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* Item 19 — a task whose ENGINE run is parked resumes through the
          engine's own launcher path, never the board dispatch below: the
          board does not dispatch engine-owned cards, so a board resume
          would move the card while the engine stayed parked (a fabricated
          state change). The engine panel shows the plain-words park
          record and that resume. Board-dispatched tasks keep U061. */}
      {task.park_status ? (
        <div className="mt-3 pt-3 border-t border-red-200/50" data-testid="blocked-panel-engine-resume-area">
          <PresentationEnginePanel
            taskId={task.id}
            park={task.park_status}
            terminal={task.engine_terminal ?? null}
          />
        </div>
      ) : (
      <>
      {/* U061 — Resume action: re-enter the dispatch loop through the state machine */}
      <div className="mt-3 pt-3 border-t border-red-200/50" data-testid="blocked-panel-resume-area">
        {resumed ? (
          // CRT-001: confirm the RESUME result — the task id the server
          // actually re-entered — not a new status claim. The card's status
          // still refreshes from the board fetch, never from this sentence.
          <p className="text-xs text-green-700 font-medium" data-testid="blocked-panel-resumed">
            Resume accepted for task {resumedTaskId ?? task.id} — re-entering dispatch queue
          </p>
        ) : (
          <>
            <button
              type="button"
              onClick={handleResume}
              disabled={resuming}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              data-testid="blocked-panel-resume-btn"
            >
              <RotateCw className={`h-3 w-3 ${resuming ? 'animate-spin' : ''}`} />
              {resuming ? 'Resuming...' : 'Resume — re-enter dispatch queue'}
            </button>
            {resumeError && (
              <p className="mt-1 text-xs text-red-600" data-testid="blocked-panel-resume-error">
                {resumeError}
              </p>
            )}
          </>
        )}
      </div>
      </>
      )}
    </div>
  );
}

/**
 * U38 (C-07, master spec v2 §C+I.2) — S3 closure human-promote control.
 *
 * Renders "Promote to Done (operator)" ONLY for a review card the QC
 * heuristic fallback actually parked (`task.qc_heuristic_park` — present iff
 * `status:'review'` AND the task's newest `qc_review` event is
 * `[QC-HEURISTIC]` / `[QC-HEURISTIC-FINAL]`, computed server-side by
 * `src/lib/qc-promote.ts` in the tasks GET routes; NEVER for an LLM-scored
 * review card or any other status — see that module's doc comment). The
 * message shown is the VERBATIM qc_review event text the scorer wrote, same
 * "never re-derived" discipline as the sibling DispatchHoldPanel above.
 *
 * Clicking POSTs /api/tasks/[id]/promote, which independently re-verifies the
 * SAME gate server-side (never a UI-only check) before calling
 * `transition(id,'done',{actor:'operator',operatorOverride:true,
 * expectedFrom:'review'})`. A concurrent status change surfaces the route's
 * 409 CAS_CONFLICT here as an inline error — never a silent overwrite, never
 * a swallowed failure.
 *
 * As of U032, the promote now requires a verified operator identity
 * (Cf-Access-Authenticated-User-Email) and returns
 * 403 {code:'operator_identity_required'} without it.
 */
export function QcPromotePanel({ task }: { task: Task }) {
  const [promoting, setPromoting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (task.status !== 'review' || !task.qc_heuristic_park) return null;

  const handlePromote = async () => {
    setPromoting(true);
    setError(null);
    try {
      const res = await fetch(`/api/tasks/${task.id}/promote`, { method: 'POST' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        setError(
          body.code === 'CAS_CONFLICT'
            ? 'Someone else already moved this task. Reload the card and try again.'
            : body.error || 'Failed to promote this task.',
        );
        return;
      }
      // The task just left review→done — reload so every tab/panel (and the
      // board behind the modal) reflects the new state. Mirrors the sibling
      // AudienceConfirmPanel's onConfirmed={() => window.location.reload()}
      // wiring in TaskModal.
      window.location.reload();
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setPromoting(false);
    }
  };

  return (
    <div
      className="rounded-xl border border-emerald-300 bg-emerald-50 p-4"
      data-testid="qc-promote-panel"
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-full bg-emerald-100 p-1.5">
          <CheckCircle2 className="h-4 w-4 text-emerald-700" />
        </div>
        <div className="flex-1">
          <h4 className="text-sm font-semibold text-emerald-900">Parked for human review</h4>
          <p className="mt-1 text-xs text-emerald-800" data-testid="qc-promote-message">
            {task.qc_heuristic_park.message}
          </p>
          {error && (
            <p className="mt-2 text-xs font-medium text-red-700" data-testid="qc-promote-error" role="alert">
              {error}
            </p>
          )}
          <button
            type="button"
            onClick={handlePromote}
            disabled={promoting}
            data-testid="qc-promote-button"
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-60"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            {promoting ? 'Promoting…' : 'Promote to Done (operator)'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Planning metadata — dependencies, parallel_candidates, sprint, source. Each
 * renders an honest empty-state ("No dependencies recorded") rather than a blank
 * pane (P2-02 step 3).
 */
export function PlanningMetaPanel({ task }: { task: Task }) {
  const deps = Array.isArray(task.dependencies) ? task.dependencies.filter(Boolean) : [];
  const parallels = Array.isArray(task.parallel_candidates)
    ? task.parallel_candidates.filter(Boolean)
    : [];

  const Row = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <div className="py-2">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">{label}</p>
      <div className="mt-1 text-sm text-gray-700">{children}</div>
    </div>
  );

  const emptyState = (msg: string) => <span className="text-sm italic text-gray-400">{msg}</span>;

  const chips = (items: string[]) => (
    <div className="flex flex-wrap gap-1.5">
      {items.map((it, i) => (
        <span
          key={i}
          className="inline-flex items-center rounded-md bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700 border border-gray-200"
        >
          {it}
        </span>
      ))}
    </div>
  );

  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="mb-1 flex items-center gap-2">
        <div className="rounded-full bg-gray-100 p-1.5">
          <GitBranch className="h-4 w-4 text-gray-600" />
        </div>
        <h4 className="text-sm font-semibold text-gray-900">Planning</h4>
      </div>
      <div className="divide-y divide-gray-100">
        <Row label="Dependencies">
          {deps.length > 0 ? chips(deps) : emptyState('No dependencies recorded')}
        </Row>
        <Row label="Parallel candidates">
          {parallels.length > 0 ? chips(parallels) : emptyState('No parallel candidates recorded')}
        </Row>
        <Row label="Sprint">{task.sprint ? task.sprint : emptyState('Not assigned to a sprint')}</Row>
        <Row label="Source">{task.source ? task.source : emptyState('No source recorded')}</Row>
      </div>
    </div>
  );
}
