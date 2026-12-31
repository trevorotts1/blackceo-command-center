import './tests/setup/no-real-launchctl';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

// Dedicated config for REAL component render tests (jsdom + React). Kept
// separate from vitest.config.ts (environment: 'node', DB-backed suites) so
// this jsdom + @vitejs/plugin-react setup can never interfere with those.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup/jsdom-storage.ts'],
    include: [
      'tests/component/callmode-fish-voice.test.tsx',
      'tests/unit/audience-answered-no-ask-chip.test.tsx',
      'tests/unit/u55-company-health-render.test.tsx',
      // A-U5 acceptance (b) — PersonaScopeChips real render proof.
      'tests/unit/a-u5-persona-scope-chips-render.test.tsx',
      // U115 (E6-1, closes G7) acceptance (c) — PersonaScopeChips per-part
      // governance real render proof (part_role fallback + audience).
      'tests/unit/u115-per-part-chips-render.test.tsx',
      // U42 (C-11) — task-detail modal FULLY populated (multi-persona plan +
      // honest engine-card persona surface) real render proof.
      'tests/unit/u42-task-detail-modal-populated.test.tsx',
      // U47 acceptance (a)/(b)/(c)/(e) — HealthIndicator real render proof.
      'tests/unit/u47-health-indicator.test.tsx',
      // Owner approvals inbox: the "N approvals waiting" badge (dashboard home + Header).
      'tests/unit/approvals-badge.test.tsx',
      'tests/unit/ad-to-text-workspace-expired.test.tsx',
      'tests/unit/ad-to-text-workspace-expired-central.test.tsx',
      // U104 acceptance (a)/(b)/(c) — engine-mirrored card honesty real render proof.
      'tests/unit/u104-engine-card-honesty.test.tsx',
      // U49/U61 (H+L.7) — Prove action outcome (pass/fail/fail-closed) real
      // render proof, never a silent swallow.
      'tests/unit/u49-prove-action-render.test.tsx',
      // U105 (E4-8) — task-modal in-app field help: <FieldHelp/> popover
      // open/close, a11y roles, and typed copy-map coverage real render
      // proof.
      'tests/unit/field-help.test.tsx',
      // U37 (C-06) — class-b "routed but not runnable" hold chip (card face)
      // + DispatchHoldPanel (task-detail modal) real render proof.
      'tests/unit/u37-c-06-dispatch-hold-render.test.tsx',
      // U061 — BlockedReasonPanel surfaces heal-attempt data (dispatch_attempts,
      // next_dispatch_eligible_at) + malformed-gaps fallback real render proof.
      'tests/unit/u61-blocked-panel-render.test.tsx',
      // U38 (C-07) — S3 closure human-promote control: "Promote to Done
      // (operator)" (QcPromotePanel, task-detail modal) real render proof.
      'tests/unit/u38-c-07-qc-promote-render.test.tsx',
      // U038 (audit E8) — board department label render proof: the card chip
      // (:1066) shows 🖥️ Presentations rather than the 🏢 fallback, the three
      // alias labels that worked before still work, and the header (:520-521)
      // resolves both 'presentations' and 'Presentations'.
      'tests/unit/u038-board-chip-render.test.tsx',
      // U50 (HL/U62) — model-catalog honesty: sticky ModelFilterBar + D14
      // "Show deprecated/stale" toggle + a visible ModelCard badge, real
      // render proof.
      'tests/unit/u50-model-catalog-honesty-render.test.tsx',
      // DA-CHIPS-FIX — DevilsAdvocateFeed real department-id chips (never
      // fabricated seed ids), rebuilt against the current post-U59 API
      // contract, real render proof.
      'tests/unit/devils-advocate-feed-render.test.tsx',
      // U79 (GK-17) — AnthologyBoardDriftBanner rewired to the ONB leg's
      // converged signal: renders ONLY when board_reconcile_converged===false,
      // never on the old pre-U79 pass/board_cards drift shape alone (proves
      // the rewire), real render proof.
      'tests/unit/u79-anthology-selfheal-banner.test.tsx',
      // A-U12 acceptance (b)/(c) — PersonaGroundingBanner real render proof
      // (chip appears on a confirmed grounding degrade, clears on the next
      // healthy probe cycle, and the 30s poll is actually wired).
      'tests/unit/u12-a-persona-grounding-chip-render.test.tsx',
      // U116 (E6-2) CC leg, BINARY acceptance (e) — CommsAudienceChip
      // standard-vs-specific board-card render proof.
      'tests/unit/u116-comms-audience-chip-render.test.tsx',
      // U62 (JM/U65, master E.2) — ThinkingSelector goes live (U61/S1
      // 4-value proven set), real render proof: enabled segments, onChange,
      // and the disabled+tooltip degrade state.
      'tests/unit/u62-thinking-selector-render.test.tsx',
      // U62 — ModelPicker/AgentPicker interactive switching (U61/S2 proof),
      // real render proof: dropdown open/select, onResolved (mount) vs
      // onChange (user switch) distinction, disabled-while-streaming.
      'tests/unit/u62-model-agent-picker-render.test.tsx',
      // U62 — ContextMeter exact-usage mode (U61/S3 proof): drops the
      // estimate prefix on the first real usage frame, real render proof.
      'tests/unit/u62-context-meter-exact-usage-render.test.tsx',
      // U62 — useCeoChatSession wiring proof: the inert-unit check. Proves
      // the pickers' onUserChange callbacks and the thinkingLevel control
      // actually reach send()'s POST body and the transcript's system
      // chips, not just render in isolation.
      'tests/unit/u62-use-ceo-chat-session-passthrough.test.tsx',
      // U016 — Fleet dashboard structural template components. Real render
      // proof (StatusBadge, HealthIndicator, StatCard, EntityCard, CardGrid)
      // from src/components/fleet with barrel-export verification, tone
      // color mapping, null-value rendering, and children rendering.
      'tests/unit/fleet-components.test.tsx',
      'tests/unit/interview-draft-resume.test.tsx',
      // U062 — task-board loading / empty / filtered-empty / failed-load states are
      // four DIFFERENT renders, and the loading render never says "No tasks".
      'tests/unit/mission-queue-board-states.test.tsx',
      // U064 — PersonaPickerPanel (voice/topic axis) fail-quiet, rationale
      // projection, primary-submit safety (action: 'reaim', never 'name-voice'),
      // data-testid coverage, real render proof.
      'tests/unit/persona-picker.test.tsx',
      // F06 (D-F06-01 repair) — MarketingPublishButton default-path real
      // render proof: bare render (no accounts prop) shows empty platforms +
      // a hint (never the hardcoded quartet), accounts render derives
      // platforms, self-fetch resolves the connected system.
      'tests/unit/social-f06-default-path-render.test.tsx',
      // F30 — persisted-state client summary status area: queued says queued,
      // awaiting theme owned by client, retry deadline + visible failure,
      // no fabricated completion, bare button unchanged without a summary.
      'tests/unit/social-f30-summary-area-render.test.tsx',
      // CWE-032 (Skill 77) — CouncilShell / CouncilRoom / CouncilReadingView /
      // AdvisorCardDrawer real render proof: stable roster slot order under
      // scrambled arrival, full names unclipped, keyboard + drawer focus
      // behavior, honest seat states (queued never "thinking"), sample badge,
      // reduced-motion flag with no information loss.
      'tests/unit/council-room-render.test.tsx',
      'tests/unit/council-portrait-seat-render.test.tsx',
      // CWE-036 (Skill 77) — ActionPlanEditor / LinkedTasksPanel real
      // render proof: the three authorizations read as distinct, the
      // approved plan hash is visible, held tasks never render as
      // running, and created tasks show real IDs, hold state, and
      // dependency state.
      'tests/unit/council-action-plan-components.test.tsx',
      // CWE-034 (Skill 77) — live session / verdict / history / source /
      // outcome screens real render proof: reducer-driven seat updates,
      // duplicate and gap handling, reconnect catch-up, verdict section
      // order, invalid and not-ready verdict states, source drawer
      // no-quotation honesty, rerun comparison, company-switch cache
      // partition, follow-up parent immutability, outcome field split.
      'tests/unit/council-session-ui-render.test.tsx',
      // CWE-033 (Skill 77) — council journey UI real render proof: B10 nav
      // entry present/absent by capability, intake resume without reissued
      // questions (T016), prefilled facts with source marks, panel step
      // not_assessed consequence before start, brief review five content
      // kinds (T017), verdict section order (21.4), typed FEATURE_NOT_READY
      // states naming their owners, preference step separation.
      'tests/unit/council-journey-render.test.tsx',
      // CTR-104 — visual-first Council entry: the nav click target is
      // /council, the chamber (nine seats) renders before any intake UI,
      // the question box is a native GET form, opening the chamber issues
      // only the two authorized GET reads, sessions/history stay reachable,
      // and a chamber question prefills the decision answer.
      'tests/unit/council-chamber-entry-render.test.tsx',
      'tests/unit/council-mounted-start.test.tsx',
      // CWE-050 (Skill 77) — Section 7 attribution label on the composed
      // verdict surface: every seat-attributed row (scored detail rounds
      // and the consult result) renders its seat's exact profile label.
      'tests/unit/council-verdict-label-render.test.tsx',
      // Planning Mode — modal stays open on the Planning tab, polling resumes, Other text kept.
      'tests/unit/planning-mode-modal.test.tsx',
      // Create-done gate — creation cannot offer/claim done/review; a "+"
      // from the Review/Done column downgrades and says so; a refused
      // create shows the server hint. Real render proof.
      'tests/unit/create-done-gate-modal.test.tsx',
      // Planning Mode — start failure, gateway error and unreadable reply are visible with Try again.
      'tests/unit/planning-mode-start-error.test.tsx',
      // Item 19 — ABANDONED pill/panel, plain-words park record, resume
      // outcome rendering, and the board's Abandoned filter, real render proof.
      'tests/unit/item19-engine-panel-render.test.tsx',
      // Gap D — Devil's Advocate challenge detail view (assumptions, full DA
      // response, outcome, resolution), real render proof.
      'tests/unit/cc-gap-d-da-detail-view.test.tsx',
      // Gap E - persona selection log on Intelligence Settings (history,
      // per-layer reasoning, department/date filters), real render proof.
      'tests/unit/cc-gap-e-persona-selection-log.test.tsx',
      // Gap F - deliverables: pdf/audio preview + download for every file type,
      // so a web client is never left with only Finder-reveal, real render proof.
      'tests/unit/cc-gap-f-deliverables-render.test.tsx',
      // S75-W08-U2 (D14) — media presentation: image-TYPED deliverables through
      // the image preview path, playable audio/video, revision + approval state
      // beside character/storyboard deliverables, real render proof.
      'tests/unit/w08-u2-deliverables-media-render.test.tsx',
      // Gap B — focus-view Kanban labels blocked cards (they share the Review
      // column under the PRD's five-column rule) so blocked never reads as review.
      'tests/unit/cc-gap-b-focus-blocked-badge.test.tsx',
      // Gap A - focus-view large Back button returns to the department board (/tasks/all).
      'tests/unit/cc-gap-a-focus-back-button.test.tsx',
      // Gap A follow-up - departments rail shows an open-task count badge per department.
      'tests/unit/cc-dept-task-count-badge.test.tsx',
      // Intelligence Settings links to the /personas category browser; /personas shows the persona fields.
      'tests/unit/cc-persona-categories-link.test.tsx',
      // CC feature-wiring recovery (2026-10-21): the DA feed's migration-173
      // review fields reach the screen — risks/alternatives + recommended
      // modifications sections, review-type badge, honest empty states.
      'tests/unit/cc-da-review-fields.test.tsx',
      // BU-16 — a review-screen inline edit replaces that question's answer
      // ({questionId, answer}: no "Updated on" note, no verbatim prompt), a row
      // with no question id stays read-only, and the trigger follows the gate's
      // still-open list; real render proof.
      'tests/component/review-edit-replaces.test.tsx',
      // The conversation screen keeps its typing box on screen before the
      // first question lands; real render proof.
      'tests/component/conversation-pane-input.test.tsx',
      // WF-126 (BU-106) — a declined department on a standard-first box reads
      // "Will be removed" with a "Keep" control; an undecided one reads
      // "In your workforce" with "Remove"; real render proof.
      'tests/component/dept-card-standard-ready.test.tsx',
      'tests/component/walkthrough-own-pages.test.tsx',
      // WF-012 (BU-04) — a failed progress read keeps the owner's screen and
      // shows the reconnecting line; only a 401/403 keeps "Check your access".
      'tests/component/interview-soft-error.test.tsx',
      // BU-25 — a 503 box_unreachable shows the spec sentence in place of the
      // reconnect hint; any other 503 keeps the reconnect line.
      'tests/component/interview-client-box-unreachable.test.tsx',
      // 22-a (G6) — a failed action shows plain words from plain-error.ts: no
      // path, no code, no raw server text; the text passes checkPlainMessage.
      'tests/component/plain-error-render.test.tsx',
      // Interview mic: recording -> /api/interview/transcribe -> words in the box,
      // nothing submitted, a plain sentence on every failure.
      'tests/component/interview-record-answer.test.tsx',
      // "Help me answer": follow-ups, idea, Use / Copy / Tell me more; never saves.
      'tests/component/interview-help-me-answer.test.tsx',
    ],
    env: { NODE_ENV: 'test' },
    testTimeout: 15000,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
