import './tests/setup/no-real-launchctl';
import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    // Each test file gets its own module registry so vi.doMock() isolation works.
    isolate: true,
    // B.1 truth-table suites:
    //   deep-health.test.ts   — TypeScript /api/health/deep check functions
    //   cc-probe-pm2.test.ts  — pm2 topology rows 14-19 via pm2-analyze-cc.py
    //
    // Other test files under tests/unit/ use the Node built-in test runner
    // (npm run test:unit via tsx --test) and produce "no test suite found" errors
    // when included here.
    include: [
      'tests/unit/deep-health.test.ts',
      'tests/unit/cc-probe-pm2.test.ts',
      // Floor invariant: displayed departments == chosen manifest − opt-outs, for
      // the active company (no first-boot staleness / destructive slug collapse /
      // foreign-company leakage / silent cap). DB-backed vitest suite; the Node
      // built-in `npm run test:unit` glob skips it (see below) so it only runs here.
      'tests/unit/floor-department-invariant.test.ts',
      // U110 (E5-5, G2d — CC leg; ONB caller-wiring owed): the board-wiring fix for a below-floor
      // department set — U108's provenance-gated department-optout.json is
      // consumed and the board renders exactly the chosen set (no ghost
      // columns; catch-all always honored). DB-backed vitest suite, same
      // reason as floor-department-invariant.test.ts above.
      'tests/unit/department-optout-board-wiring.test.ts',
      // MR-21 (fix2): the reseed MIGRATES a pre-MR-21 `dept-`-prefixed workspace
      // row (re-keys its id to the bare canonical id + re-homes its tasks/agents)
      // instead of minting a duplicate canonical row and orphaning the original.
      // DB-backed vitest suite, same reason as floor-department-invariant above.
      'tests/unit/mr21-reseed-dept-prefix-migration.test.ts',
      // 2026-08-04 "Client A" incident (company_id='client-a'): the
      // dashboard reported 288 agents for a 36-agent, 35-department
      // workforce. Proves BOTH root causes fixed together — /api/performance
      // no longer returns a bare unscoped COUNT(*), and reseedWorkspacesFromConfig
      // now heals a PRE-EXISTING dept-/bare workspace duplicate pair (not just
      // guards against minting a NEW one) — plus the cross-company guard added
      // to dedupeCanonicalWorkspaces (task-dedup.ts) so a shared multi-client
      // box can never merge two different companies' identically-named
      // department into one row. DB-backed vitest suite, same reason as
      // floor-department-invariant.test.ts above.
      'tests/unit/cc-agent-count-dedupe-scope.test.ts',
      // MR-08 fable-correction: /operator/health data layer must report real
      // numbers — locks the parenthesised julianday hour math (unparenthesised
      // SQL precedence silently zeros every stuck-task counter) and the real
      // 'task_dispatch_deferred' failure event type in the dispatch sparkline.
      // DB-backed vitest suite, same reason as floor-department-invariant above.
      'tests/unit/workforce-health.test.ts',
      // MR-14 (fix2): agent-sync emoji + specialist_type regression lock. Drives
      // the REAL syncSpecialistAgentsFromOpenClaw() against an isolated DB with a
      // mocked '@/lib/openclaw/client' (no gateway). Locks the cleared-emoji
      // preserve-existing behavior (COALESCE(NULLIF(excluded,''), agents)) and
      // the intentional specialist_type='permanent'. vi.mock + vitest globals, so
      // it only runs here via `npm run test:vitest`, never the tsx --test glob.
      'tests/unit/mr14-agent-sync-emoji.test.ts',
      // P3-7: seam <-> onboarding-Python parity harness. Lives under src/ (not
      // tests/unit/) so `npm run test:unit` (tsx --test glob) does NOT also pick it
      // up — it uses vitest globals and only runs here via `npm run test:vitest`.
      'src/lib/interview/__tests__/seam-parity.test.ts',
      // AI Workforce standard-first (PHASE 6 QC pin): unit-pins the
      // computeExpectedDecisionIds standardFirst branch (gate #3 relaxation:
      // recorded decline stays expected; unrecorded floor dept is implicit KEEP)
      // independently of the E2E and of the Python-parity golden (which only
      // exercises the legacy lane). Lives under src/ for the same reason as
      // seam-parity.test.ts — vitest globals, vitest-only.
      'src/lib/interview/__tests__/seam-standard-first.test.ts',
      // v4.72.0 board-blank fix: middleware auth matrix (same-origin board reads
      // pass through with no CF assertion / bearer; external + ingest/webhook paths
      // still require auth). Uses vitest globals + vi.resetModules re-import, so it
      // only runs here via `npm run test:vitest`, never the tsx --test glob.
      'tests/unit/middleware-same-origin-board.test.ts',
      // FLEET-FIX 2.3 / AUD-71: every 401 `unauthorized()` returns emits one
      // structured log line and increments a counter. Same vi.resetModules
      // re-import pattern as middleware-same-origin-board.test.ts above, so it
      // only runs here via `npm run test:vitest`, never the tsx --test glob.
      'tests/unit/middleware-401-telemetry.test.ts',
      // FLEET-FIX 2.3 / AUD-71: the CONSUMER side — the counter is actually
      // exposed on the health surface (runAllProbes -> /api/system/status), the
      // count is real, the reasons are discriminated, and a misconfiguration 401
      // does not move it. vi.mock of the sibling probes, so vitest-only.
      'tests/unit/unauthorized-401-health-surface.test.ts',
      // v5.16.2 FIX 4: Command Center resolves a provider key from OpenClaw's
      // SQLite auth_profile_store (where the gateway itself keeps the Ollama Cloud
      // key) — env still wins, the value is never logged, the store is read-only.
      // Uses vi.doMock + dynamic import of an '@/...'-aliased dep tree, so it only
      // runs here via `npm run test:vitest`, never the tsx --test glob.
      'tests/unit/provider-key-auth-store.test.ts',
      // P5-01 — My AI CEO BETA. Upload validation (5GB/executable break-it),
      // the feature flag, the DB-backed chat transcript store (proves migration
      // 101), the ONE-trust-engine-TWO-channels routing (ceo-chat → transcript,
      // telegram → Telegram), and the gateway forwarder graceful-down path. All
      // use vitest globals / vi.mock / the '@' alias, so they run here only —
      // the tsx --test glob (npm run test:unit) skips them (see package.json).
      'tests/unit/ceo-chat-upload-validation.test.ts',
      'tests/unit/ceo-chat-config.test.ts',
      'tests/unit/ceo-chat-store.test.ts',
      'tests/unit/trust-engine-ceo-chat-channel.test.ts',
      'tests/unit/ceo-chat-gateway-forward.test.ts',
      // P5-01 FIX: gatewayTransport.forward() must session-filter the shared
      // gateway 'notification' relay (getOpenClawClient() caches ONE client
      // per target, so concurrent chats share its single notification
      // stream). Drives the REAL gatewayTransport against a mocked
      // '@/lib/openclaw/client', so — like provider-key-auth-store.test.ts —
      // it only runs here via `npm run test:vitest`, never the tsx --test glob.
      'tests/unit/ceo-chat-gateway-session-isolation.test.ts',
      // Same P5-01 area, but drives the REAL gatewayTransport.forward() (queue
      // bridge, extractText() key precedence, completion-method regex,
      // REPLY_TIMEOUT_MS fallback, createSession id extraction, connect-failure
      // gateway_down path) against a fake OpenClawClient EventEmitter, mocked
      // via vi.doMock('@/lib/openclaw/client', ...) — vitest-only, same reason.
      'tests/unit/ceo-chat-gateway-transport.test.ts',
      // U27 / B-U13 — Skill-6 board projection drift (checkSkill6BoardProjection()).
      // Same vi.doMock('@/lib/db', ...) + vi.resetModules() re-import pattern as
      // the anthology_board_projection suite in deep-health.test.ts, kept in its
      // own file to avoid that file's documented shared-mock-registry gotcha —
      // vitest-only, never the tsx --test glob (see package.json).
      'tests/unit/skill6-board-projection.test.ts',
      // U100 — the "mc_board six" + Skill 35 cycle-manifest producer-reconcile
      // advisories (checkMcBoardSixProducerProjection() / checkSkill35CycleProjection()).
      // Same vi.doMock('@/lib/db', ...) + vi.resetModules() re-import pattern as
      // skill6-board-projection.test.ts above, kept in its own file for the same
      // shared-mock-registry reason — vitest-only, never the tsx --test glob.
      'tests/unit/mc-board-producer-projection.test.ts',
      // A-U12 — persona match/grounding observability probe (CC half).
      // checkPersonaGrounding() spawns a subprocess via execFile + a
      // PERSONA_GROUNDING_HEALTH_SCRIPT env override, and the route-level
      // suite uses the same vi.doMock('@/lib/db', ...) + vi.resetModules()
      // re-import pattern as skill6-board-projection.test.ts — kept in its
      // own file for the same shared-mock-registry reason, vitest-only.
      'tests/unit/u12-a-persona-grounding-health.test.ts',
      // U62 (JM/U65, master E.2) — My AI CEO Phase B. Thinking-level UI-label
      // -> gateway-value mapping (pure module; U61/S1-proven 4-value set,
      // never 'minimal'/'max' literal). Uses vitest globals + the '@/...'-
      // style relative import, same reason as its neighbors above.
      'tests/unit/u62-thinking-level-mapping.test.ts',
      // U62 — gateway.ts Phase-B wiring: model/thinking/agent passthrough on
      // the real gatewayTransport (sessions.create/sessions.send via the
      // proven `key` RPC shape) + usage-frame capture. Rewrites the fake
      // OpenClawClient's surface from the legacy createSession/sendMessage
      // methods (U61/S1-S2 proved this gateway version rejects their
      // {channel,peer}/{session_id,content} shapes outright) to a call()
      // dispatcher — vitest-only, same vi.doMock pattern as its sibling.
      'tests/unit/ceo-chat-message-route-passthrough.test.ts',
      // CWE-045: CEO-chat council-intent binding (Section 17.5). The
      // council sibling of the passthrough suite above, same vi.doMock
      // pattern, vitest-only, never the tsx --test glob (see package.json).
      'tests/unit/ceo-chat-council-binding.test.ts',
      // U62 — migration 110 (usage columns on ceo_chat_messages; originally
      // authored as 109, renumbered on rebase — main independently landed
      // its own migration 109), proved against a REAL pre-existing DB shape
      // (a box already on migration 109 with real rows), not just a fresh DB.
      'tests/unit/migration-110-ceo-chat-usage-columns.test.ts',
      // U022 — no-redirect-loop integration test (hardening). Locks the
      // interview shell-lock redirect invariants: a valid complete cookie never
      // redirects to /interview; a protected page redirects exactly once and
      // /interview itself never redirects back (no loop); completion is terminal
      // (expired-but-signed complete token still unlocks); forged/incomplete
      // tokens fail closed. Drives the REAL middleware + signInterviewToken /
      // verifyInterviewToken, same vi.resetModules re-import pattern as
      // middleware-same-origin-board.test.ts — vitest-only, never the tsx glob.
      'tests/integration/redirect-loop.test.ts',
      // L11 / UL-001 — launch tenant isolation: the launch pages and the two
      // launch read APIs require a verified tenant identity, and a shared
      // installation (A+B registry or a client-kind host) refuses launch
      // rendering outright until readers enforce per-record ownership. Drives
      // the REAL middleware via vi.resetModules + the real session-grant HMAC,
      // so it is vitest-only, never the tsx --test glob.
      'tests/integration/launch-tenant-isolation.test.ts',
      // U057 — Interview skip/defer bypass option tests. Verifies that the
      // bypass token signs/verifies correctly, rejects tampered/expired/absent
      // tokens, and has the correct 1-hour TTL. MR-17 fix2: the URL escape-hatch
      // token is single-use (nonce consumed) while the COOKIE verifier is
      // non-consuming (a "Skip for now" session survives repeated page loads).
      'tests/unit/interview-skip-defer.test.ts',
      // MR-17 fix2 — bypass replay guard driven through the REAL middleware: the
      // bypass COOKIE admits every page load for its TTL (non-consuming session
      // grant, incl. the cross-realm case where the Node-minted nonce is absent
      // from the Edge ledger), while the ?bypass_interview= URL escape hatch is
      // single-use (replay → /interview). vi.resetModules re-import of the
      // middleware, same pattern as redirect-loop.test.ts — vitest-only.
      'tests/unit/middleware-bypass-replay.test.ts',
      // U048 — interview answers encryption at rest. Crypto round-trip, file
      // encryption (raw bytes never contain plaintext), plaintext migration,
      // and DB mirror encrypt-on-write / decrypt-on-read. Uses the isolated-DB
      // helper + the '@' alias, so vitest-only, never the tsx --test glob.
      'tests/unit/interview-answers-encryption.test.ts',
      // U060 — presentation-phases table test: exclusivity + totality proof
      // against the 26 canonical manifest phase ids, plus phaseIdOf and
      // computePhaseProgress unit tests.
      'tests/unit/presentation-phases.test.ts',
      // U010 — interview shell-lock fallback wiring regression lock. Static
      // source checks that verify the middleware imports and calls
      // checkInterviewCompleteViaFallback + signInterviewToken, checks
      // gate-fallback fail-closed, and verifies gate-cookie exports the latch
      // API but NOT the dead getInterviewCookieOptions export. Remove the
      // fallback call from middleware.ts and this suite goes RED.
      'tests/unit/middleware-shell-lock-fallback.test.ts',
      // U052 — passthrough write scope anti-rot lock. Derivation test walks
      // src/app/api/**/route.ts and src/** (excluding src/app/api) to assert
      // BEARER_REQUIRED_WRITE_ROUTES is in sync with the codebase. Uses glob
      // for file walking + vitest globals, so vitest-only, never the tsx glob.
      'src/lib/__tests__/passthrough-write-scope.test.ts',
      // U032 — promote identity gate test
      'tests/unit/u032-promote-identity-gate.test.ts',
      // U063 — Presentation deliverables panel + teleprompter viewer (SAFE
      // subset). Nine-artifact checklist, size honesty, GHL join on
      // uploaded[].local_path, symlink refusal, secrets rule. DB-backed
      // vitest suite; the Node built-in `npm run test:unit` glob skips it
      // (see below) so it only runs here.
      'tests/unit/presentation-deliverables.test.ts',
      // U036 / U039 — ADDED 2026-07-29. Both files import vitest globals, so
      // `node --test` cannot load them; they were ALSO absent from this include
      // list, which meant neither executed in ANY runner. Two units shipped with
      // zero tests actually running. Excluded from the test:unit glob in
      // package.json in the same commit.
      'tests/unit/u036-department-canonical.test.ts',
      'tests/unit/u039-sweep-killflag-sources.test.ts',
      // MR-38 — task-phases generic lifecycle progress unit tests. Uses vitest
      // globals + the '@/...' alias, so vitest-only, never the tsx --test glob.
      'tests/unit/task-phases.test.ts',
      // WF-CC (launch automations) — launch plan + progress parsing and the
      // launch-percentage formula. Vitest globals + the '@/...' alias, so
      // vitest-only, never the tsx --test glob.
      'tests/unit/launch-runs.test.ts',
      // UL-022 (audit lane L12) — versioned storage contract: producer plan
      // hash parity, typed discovery, fail-closed manifest validation and the
      // explicit disk-vs-database relationship. Vitest globals + '@' alias.
      'tests/unit/launch-storage-contract.test.ts',
      // UL-022 (audit lane L12) — the authenticated launch ingest transport
      // against a REAL isolated database and a synthetic hashed token:
      // cross-client/host/installation rejection, dedupe, conflicting-duplicate
      // rejection and nonregressing terminal state. DB-backed, vitest-only.
      'tests/unit/launch-transport.test.ts',
      // CON-22 (U-cc-02) — /launch reads the ingest database with LAUNCH_PLANS_DIR
      // unset, relates the disk and database views, nav lists Launch, and
      // /api/launch-runs shows ingested runs. Vitest imports + isolated DB, so
      // vitest-only, never the tsx --test glob.
      'tests/unit/launch-page.test.ts',
      // UL-022 (audit lane L12) — numbered migration 173 upgrade safety: a
      // populated pre-173 database gains the provenance columns and contract
      // row without losing or rewriting rows. Real SQLite temp file.
      'tests/unit/launch-migration-173.test.ts',
      // PRD-32 / PRD-01 (U-approval-01) — launch approval endpoint: mint only from the
      // tenant's registered client reply, read-only GET, migration 177 table guards.
      // Vitest imports + isolated DB, so vitest-only, never the tsx --test glob.
      'tests/unit/launch-approvals.test.ts',
      // Owner approvals inbox: agent registers/polls, only the registered owner
      // decides, approve mints the record the Skill 44 safety gate verifies.
      'tests/unit/approval-requests.test.ts',
      // Chat approvals: the owner's yes from Telegram or the chat app, re-verified
      // from the gateway's own inbound record (never the agent's claim).
      'tests/unit/chat-approvals.test.ts',
      // MR-46 (fix2) — getAgentStatusDot color-mapping unit test (closes the
      // Haiku "no unit test for getAgentStatusDot" minor defect). Imports the
      // real MissionQueue.tsx, so it needs the store + next/navigation mocks —
      // vitest-only, never the tsx --test glob.
      'tests/unit/mr-46-agent-status-dot.test.ts',
      'tests/unit/fix5-stage-timings-ingest.test.ts',
      'tests/unit/fix14-profile-judge.test.ts',
      'tests/unit/fix25-review-artifact-gate.test.ts',
      'tests/unit/fix27-deliverable-path-reject.test.ts',
      'tests/unit/fix28-bundle-reverify.test.ts',
      // FIX 54 — bundle floors enforced at registration: a bundle-shaped
      // deliverable whose bytes would fail the done gate's probe (10-byte
      // PRESENTER-GUIDE.pdf → UNDER_THRESHOLD, decoy PNG → WRONG_TYPE) is
      // refused 422 by the REAL POST /api/tasks/[id]/deliverables handler
      // before any row is written. DB-backed vitest suite (vitest globals +
      // dynamic route import), so vitest-only, never the tsx --test glob.
      'tests/unit/fix54-registration-bundle-probe.test.ts',
      // PRES-010 — registered run bindings: seeded A/B runs with identical
      // basenames never cross-select; foreign symlink refused; correct mapping
      // returns the correct URL; relocation recovers; missing ledger honest
      // pending. DB-backed vitest suite (vitest globals + dynamic route
      // import), so vitest-only, never the tsx --test glob.
      // PD-020 (lane FL11) — the board's resume resolves the department's
      // engine folder and interpreter, refuses a configured-but-wrong path
      // and a version-mismatched engine before spawning. Vitest globals +
      // vi.mock/vi.hoisted, so vitest-only, never the tsx --test glob.
      'tests/unit/pd020-engine-resume-door.test.ts',
      'tests/unit/pres010-run-bindings.test.ts',
      // FIX 35 (spec REV 3, Phase D data lane) — synthetic-row purge gate +
      // audit-backfill route. Hygiene script is driven as a subprocess against
      // an isolated temp DB; the route suite imports the real handler. Uses
      // vitest globals + dynamic route import, so vitest-only, never the tsx
      // --test glob. NEVER executed against the LIVEDB.
      'tests/unit/fix35-synthetic-purge-gate.test.ts',
  // FIX 34 (spec REV 3, Phase D data lane) — autodeploy DB backup
  // restore-verification: extracts the real PYRESTORE verifier from
  // scripts/atomic-deploy.sh and proves good/corrupt/zero/garbage backups are
  // discriminated. Parse + fixture files only — the deploy script is never
  // executed.
  'tests/unit/fix34-db-backup-verify.test.ts',
    // FIX 37 (W16a-B2) — widened activity enum: drives the REAL POST
    // /api/tasks/[id]/activities handler against an isolated DB and proves
    // {activity_type: comment} → 201 + a task_activities row (the QC.md FIX 37
    // proof), all five widened types, the five legacy types un-regressed, and a
    // bogus-type 400 negative control. Vitest globals, so vitest-only, never
    // the tsx --test glob (see package.json).
    'tests/unit/fix37-activity-enum.test.ts',
      // CSF-001 / CSF-004 — expired-CSRF-token suites (authentic-expired predicate +
      // middleware mid-sitting rejection/recovery with negative controls). Vitest
      // globals + vi.resetModules re-import of the middleware, same pattern as
      // middleware-same-origin-board.test.ts — vitest-only, never the tsx glob.
      'tests/unit/csf-001-expired-token.test.ts',
      'tests/unit/csf-expired-mid-sitting.test.ts',
      // CC feature-wiring recovery (2026-10-21): migration 173 proves the
      // da_challenges review fields against the real pre-173 table shape
      // (additive ALTER, idempotent, pre-existing row untouched, defaults).
      'tests/unit/migration-173-da-review-fields.test.ts',
      // CC feature-wiring recovery (2026-10-21): the department-config reader
      // (Skill 23 department-config.json convention) — candidate-path
      // precedence/dedup, tolerant coercion, missing vs malformed file.
      'tests/unit/cc-department-config.test.ts',
      // CON-24 (U-cc-03) — non-gating launch ingest freshness + quarantine deep
      // check (checkLaunchIngest + advisory.launch_ingest on /api/health/deep).
      // Vitest imports + isolated DB + vi.doMock route import, so vitest-only,
      // never the tsx --test glob.
      'tests/unit/launch-deep-checks.test.ts',
      // F23 — governed launch domain: identity, canonical projection, card
      // granularity, evidence invalidation, admission ordering (before the
      // operator override), stage vocabulary and legacy reconciliation.
      // Vitest globals + isolated DB, so vitest-only (excluded from test:unit).
      'tests/unit/launch-f23-domain.test.ts',
      // F23 — durable launch event outbox: idempotent enqueue, ordered atomic
      // claim under concurrent producers/consumers, retry vs dead-letter, and
      // an honest synchronization report that never claims remote acceptance.
      'tests/unit/launch-f23-outbox.test.ts',
    ],
    env: {
      NODE_ENV: 'test',
    },
    // Increase timeout for tests that write temp files
    testTimeout: 15000,
    // Point TMPDIR at one throwaway dir for the whole run (workers inherit it);
    // removed when the run exits. Worker processes are killed, not exited, so
    // per-file process.on('exit') cleanup never fires under vitest.
    globalSetup: ['./tests/setup/tmp-sandbox.ts'],
  },
  resolve: {
    alias: {
      // Mirror tsconfig paths so '@/lib/...' resolves correctly under vitest
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
