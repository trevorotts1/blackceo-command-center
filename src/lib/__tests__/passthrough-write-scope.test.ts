/**
 * passthrough-write-scope.test.ts  —  U052 anti-rot lock
 *
 * Proves the BEARER_REQUIRED_WRITE_ROUTES list in src/lib/bearer-required-routes.ts cannot
 * silently drift out of sync with the codebase.
 *
 * Derived 2026-07-27; counts re-derived 2026-07-29. Re-derive command (node):
 *   npx vitest run src/lib/__tests__/passthrough-write-scope.test.ts
 *
 * Counts baseline (measured 2026-07-27; re-derived 2026-08-31 for FIX 5
 * stage-timings: 110 mutating routes, 6 webhook-protected, 104 reachable;
 * re-derived 2026-09-08 for F38 social media asset route: 114 mutating,
 * 6 webhook-protected, 108 non-webhook; re-derived 2026-09-09 for F27
 * social-theme mini app: 121 mutating, 6 webhook-protected, 115
 * non-webhook — 44 routes via 41 bearer patterns; re-derived 2026-09-09
 * for F40 measured-outcome ingest (W4 integration commit): 122 mutating,
 * 6 webhook-protected, 116 non-webhook — 45 routes via 42 bearer patterns;
 * re-derived 2026-09-14 for UPDATE-014 / Issue39 (operator pre-engine recovery,
 * POST /api/tasks/{id}/operator-preengine-recovery — an operator-only surface
 * the browser interface never calls, gated by BOTH the Bearer pattern in
 * src/lib/bearer-required-routes.ts AND middleware's webhook-secret dynamic
 * list at src/middleware.ts:166): 124 mutating, 7 webhook-protected (5 static +
 * 2 dynamic), 117 non-webhook — 44 bearer patterns match 47 route templates
 * (41 single-route + 3 collection-or-item x2; 41 + 3x2 = 47), of which the one
 * new recovery template is webhook-gated as well, leaving 46 bearer-ONLY
 * covered. Templates and bearer-only coverage are DIFFERENT numbers here; the 5
 * client-facing social-theme routes are middleware-exempt + route-level
 * CSRF/same-origin):
 *
 * re-derived 2026-10-05 for the HQ merge wave (five mutating route files landed
 * with the merged PASS units): POST /api/hq/activity (signed producer ingest,
 * dual-auth bearer + HMAC in-handler — service-to-service, the browser only
 * GETs the feed), POST /api/hq/chat/sessions, POST
 * /api/hq/chat/sessions/{id}/turns, POST /api/hq/chat/sessions/{id}/turns/
 * {id}/retry (all three owner-browser private-chat routes behind
 * requireHqContext + direct-host refusal, session cookie + CSRF — classified
 * by the interface scanner like every session route), POST/PATCH/DELETE
 * /api/auth/owner-session (owner ticket redemption + sliding renewal + sign-out
 * from /owner-login/page.tsx, session-cookie surface, never bearer): 136
 * mutating, 7 webhook-protected (5 static + 2 dynamic), 129 non-webhook —
 * 48 bearer patterns match 52 route templates (44 single-route + 4
 * collection-or-item x2; 44 + 4x2 = 52), of which the pre-engine recovery
 * template is webhook-gated as well, leaving 51 bearer-ONLY covered. Exactly
 * one route needed a new pattern (/api/hq/activity — the other four are
 * interface-called session surfaces and must NOT join the list).
 *
 * re-derived 2026-10-14 for the Skill 71 run-events ingest: POST
 * /api/skill-runs/ingest — the Skill 71 run-events producer ingest
 * (service-to-service; an external shipper CLI posts run events under a
 * per-client Bearer token verified in the handler, and the browser
 * interface only GETs /api/skill-runs for the panel): 137 mutating, 7
 * webhook-protected (5 static + 2 dynamic), 130 non-webhook — 49 Bearer
 * patterns match 53 route templates (45 single-route + 4 collection-or-item
 * x2; 45 + 4x2 = 53), of which the pre-engine recovery template is
 * webhook-gated as well, leaving 52 bearer-ONLY covered. Exactly one route
 * needed a new pattern (/api/skill-runs/ingest).
 *
 * re-derived 2026-10-14 for Item 19 board visibility: POST
 * /api/presentations/{id}/resume — the operator's board resume for a parked
 * engine run (PresentationEnginePanel.tsx with the session cookie +
 * PRES-009 tenant scope, never a bearer; the route dispatches the engine's
 * own launcher and reports its outcome verbatim): 137 mutating, 7
 * webhook-protected (5 static + 2 dynamic), 130 non-webhook — bearer
 * coverage unchanged (48 patterns → 52 templates, 51 bearer-ONLY; a session
 * route is not a service-to-service route and must NOT join
 * BEARER_REQUIRED_WRITE_ROUTES).
 *
 * Combined in the CC batch merge (2026-10-14, PRs #542, #543, #544): both
 * 2026-10-14 routes are present in one tree, so the census is 138 mutating,
 * 7 webhook-protected (5 static + 2 dynamic), 131 non-webhook. Bearer totals
 * stand as the Skill 71 paragraph states (49 patterns match 53 templates, 52
 * bearer-ONLY covered) because the Item 19 resume route is a session route
 * and adds no bearer pattern.
 *
 * re-derived 2026-10-16 for the Skill 77 Council of Wise Elders composition
 * (train PR #550): +21 council mutating routes, so the census is 159
 * mutating, 7 webhook-protected (unchanged), 152 non-webhook. Bearer totals
 * unchanged (49 patterns match 53 templates, 52 bearer-ONLY covered): no
 * council route joins BEARER_REQUIRED_WRITE_ROUTES. The council write
 * surface authenticates through the verified tenant identity plus the
 * signed CSRF cookie at this middleware's passthrough and, in-handler,
 * the CWE-007 principal with CSRF proof (assertCouncilCsrf) and the
 * session read/mutate scope rule; no council caller presents the
 * MC_API_TOKEN bearer except the machine channel (tenant subject
 * operator:api) that CWE-045 binds on the three action-plan routes.
 * Classification of the 21: the six param-less or session-client routes
 * (POST /api/council/sessions, PATCH /api/council/settings, POST
 * /api/council/exports, POST /api/council/models/probe, POST
 * /api/council/sessions/{id}/follow-up, POST
 * /api/council/sessions/{id}/outcomes) were already scanner-visible;
 * POST /api/council/sessions/{id}/start (wired in SessionDetail.tsx via
 * the journey client) and PATCH /api/council/sessions/{id}/brief (the
 * journey client's shipped binding) are interface-classified, their two
 * call sites spelled as literal /api paths so this scanner sees them
 * (the composed URLs are byte-identical). The remaining 13 session
 * routes (DELETE /api/council/sessions/{id}; POST archive, cancel,
 * decision, pause, rerun, resume; POST run-authorization/preview,
 * /approve, /revoke; POST action-plan/preview, /approve, /create) are
 * STOPPED, left unclassified for a coordinator decision: no browser
 * call site or client binding for them exists in this tree, so the
 * interface category cannot be evidenced, and the bearer category does
 * not fit their real auth (browser-channel handlers demand the CSRF
 * cookie proof from every principal; the action-plan trio additionally
 * admits the CWE-045 machine binding by design). The classification
 * assertion below therefore still fails, listing exactly those 13,
 * until the coordinator classifies them; the two count pins in this
 * paragraph are the composed truth regardless.
 *
 * Coordinator decision on those 13 (2026-10-16, train PR #550): they are
 * classified as a documented residual, DOCUMENTED_UNWIRED_CONSOLE_ROUTES
 * at the derivation test below, with each route's verified posture
 * recorded there. The assertion enforces the residual exactly in both
 * directions (an unlisted unclassified route fails by name; a residual
 * entry that gains a classification fails by name as stale), so the
 * lock's anti-rot property is unchanged. Wiring their console UI in a
 * later unit moves them to interface-called on evidence and shrinks the
 * list; bearer-listing them remains rejected (it misstates the browser
 * channel's CSRF-proof auth and is mechanically blocked by the
 * no-overlap assertion via the registry's canonical :id paths).
 *
 * re-derived 2026-10-22 for the launch producer ingest census repair: POST
 * /api/launch-runs/ingest had been mounted with a per-client Bearer transport
 * (src/lib/launch-transport.ts, verifying the hash-only skill71_ingest_tokens
 * store) but was never classified here, and middleware refused it before the
 * handler ran — as a launch READ surface (403 launch_tenant_required) and then
 * as a non-MC_API_TOKEN bearer (401 token-mismatch). Every producer was
 * unreachable. The route is now bearer-listed (it is service-to-service; the
 * browser interface only GETs /api/launch-runs) and middleware lets the
 * handler's per-client token be the gate: 161 mutating, 7 webhook-protected
 * (unchanged), 154 non-webhook — 50 bearer patterns match 54 route templates
 * (46 single-route + 4 collection-or-item x2; 46 + 4x2 = 54), of which the
 * pre-engine recovery template is webhook-gated as well, leaving 53
 * bearer-ONLY covered. The launch READ gate is unchanged: /api/launch-runs,
 * /api/launch-abilities and /launch/* still resolve a verified tenant identity
 * and still refuse a shared installation.
 *
 * re-derived 2026-10-19 for Devil's Advocate escalation tracking: PATCH
 * /api/da-challenges/{id} — the feed's Escalate / Mark approved / Mark rejected
 * buttons (DevilsAdvocateFeed.tsx, session cookie + CSRF, never a bearer): 160
 * mutating, 7 webhook-protected (unchanged), 153 non-webhook. Bearer totals
 * unchanged: the item path is interface-called and must NOT join
 * BEARER_REQUIRED_WRITE_ROUTES (the collection /api/da-challenges stays
 * bearer-only for the service-to-service POST).
 *
 * re-derived 2026-10-22 for the launch producer ingest (audit lane
 * L12/UL-022, commit 81142289): POST /api/launch-runs/ingest — the launch
 * shipper's producer ingest, verifying the same per-client token hashes the
 * Skill 71 transport uses; the browser interface only ever GETs
 * /api/launch-runs, so the POST has no legitimate tokenless caller and it
 * joins BEARER_REQUIRED_WRITE_ROUTES: 161 mutating, 7 webhook-protected
 * (unchanged), 154 non-webhook — 50 bearer patterns match 54 route templates
 * (46 single-route + 4 collection-or-item x2; 46 + 4x2 = 54), of which the
 * pre-engine recovery template is webhook-gated as well, leaving 53
 * bearer-ONLY covered. This route landed WITHOUT its census update on both
 * main and the recovery line, so this lock was already red at base
 * 164c45a5 — the repair is the missing re-derivation, not a change in
 * posture to accommodate this PR.
 *
 * re-derived 2026-10-30 for the CTR-165 capability snapshot ingest: POST
 * /api/council/capabilities/snapshot — the scope-bound installation capability
 * snapshot push. Its mutation proof is channel-specific, verified in the
 * handler: handleCouncil resolves the CWE-007 principal (no tokenless caller),
 * a browser principal must present the signed mc_csrf_token cookie
 * (requireMutationProofFor), and a machine principal must present the approved
 * bearer AND the host-configured operation-level binding 'capability_write'
 * with the bound installation pinned by x-expected-installation-id
 * (machineAuthFor), so a bearer alone is authentication, not authorization.
 * It must NOT join BEARER_REQUIRED_WRITE_ROUTES: that would misstate the
 * browser channel and 401 the console caller. No browser call site exists in
 * this tree, so it is classified in the documented residual below:
 * 163 mutating, 7 webhook-protected (unchanged), 156 non-webhook. Bearer
 * totals unchanged (50 patterns match 54 templates, 53 bearer-ONLY).
 *
 * re-derived 2026-11-02 for PRD-32/PRD-01 (U-approval-01): POST
 * /api/launch-approvals adds one mutating route, never webhook-gated. It is
 * one of two routes added on 2026-11-02 (the other is POST
 * /api/council/convene below), so combined: 165 mutating, 7 webhook-protected
 * (unchanged), 158 non-webhook; bearer totals unchanged (50 patterns -> 54
 * templates, 53 bearer-ONLY); classified in the documented residual below
 * (the client's own browser session is the caller, so it must NOT be
 * bearer-listed).
 *
 * re-derived 2026-11-02 for CTR-191: POST /api/council/convene adds one
 * mutating, non-webhook route (165 mutating, 158 non-webhook with U-approval-01 combined). Its real auth
 * is not bearer: handleCouncil resolves the CWE-007 principal, the handler
 * requires a mutation proof (signed mc_csrf_token cookie for a browser
 * principal; the approved bearer plus the host-configured machine binding for
 * a machine principal), checkBodyScope rejects caller-supplied scope, and
 * authorizeSessionMutate fences the created session before any grant. The
 * chamber composer calls it from public/chamber/chamber-shell.js, which the
 * interface scanner does not read; bearer-listing it would 401 the browser
 * channel and misstate the auth. It is therefore recorded in the documented
 * residual with that verified posture, never as a blanket exemption.
 *
 * re-derived 2026-11-12 for U-06 / CC-039: the SystemStatusDrawer's "Re-run
 * bootstrap" admin action was deleted (it posted /api/system/bootstrap from the
 * browser with no bearer token, so the fail-closed handler refused it every
 * time). The mutating-route census is unchanged — no route file moved — but
 * POST /api/system/bootstrap lost its only interface call site, so it is now
 * recorded in the documented residual below rather than inferred as wired.
 *
 * re-derived 2026-09-27 for ILJ-004 tenant skip marks: POST
 * /api/interview/state — the owner's browser marking one structured question
 * skipped (InterviewClient.tsx:375 with the session cookie + tenant
 * resolution, never a bearer): 130 mutating, 7 webhook-protected (5 static +
 * 2 dynamic), 123 non-webhook — bearer coverage unchanged (47 patterns → 51
 * templates, 50 bearer-ONLY; a session route is not a service-to-service route
 * and must NOT join BEARER_REQUIRED_WRITE_ROUTES).
 *
 * re-derived 2026-09-24 for durable prior-completion declaration (PR #423 /
 * JEV-010 era): POST /api/interview/prior-completion — the owner's browser
 * declaration that the interview was already done (InterviewClient.tsx:772
 * with the session cookie + CSRF, never a bearer): 129 mutating, 7
 * webhook-protected (5 static + 2 dynamic), 122 non-webhook — bearer coverage
 * unchanged (47 patterns → 51 templates, 50 bearer-ONLY; a session route is
 * not a service-to-service route and must NOT join BEARER_REQUIRED_WRITE_ROUTES).
 *
 * re-derived 2026-09-21 for ask-at-capacity: the owner's answer to a provider
 * question (POST /api/tasks/{id}/provider-choice) and the intake's lane
 * corrections (POST /api/routing-corrections). Both are service-to-service —
 * the answer arrives from the agent that delivered the question, the
 * corrections from the intake itself — and the browser interface calls
 * neither: 128 mutating, 7 webhook-protected (5 static + 2 dynamic), 121
 * non-webhook — 47 bearer patterns match 51 route templates (43 single-route +
 * 4 collection-or-item x2; 43 + 4x2 = 51), of which the pre-engine recovery
 * template is webhook-gated as well, leaving 50 bearer-ONLY covered.
 *
 * re-derived 2026-09-14 for WS-C Skill 69 archify (POST /api/archify-runs +
 * PATCH /api/archify-runs/{id} — service-to-service; the browser interface never
 * calls them): 126 mutating, 7 webhook-protected (5 static + 2 dynamic), 119
 * non-webhook — 45 bearer patterns match 49 route templates (41 single-route +
 * 4 collection-or-item x2; 41 + 4x2 = 49), of which the pre-engine recovery
 * template is webhook-gated as well, leaving 48 bearer-ONLY covered. This lock
 * was GREEN on the pre-feature base (124 / 7 / 117 — 44 patterns → 47 templates,
 * 46 bearer-ONLY); the two new route files are what required the re-derivation.
 * The bullet list below is the earlier running narrative, kept for history.
 *   - API routes exporting a mutating method (export async function): 107
 *     (2026-08-31: +1 for FIX 35 — tasks/[id]/audit-backfill, POST, bearer-
 *      gated in BEARER_REQUIRED_WRITE_ROUTES; hygiene-job-only, never called
 *      by the browser interface.)
 *     (2026-07-29: +2 since derivation -- tasks/[id]/persona-choice and
 *      tasks/[id]/resume, both POST, both added after 2026-07-27. Both are
 *      accepted residuals, NOT bearer-gated -- the browser interface calls
 *      both with no credential (TaskOverviewPanels.tsx:482 and
 *      PersonaPickerPanel.tsx:101), so gating them would 401 the operator's
 *      own resume button and persona picker. REACHABLE therefore RISES to
 *      101; it does not return to 99. See docs/SECURITY-RESIDUALS.md.)
 *   - protected by isWebhookSecretRoute:                               5
 *   - REACHABLE via forged same-origin:                              101
 *   - covered by BEARER_REQUIRED_WRITE_ROUTES (40 routes / 37 patterns): 40
 *     (2026-09-08: +1 pattern for F38 — POST /api/social/media/{id} asset-
 *      register ingest is bearer-gated. Now 42 routes via 39 patterns:
 *      36 single + 3 collection-or-item x2. Checksum 36 + (3 x 2) = 42.)
 *
 * re-derived 2026-12-23 for F52 (Ultimate Funnel AI routes): POST /api/funnel-runs
 * (the engine registers a run), POST /api/funnel-runs/{id}/events (the engine
 * posts an event) and POST /api/funnel-runs/{id}/actions (the owner's queued
 * command) add three mutating routes: 174 mutating, 7 webhook-protected
 * (unchanged), 167 non-webhook. Two bearer patterns (/^\/api\/funnel-runs$/ and
 * /^\/api\/funnel-runs\/[^/]+\/events$/) cover two templates: 55 patterns, 59
 * templates, 58 bearer-ONLY. The actions route is the one writing route the
 * browser calls (the campaign view, F54), so it is deliberately NOT
 * bearer-listed and it waits for F54: the classification assertion below names
 * it as unexpected until F54's view is folded in. That is expected in F52's own
 * worktree and is recorded as "waits for F54", never turned green by adding the
 * route to the residual list.
 *
 * re-derived 2026-12-23 for the folded F117 + F120 Funnel Studio routes:
 * POST /api/funnel-studio/pair (F117, FunnelStudioConnect.tsx) and POST
 * /api/funnel-studio/pass (F117, FunnelStudioFramePage.tsx) are interface-called
 * browser routes behind the verified tenant identity plus the registered-owner
 * check, never bearer-listed; POST /api/funnel-studio/door (F120, the box's
 * local door forwarder) is MC_API_TOKEN bearer-gated in its handler and joins
 * BEARER_REQUIRED_WRITE_ROUTES. F54's campaign view is folded into this build,
 * so /api/funnel-runs/{id}/actions is interface-classified. Census: 177
 * mutating, 7 webhook-protected (unchanged), 170 non-webhook; 56 bearer
 * patterns match 60 templates, 59 bearer-ONLY (the one webhook-gated
 * pre-engine recovery template excluded).
 *
 * re-derived 2026-12-24 for U23 (Drama Studio one card per run): POST
 * /api/ad-campaigns/{id}/decision — the "Needs you" button on a run card
 * (DramaRunCard.tsx presses it with the session cookie). Verified guard:
 * not a webhook-secret route and deliberately NOT bearer-listed (bearer-
 * listing would 401 the owner's own browser); middleware's same-origin
 * passthrough requires a verified tenant identity (403 without one) plus
 * the signed CSRF cookie for a mutating call (src/middleware.ts:954-975),
 * and the handler re-resolves the tenant context before answering
 * (decision/route.ts:29-34). The interface scanner sees the card's literal
 * fetch, so it is interface-classified and bearer totals stand (55
 * patterns, 59 templates, 58 bearer-ONLY): 175 mutating, 7
 * webhook-protected (unchanged), 168 non-webhook.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { resolve, relative } from 'path';
import { BEARER_REQUIRED_WRITE_ROUTES, requiresBearerForWrite } from '../bearer-required-routes';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ROOT = resolve(__dirname, '../../..');

/** Normalise a Next.js filesystem path to an API-path template.
 *  src/app/api/tasks/[id]/route.ts  ->  /api/tasks/{id}
 */
function pathToRouteTemplate(filePath: string): string {
  let p = relative(resolve(ROOT, 'src/app/api'), filePath);
  // drop trailing /route.ts or /route.tsx
  p = p.replace(/\/route\.(ts|tsx)$/, '');
  // normalise Next.js [param] and [...catchAll] to placeholder {id}
  p = p.replace(/\[([^\]]+)\]/g, '{id}');
  // prepend /api/
  return '/api/' + p;
}

// ---------------------------------------------------------------------------
// 1. SCAN: every route.ts under src/app/api/ for exported mutating handlers
// ---------------------------------------------------------------------------

interface MutatingRoute {
  path: string;    // e.g. "/api/tasks/{id}/activities"
  methods: string[];
}

function scanApiRoutes(): MutatingRoute[] {
  const routeFiles = readdirSync(resolve(ROOT, 'src/app/api'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file === 'route.ts' || file.endsWith('/route.ts'))
    .map((file) => `src/app/api/${file}`);
  const results: MutatingRoute[] = [];

  for (const relPath of routeFiles) {
    const absPath = resolve(ROOT, relPath);
    const src = readFileSync(absPath, 'utf-8');
    const methods: string[] = [];

    // Match: export async function POST / PATCH / PUT / DELETE
    // Also catch: export function POST / PATCH / PUT / DELETE (without async)
    const exportFnRe = /export\s+(async\s+)?function\s+(POST|PATCH|PUT|DELETE)\b/g;
    let m: RegExpExecArray | null;
    while ((m = exportFnRe.exec(src)) !== null) {
      methods.push(m[2]);
    }

    if (methods.length > 0) {
      results.push({ path: pathToRouteTemplate(absPath), methods });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// 2. SCAN: multi-line browser-side mutating fetch() calls in src/
//           excluding src/app/api/
//
// The scanner examines lines containing method: 'POST'|'PATCH'|'PUT'|'DELETE'
// and searches nearby lines for /api/ URL templates. This catches both inline
// fetches and multi-line fetch objects.
// ---------------------------------------------------------------------------

interface InterfaceCall {
  route: string;
  methods: string[];
}

function scanInterfaceMutatingFetches(): InterfaceCall[] {
  const allowedExts = ['ts', 'tsx'];
  const allFiles: string[] = [];
  for (const ext of allowedExts) {
    allFiles.push(...readdirSync(resolve(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith(`.${ext}`) && !file.startsWith('app/api/'))
      .map((file) => `src/${file}`));
  }

  const routeSet = new Map<string, Set<string>>();

  const methodLineRe = /method\s*:\s*['"](POST|PATCH|PUT|DELETE)['"]/;
  // Match URL template strings near method lines
  const urlRe = /['"`](\/api\/[^'"`]*?)['"`]/g;

  for (const relPath of allFiles) {
    const absPath = resolve(ROOT, relPath);
    let src: string;
    try {
      src = readFileSync(absPath, 'utf-8');
    } catch {
      continue;
    }

    const lines = src.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const methodMatch = methodLineRe.exec(lines[i]);
      if (!methodMatch) continue;

      const method = methodMatch[1];

      // Search nearby lines (window: i-5 to i+5) for /api/ URL templates
      for (let j = Math.max(0, i - 5); j < Math.min(lines.length, i + 6); j++) {
        let urlM: RegExpExecArray | null;
        urlRe.lastIndex = 0;
        while ((urlM = urlRe.exec(lines[j])) !== null) {
          let url = urlM[1];

          // Skip obvious non-route identifiers and test fixtures
          if (!url.startsWith('/api/')) continue;

          // Normalise template literals: ${var} -> {id}
          url = url.replace(/\$\{[^}]+\}/g, '{id}');

          // Strip trailing query strings: ?source_id=... etc
          const qIdx = url.indexOf('?');
          if (qIdx !== -1) url = url.substring(0, qIdx);

          // Deduplicate within this file
          if (!routeSet.has(url)) {
            routeSet.set(url, new Set());
          }
          routeSet.get(url)!.add(method);
        }
      }
    }
  }

  const results: InterfaceCall[] = [];
  for (const [route, methods] of Array.from(routeSet.entries())) {
    results.push({ route, methods: Array.from(methods).sort() });
  }
  return results;
}

// ---------------------------------------------------------------------------
// 3. isWebhookSecretRoute re-implementation (independent of middleware.ts)
// ---------------------------------------------------------------------------

// MIRROR — the two arrays below re-implement src/middleware.ts's
// WEBHOOK_SECRET_ROUTES + WEBHOOK_SECRET_DYNAMIC_ROUTES by hand (this lock
// deliberately does NOT import the middleware module). A route added to the
// middleware lists therefore MUST be added here in the same change, or the
// census below silently classifies it as non-webhook and asserts a stale
// picture. See src/middleware.ts:164-167 for the live lists.
const WEBHOOK_SECRET_ROUTES = [
  '/api/tasks/ingest',
  '/api/webhooks/agent-completion',
  '/api/webhooks/auto-route',
  '/api/webhooks/task-created',
  // FIX 5 (presentation rev2 phase A): stage-timings ingest joined the
  // fail-closed webhook family in src/middleware.ts — keep this independent
  // re-implementation in lockstep (U052 reddens on any drift).
  '/api/presentations/stage-timings',
];
const WEBHOOK_SECRET_DYNAMIC_ROUTES: RegExp[] = [
  /^\/api\/tasks\/[^/]+\/status$/,
  // UPDATE-014 / Issue39: the operator pre-engine recovery route joined
  // middleware's WEBHOOK_SECRET_DYNAMIC_ROUTES (src/middleware.ts:166), so it is
  // webhook-gated AS WELL AS bearer-gated. It must not be counted below as a
  // bearer-ONLY-covered route.
  /^\/api\/tasks\/[^/]+\/operator-preengine-recovery$/,
];

function matchesRoute(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

function isWebhookSecretRouteTest(pathname: string): boolean {
  return (
    WEBHOOK_SECRET_ROUTES.some((r) => matchesRoute(pathname, r)) ||
    WEBHOOK_SECRET_DYNAMIC_ROUTES.some((r) => r.test(pathname))
  );
}

// ---------------------------------------------------------------------------
// Pre-loaded data (computed once at module scope)
// ---------------------------------------------------------------------------

const allMutatingRoutes = scanApiRoutes();
const interfaceCalls = scanInterfaceMutatingFetches();
const interfaceRouteSet = new Set(interfaceCalls.map((c) => c.route));

// Build a set of concrete route paths covered by BEARER_REQUIRED_WRITE_ROUTES (imported from the shared module)
const bearerCoveredRoutes = new Set<string>();
for (const route of allMutatingRoutes) {
  if (requiresBearerForWrite(route.path, 'POST') && !isWebhookSecretRouteTest(route.path)) {
    bearerCoveredRoutes.add(route.path);
  }
}

const webhookProtectedCount = allMutatingRoutes.filter((r) =>
  isWebhookSecretRouteTest(r.path)
).length;

const nonWebhookCount = allMutatingRoutes.length - webhookProtectedCount;

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------

describe('passthrough-write-scope — anti-rot lock (U052)', () => {
  // ---- Counts ------------------------------------------------------------

  // re-derived 2026-10-22 for the launch producer ingest (audit lane
  // L12/UL-022, commit 81142289): POST /api/launch-runs/ingest mounted a
  // mutating route the census never absorbed, so these three counts were one
  // low on both the recovery line and main (measured red at base 164c45a5
  // and at HEAD, and on main's own QC run 39770066351 — a pre-existing
  // defect, not this PR's). It is a service-to-service shipper ingest whose
  // only browser touch is GET /api/launch-runs, so it belongs in
  // BEARER_REQUIRED_WRITE_ROUTES, which is where it now is.
  // re-derived 2026-10-24 for T-31 (PBB-232 merge lane): POST /api/setup/readiness
  // added one mutating route; it is called by the setup panel (interface
  // classification, so the every-route classification test stays green) and is
  // not webhook-gated, so both censuses move by exactly one.
  // re-derived 2026-10-30 for CTR-165 (capability snapshot ingest): POST
  // /api/council/capabilities/snapshot adds one mutating route; it is never
  // webhook-gated, so both censuses move by exactly one.
  // re-derived 2026-11-12 for the owner approvals inbox: POST
  // /api/approval-requests (the agent registers a request for the owner's yes)
  // adds one mutating route; it is service-to-service (the owner decides through
  // a server action, not an API route), so it is bearer-gated, and every census
  // moves by exactly one (166 mutating, 159 non-webhook, 51 patterns, 55
  // templates, 54 bearer-ONLY).
  // re-derived 2026-11-12 for chat approvals: POST
  // /api/approval-requests/[requestId]/chat-decision adds one more mutating,
  // bearer-gated route: 167 mutating, 160 non-webhook, 52 patterns, 56 templates,
  // 55 bearer-ONLY.
  //
  // re-derived 2026-11-14 for BU-17/BU-13 (measured on this tree at 50b5e823,
  // independent of vitest): POST /api/interview/assist (BU-17) is a new mutating
  // route, so the census is 168 mutating, 7 webhook-protected (unchanged),
  // 161 non-webhook. BU-13's POST /api/interview/skip replaced the deleted POST
  // /api/interview/state in the same window and nets to zero (state lost its
  // POST handler as skip gained one), so it moves no count but is a new route
  // face and is classified in the documented residual below. Neither route is
  // bearer-gated; bearer totals therefore stand (52 patterns / 56 templates /
  // 55 bearer-ONLY). Measuring shows 168/161, so these two literals rise by one.
  //
  // re-derived 2026-11-17 for owner questions: POST /api/owner-questions/[id]/chat-answer
  // adds one mutating, bearer-gated route: 169 mutating, 162 non-webhook, 53 patterns,
  // 57 templates, 56 bearer-ONLY.
  //
  // re-derived 2026-12-07 for DEC6 E5 (this tree at ec428c85, independent of
  // vitest): POST /api/tasks/[id]/tell-support (E5's own route) is one more
  // mutating route: 170 mutating, 163 non-webhook. It is session-authed board
  // UI (BlockedPanel.tsx calls it with the session cookie; the interface
  // scanner evidences it), never webhook-gated, and deliberately NOT
  // bearer-gated (its only caller is the owner's browser; bearer-listing it
  // would 401 that caller), so the webhook (7) and bearer (53 patterns / 57
  // templates / 56 bearer-ONLY) totals stand.
  // CORE-17 (same route, same counts) re-measured 2026-12-07: POST /api/tasks/[id]/tell-support adds one
  // mutating route (the owner's Stop-card "tell support" button calls it through the
  // browser interface, session cookie + CSRF, so it is interface-classified and adds
  // no bearer pattern). It is not webhook-gated, so both censuses move by exactly one:
  // 170 mutating, 7 webhook-protected (unchanged), 163 non-webhook. Measured on this
  // tree with this file's own scanner; merge-base 45d8cc33 measures 169/162.
  // re-derived 2026-12-15 for the interview mic: POST /api/interview/transcribe
  // adds one mutating route. The owner's browser calls it (RecordAnswerButton,
  // session cookie + CSRF + resolveInterviewTenant/refuseUnverifiedTenant,
  // never a bearer), so it is interface-classified, not webhook-gated, and the
  // bearer totals stand: 171 mutating, 7 webhook-protected, 164 non-webhook.
  // re-derived 2026-12-23 for F52 (Ultimate Funnel AI routes): POST
  // /api/funnel-runs, POST /api/funnel-runs/{id}/events and POST
  // /api/funnel-runs/{id}/actions add three mutating routes, none webhook-gated:
  // 174 mutating, 7 webhook-protected, 167 non-webhook. Two bearer patterns cover
  // the first two (55 patterns / 59 templates / 58 bearer-ONLY); the actions
  // route is the browser route and waits for F54's view in the classification
  // test below.
  // re-derived 2026-12-23 for the folded F117 + F120 Funnel Studio routes:
  // POST /api/funnel-studio/pair and POST /api/funnel-studio/pass are
  // interface-called browser routes (FunnelStudioConnect.tsx and
  // FunnelStudioFramePage.tsx; verified tenant identity + registered owner,
  // never a bearer), adding two mutating, non-webhook routes. F120's POST
  // /api/funnel-studio/door is the MC_API_TOKEN bearer door already in
  // BEARER_REQUIRED_WRITE_ROUTES, adding one more. Census: 177 mutating,
  // 7 webhook-protected, 170 non-webhook; 56 patterns / 60 templates /
  // 59 bearer-ONLY.
  // re-derived 2026-12-23 for CCLINK: POST /api/funnel-studio/link is called by
  // FunnelStudioConnect.tsx (verified tenant identity + registered owner, never a
  // bearer), adding one mutating, non-webhook route: 178 mutating, 171 non-webhook.
  // re-derived 2026-12-23 for MOVEIN: POST /api/funnel-studio/move is the box engine's
  // MC_API_TOKEN route: 179 mutating, 172 non-webhook; 57 patterns / 61 templates / 60 bearer-ONLY.
  // re-derived 2026-12-24 for U23: POST /api/ad-campaigns/{id}/decision adds
  // one mutating, non-webhook route: 175 mutating, 7 webhook-protected
  // (unchanged), 168 non-webhook. It is the run card's "Needs you" press —
  // interface-classified (DramaRunCard.tsx fetches it literally with the
  // session cookie), guarded by middleware's verified-tenant + signed-CSRF
  // passthrough (src/middleware.ts:954-975) and the handler's own tenant
  // recheck, so it must NOT join BEARER_REQUIRED_WRITE_ROUTES and bearer
  // totals stand (55 patterns / 59 templates / 58 bearer-ONLY).
  // re-derived 2026-12-26 for SWARM-1415 signed inbound: POST
  // /api/ad-to-text/signed-inbound adds one service-HMAC, non-webhook, non-bearer
  // mutating route: 183 mutating, 7 webhook-protected, 176 non-webhook. It joins
  // the documented residual below (serviceRole EVENT + middleware service gate).
  it('API routes exporting a mutating method: 183 (literal assertion)', () => {
    expect(allMutatingRoutes.length).toBe(183);
  });

  it('protected by isWebhookSecretRoute: 7 (5 static + 2 dynamic — middleware src/middleware.ts:137-167)', () => {
    expect(webhookProtectedCount).toBe(7);
  });

  it('non-webhook write routes: 176 (183 mutating − 7 webhook-protected; tenant authentication remains required)', () => {
    expect(nonWebhookCount).toBe(176);
  });

  it('interface call templates found by multi-line scanner', () => {
    // The multi-line scanner picks up URL templates near method: keys.
    // Exact count depends on scanning methodology — the card's Python scanner
    // got 62 distinct templates. Our regex-based multi-line approach gets
    // close but may differ on variable-based URLs.
    // We assert a floor here; the anti-rot property comes from the
    // classification check (test below), not the raw count.
    const count = interfaceCalls.length;
    // Log for visibility — this number should stay roughly stable
    console.log(`\nInterface mutating fetch templates found: ${count}`);
    console.log('Routes:', interfaceCalls.map(c => c.route).sort().join(', '));
    expect(count).toBeGreaterThanOrEqual(40);
  });

  it('bearer-ONLY-covered routes: 60 (57 patterns match 61 templates; 1 of them — UPDATE-014 /api/tasks/{id}/operator-preengine-recovery — is webhook-gated, so 61 − 1 = 60)', () => {
    expect(bearerCoveredRoutes.size).toBe(60);
  });

  it('BEARER_REQUIRED_WRITE_ROUTES.length is 57, matching 61 route templates (53 single-route patterns + 4 collection-or-item ×2 = 61 templates across 57 patterns; 2026-12-23 MOVEIN adds POST /api/funnel-studio/move; 2026-12-23 F120 adds POST /api/funnel-studio/door to the 55-pattern F52 census, which added chat-decision, owner-questions chat-answer, /api/funnel-runs and /api/funnel-runs/{id}/events; the 2026-11-12 owner approvals inbox added POST /api/approval-requests, the agent door whose only browser touch is a GET of the same path; the HQ merge wave added POST /api/hq/activity, the signed producer ingest whose only browser touch is a GET of the same path; the Skill 71 wave added POST /api/skill-runs/ingest, the run-events producer ingest whose only browser touch is a GET of /api/skill-runs; the 2026-10-22 launch ingest wave (audit lane L12/UL-022 + U052 census repair) added POST /api/launch-runs/ingest, the launch producer ingest whose only browser touch is a GET of /api/launch-runs)', () => {
    expect(BEARER_REQUIRED_WRITE_ROUTES.length).toBe(57);
  });

  it('route-list membership: BEARER_REQUIRED_WRITE_ROUTES includes /api/weight-profiles', () => {
    // U052: Tests the imported BEARER_REQUIRED_WRITE_ROUTES (single source of truth
    // from src/lib/bearer-required-routes.ts) directly — removing a route from the
    // shared module reddens this test. No hand-copied duplicate.
    expect(requiresBearerForWrite('/api/weight-profiles', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/skill-runs/ingest', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/auth/interview-invitation', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/bugs', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/execution-queue/abc', 'DELETE')).toBe(true);
    // F52: the engine's two writing routes are bearer-gated; the owner's actions
    // route is the browser route and must never be matched by a bearer pattern.
    expect(requiresBearerForWrite('/api/funnel-runs', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/funnel-runs/abc/events', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/funnel-runs/abc/actions', 'POST')).toBe(false);
    // F117: the browser's pair and pass routes are interface-called; never bearer.
    // F120: the box's local door forwarder is the MC_API_TOKEN bearer surface.
    expect(requiresBearerForWrite('/api/funnel-studio/pair', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/funnel-studio/pass', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/funnel-studio/link', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/funnel-studio/door', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/funnel-studio/move', 'POST')).toBe(true);
  });

  // ---- Derivation test: every reachable route is classified ---------------

  // DOCUMENTED RESIDUAL (coordinator decision, 2026-10-16, train PR #550;
  // extended 2026-10-30 for the CTR-165 capability snapshot ingest).
  // The 14 council write routes and the one launch approval route below are in neither classification:
  // no browser call site or client binding for them exists in this tree,
  // so the interface category cannot be evidenced, and the bearer
  // category would misstate their real auth. The 13 session routes'
  // designed caller is the operator's browser console, whose UI is not
  // yet wired to them; the capability snapshot POST's callers are the
  // machine channel and that same unwired console. Each entry's own
  // comment records its verified posture. The 13 session routes are,
  // verified per handler: verified tenant identity plus
  // the signed mc_csrf_token cookie at middleware passthrough, and
  // in-handler the CWE-007 principal with a CSRF mutation proof and
  // authorizeSessionMutate (the action-plan trio is dual-channel under
  // CWE-045, additionally admitting the host-configured machine binding).
  // This list is the COMPLETE residual set, and the assertion below
  // enforces it exactly in both directions: a route classified nowhere
  // and absent here fails by name, and an entry here that has gained a
  // classification (or no longer exists) fails by name as stale, so the
  // list cannot rot into a blanket exemption. Adding a route to this
  // list is a reviewable security decision, never a convenience.
  const DOCUMENTED_UNWIRED_CONSOLE_ROUTES: string[] = [
    // BU-14 interview gate page (POST only): /api/interview/assist and
    // /api/interview/skip were documented residuals here until this unit. BU-14
    // wired both to QuestionCard.tsx (skipQuestion and the "I am not sure"
    // helper POST them with the session cookie + tenant resolution, never a
    // bearer), so the interface scanner now evidences both and their old
    // residual entries are removed. This unit instead removed the last
    // interface call sites of the two routes below.
    //
    // BU-14 (WF-009 et al) interview turn (POST only): /api/interview/turn
    // relays one owner message to the client's own OpenClaw agent. It
    // authenticates through resolveInterviewTenant + refuseUnverifiedTenant
    // (the verified tenant identity from the session cookie) and NEVER reads
    // an Authorization bearer, so bearer-listing it would 401 the owner's own
    // browser and misstate the auth. BU-14 removed every interface send (the
    // page is driven by GET /api/interview/next; no text is ever sent in the
    // owner's name), so no browser call site for this path remains in this
    // tree outside the API tree — the interface category cannot be evidenced
    // from source, and its designed caller is the operator's browser console,
    // whose UI is not wired to it yet. Documented residual.
    '/api/interview/turn',
    // BU-05/BU-14 prior-completion attestation (POST only): POST
    // /api/interview/prior-completion records that the interview was already
    // done. Verified per handler in
    // src/app/api/interview/prior-completion/route.ts: resolved tenant +
    // refuseUnverifiedTenant; the machine principal is explicitly REFUSED
    // (subject === 'operator:api' → 403 owner_session_required) together with
    // any request lacking the signed CSRF cookie, a same-origin check
    // follows, and the declaration is gated on kind === 'self' plus a
    // non-operator:api operator: subject (→ 403 operator_required). It is
    // therefore NOT a bearer route — listing it in
    // BEARER_REQUIRED_WRITE_ROUTES would 403 its only legitimate caller and
    // misstate the auth. BU-14 removed the owner-facing "I have already
    // completed the interview" button and its fetch from
    // src/app/interview/InterviewClient.tsx, so no interface call site
    // remains in this tree and the interface category cannot be evidenced;
    // its designed caller is the operator's browser console, whose UI is not
    // wired to it yet. Documented residual.
    '/api/interview/prior-completion',
    '/api/council/sessions/{id}', // DELETE (tombstone delete, CWE-050)
    '/api/council/sessions/{id}/archive',
    '/api/council/sessions/{id}/cancel',
    '/api/council/sessions/{id}/decision',
    '/api/council/sessions/{id}/pause',
    '/api/council/sessions/{id}/rerun',
    '/api/council/sessions/{id}/resume',
    '/api/council/sessions/{id}/run-authorization/preview',
    '/api/council/sessions/{id}/run-authorization/approve',
    '/api/council/sessions/{id}/run-authorization/revoke',
    '/api/council/sessions/{id}/action-plan/preview', // dual-channel trio (CWE-045)
    '/api/council/sessions/{id}/action-plan/approve',
    '/api/council/sessions/{id}/action-plan/create',
    // CTR-165 capability snapshot ingest (POST only; the GET of the same
    // path is a read and needs no write classification). handleCouncil
    // resolves the CWE-007 principal, so there is no tokenless caller; a
    // browser principal proves the mutation with the signed mc_csrf_token
    // cookie (requireMutationProofFor), and a machine principal must pass
    // the approved bearer plus the host-configured operation-level binding
    // 'capability_write' with the bound installation pinned by
    // x-expected-installation-id (machineAuthFor). Bearer-listing it would
    // 401 the console channel and misstate the browser auth, so it stays
    // out of BEARER_REQUIRED_WRITE_ROUTES.
    '/api/council/capabilities/snapshot',
    // PRD-32 / PRD-01 (U-approval-01) launch approval mint (POST only; the
    // [approvalId] route is GET-only and not a mutating route). Middleware
    // passthrough needs a verified non-operator tenant identity plus the
    // signed mc_csrf_token cookie; in-handler mintLaunchApproval requires the
    // tenant's REGISTERED client identity (registration subjects/allowedEmails),
    // refuses operator:api 403, requires source_message.sender == the verified
    // identity and `APPROVE <8-hex plan-hash prefix>`. No client UI call site
    // is wired yet, so the interface category cannot be evidenced; it must NOT
    // join BEARER_REQUIRED_WRITE_ROUTES (that would 401 the client's own browser).
    '/api/launch-approvals',
    // CTR-191 canonical chamber composer (POST only). handleCouncil resolves
    // the CWE-007 principal, so there is no tokenless caller; requireMutationProof
    // demands the signed mc_csrf_token cookie for a browser principal and the
    // approved bearer plus the host-configured machine binding for a machine
    // principal; checkBodyScope refuses caller-supplied scope; and
    // authorizeSessionMutate fences the created session before any grant is
    // previewed or approved. The caller is public/chamber/chamber-shell.js,
    // which the interface scanner does not read; bearer-listing it would 401
    // the browser channel and misstate the auth.
    '/api/council/convene',
    // U-06 (CC-039): POST /api/system/bootstrap. The drawer's "Re-run
    // bootstrap" button and its SSE modal were deleted with the Admin Actions
    // block: the browser sent no bearer token, so the handler refused it every
    // time (fail-closed 503 when MC_API_TOKEN is set). The start flow runs out
    // of band; this diagnostics drawer no longer calls any mutating route.
    // Bearer-listing it would 401 a console channel that no longer exists.
    '/api/system/bootstrap',
    // U052 (task-177) pre-activation staging (POST only): owner-session-only browser route,
    // not a bearer route and not yet interface-called. Requires a verified mc_tenant_session
    // + exact Origin + signed CSRF (bearer returns 403 owner_bearer_not_accepted). Not in
    // BEARER_REQUIRED_WRITE_ROUTES (that would 401 its legitimate owner browser); stays
    // explicitly non-gate and performs no send/build.
    '/api/ad-to-text/stage',
    // SWARM-1415 item 7 wiring: service POST authenticated by the EVENT HMAC
    // role and the middleware serviceRole(); no browser/interface caller, and
    // not a bearer route (bearer would bypass the HMAC envelope).
    '/api/ad-to-text/signed-inbound',
  ];

  it('every reachable mutating route is either in BEARER_REQUIRED_WRITE_ROUTES, called by the interface, or a documented unwired console route (exact residual enforced)', () => {
    const unclassified: string[] = [];
    const routeByPattern = new Set<string>(); // routes covered by bearer patterns

    for (const route of allMutatingRoutes) {
      if (requiresBearerForWrite(route.path, 'POST')) {
        routeByPattern.add(route.path);
      }
    }

    for (const route of allMutatingRoutes) {
      const p = route.path;
      if (isWebhookSecretRouteTest(p)) continue; // excluded, already gated
      if (requiresBearerForWrite(p, 'POST')) continue;      // closed by this unit
      if (interfaceRouteSet.has(p)) continue;      // interface needs it — kept open
      unclassified.push(p);
    }

    // The anti-rot assertion, exact in both directions: a NEW route added
    // without classification appears in `unexpected` and fails by name;
    // a residual entry that has since been classified (or removed)
    // appears in `stale` and fails by name, forcing this list to shrink.
    const residual = new Set(DOCUMENTED_UNWIRED_CONSOLE_ROUTES);
    const unexpected = unclassified.filter((p) => !residual.has(p));
    const stale = DOCUMENTED_UNWIRED_CONSOLE_ROUTES.filter(
      (p) => !unclassified.includes(p),
    );
    expect({ unexpected, stale }).toEqual({ unexpected: [], stale: [] });
  });

  // ---- No-overlap test (full check against all patterns across all files) ---

  it('no route matched by BEARER_REQUIRED_WRITE_ROUTES appears in the interface call set', () => {
    const overlap: string[] = [];
    // Check concrete route intersection
    for (const route of Array.from(bearerCoveredRoutes)) {
      if (interfaceRouteSet.has(route)) {
        overlap.push(route);
      }
    }
    // Also check: do any interface-called routes match a bearer pattern?
    // (This catches routes not in the API tree but called from the interface)
    for (const iface of interfaceCalls) {
      if (requiresBearerForWrite(iface.route, 'POST') && !bearerCoveredRoutes.has(iface.route)) {
        overlap.push(`${iface.route} (matched by pattern but not in API route tree — may be a false alarm)`);
      }
    }
    expect(overlap).toEqual([]);
  });

  // ---- Read methods unaffected -------------------------------------------

  it('requiresBearerForWrite returns false for GET/HEAD/OPTIONS on listed routes', () => {
    expect(requiresBearerForWrite('/api/bugs', 'GET')).toBe(false);
    expect(requiresBearerForWrite('/api/weight-profiles', 'GET')).toBe(false);
    expect(requiresBearerForWrite('/api/ad-campaigns', 'HEAD')).toBe(false);
    expect(requiresBearerForWrite('/api/workspaces/abc', 'OPTIONS')).toBe(false);
  });

  it('requiresBearerForWrite returns true for mutating methods on listed routes', () => {
    expect(requiresBearerForWrite('/api/bugs', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/weight-profiles', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/auth/interview-invitation', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/ad-campaigns/123', 'PATCH')).toBe(true);
    expect(requiresBearerForWrite('/api/workspaces/abc', 'DELETE')).toBe(true);
    expect(requiresBearerForWrite('/api/sops/abc', 'PUT')).toBe(true);
  });

  // ---- Boundary cases ----------------------------------------------------

  it('/api/sops/proposals/abc → false (interface calls it)', () => {
    expect(requiresBearerForWrite('/api/sops/proposals/abc', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/sops/proposals/abc', 'POST')).toBe(false);
  });

  it('/api/sops/abc → true (on the closable list)', () => {
    expect(requiresBearerForWrite('/api/sops/abc', 'PATCH')).toBe(true);
    expect(requiresBearerForWrite('/api/sops/abc', 'POST')).toBe(true);
  });

  it('/api/tasks/abc → false (interface calls it — PATCH/DELETE)', () => {
    expect(requiresBearerForWrite('/api/tasks/abc', 'PATCH')).toBe(false);
    expect(requiresBearerForWrite('/api/tasks/abc', 'POST')).toBe(false);
  });

  it('/api/tasks/abc/activities → true (on the closable list)', () => {
    expect(requiresBearerForWrite('/api/tasks/abc/activities', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/tasks/abc/activities', 'POST')).toBe(true);
  });

  it('/api/internal/auth-rejected → false (internal 401 sink, unreachable via middleware)', () => {
    expect(requiresBearerForWrite('/api/internal/auth-rejected', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/internal/auth-rejected', 'POST')).toBe(false);
  });

  // ---- Collection-or-item patterns cover both forms ----------------------

  it('collection-or-item patterns cover collection and item forms', () => {
    expect(requiresBearerForWrite('/api/ad-campaigns', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/ad-campaigns/abc', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/bugs', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/bugs/abc', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/execution-queue', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/execution-queue/abc', 'POST')).toBe(true);
  });

  // ---- sops negative lookahead: feedback/proposals are excluded ---------

  it('/api/sops/feedback → false (excluded by negative lookahead)', () => {
    expect(requiresBearerForWrite('/api/sops/feedback', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/sops/feedback', 'POST')).toBe(false);
  });

  it('/api/sops/proposals → false (excluded by negative lookahead)', () => {
    expect(requiresBearerForWrite('/api/sops/proposals', 'POST')).toBe(false);
    expect(requiresBearerForWrite('/api/sops/proposals', 'POST')).toBe(false);
  });

  // ---- sops import-role-library is covered -------------------------------

  it('/api/sops/import-role-library → true (covered)', () => {
    expect(requiresBearerForWrite('/api/sops/import-role-library', 'POST')).toBe(true);
    expect(requiresBearerForWrite('/api/sops/import-role-library', 'POST')).toBe(true);
  });
});
