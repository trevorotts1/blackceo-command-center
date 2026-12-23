/**
 * Mutating /api/* routes the BROWSER INTERFACE never calls, and which therefore have no
 * legitimate tokenless caller. The same-origin passthrough in src/middleware.ts
 * trusts client-settable Origin/Referer headers; without this list, a forged header
 * reaches 99 mutating routes with no credential of any kind.
 *
 * Derived 2026-07-26 by intersecting (a) every route under src/app/api exporting
 * POST/PATCH/PUT/DELETE with (b) every mutating fetch() in src/ outside src/app/api.
 * 104 mutating routes; 5 already excluded by isWebhookSecretRoute; 99 reachable;
 * 61 needed by the interface; 38 listed here as 35 patterns -- three use the
 * (\/[^/]+)? collection-or-item form and each covers two routes, so this array's
 * .length is 35, not 38. Checksum 32 + (3 x 2) = 38 routes, and 61 + 38 = 99.
 *
 * 2026-09-08 (F38, W2 batch): +1 pattern for POST /api/social/media/{id}
 * (company-bound asset-register ingest; the browser player only ever GETs, so
 * no legitimate tokenless POST caller exists). Now 39 patterns covering 42
 * routes; see the U052 lock test for the live census.
 *
 * 2026-09-09 (F27, W3 batch): +2 patterns — POST /api/social-theme/invitations
 * and POST /api/social-theme/renew are OPERATOR/SERVICE surfaces (the browser
 * mini-app client never calls them; delivery automation does), so they are
 * bearer-gated. The five client-facing routes under /api/social-theme/* are
 * deliberately NOT on this list: their browsers hold NO mc_tenant_session, the
 * middleware exempts the namespace (routes verify their own narrow
 * social-theme session capability), and each mutating route enforces MR-23
 * CSRF + same-origin in its own handler.
 *
 * 2026-09-09 (F40, W4 batch, integration commit): +1 pattern for POST
 * /api/social/performance — provider-metrics ingest seam (service-to-service,
 * same class as F38's asset-register ingest). The browser interface never
 * calls it (the review job reads the DB directly), so no legitimate tokenless
 * POST caller exists. Now 42 patterns covering 45 routes.
 *
 * 2026-09-14 (WS-C, Skill 69 archify): +1 collection-or-item pattern for
 * POST /api/archify-runs + PATCH /api/archify-runs/{id} — the Skill 69 archify
 * diagram producer's board door (structural mirror of /api/ad-campaigns). An
 * external Node CLI drives it; the browser interface never calls it, so no
 * legitimate tokenless caller exists. The list is now 45 patterns covering 49
 * routes (41 single + 4 collection-or-item x2); the U052 lock test
 * (src/lib/__tests__/passthrough-write-scope.test.ts) carries the live census.
 *
 * This list is NOT the whole fix. 61 routes -- including /api/system/converge,
 * /api/system/bootstrap and /api/clients/{id}/keys -- must stay open because the
 * interface calls them with no credential, and no route list can close them.
 * See docs/SECURITY-RESIDUALS.md and U052 Parts B and C.
 *
 * 2026-10-05 (HQ merge wave): +1 pattern for POST /api/hq/activity — the HQ
 * producer ingest (see the comment at its pattern). Now 48 patterns covering
 * 52 route templates; see the U052 lock test for the live census.
 *
 * 2026-10-14 (Skill 71 run-events ingest): +1 pattern for POST
 * /api/skill-runs/ingest — the Skill 71 run-events producer ingest (see the
 * comment at its pattern). Now 49 patterns covering 53 route templates; see
 * the U052 lock test for the live census.
 *
 * MAINTENANCE: a new interface call site to a listed route will 401. Re-derive with the
 * test in src/lib/__tests__/passthrough-write-scope.test.ts, which fails when this
 * list and the codebase disagree -- so the list cannot rot silently.
 *
 * 2026-10-22 (launch producer ingest census repair): +1 pattern for POST
 * /api/launch-runs/ingest (see the comment at its pattern). Now 50 patterns
 * covering 54 route templates; see the U052 lock test for the live census.
 *
 * 2026-11-12 (owner approvals inbox): +1 pattern for POST
 * /api/approval-requests — the AGENT door that registers a request for the
 * owner's yes. Service-to-service; the browser never calls it (the owner decides
 * through a server action on /approvals). Now 51 patterns covering 55 route
 * templates; see the U052 lock test for the live census.
 *
 * 2026-11-12 (chat approvals): +1 pattern for POST /api/approval-requests/<id>/chat-decision.
 * Now 52 patterns covering 56 route templates.
 *
 * 2026-11-17 (owner questions): +1 pattern for POST /api/owner-questions/<id>/chat-answer.
 * Now 53 patterns covering 57 route templates.
 *
 * 2026-12-23 (F52 Ultimate Funnel AI routes): +2 patterns — POST /api/funnel-runs
 * (the engine registers a campaign run from its `run` event) and POST
 * /api/funnel-runs/{id}/events (the engine posts a stored step, card or named
 * event). Both are service-to-service producer surfaces; the browser interface
 * never calls them, so they join this list. GET stays readable. POST
 * /api/funnel-runs/{id}/actions is the one writing route the browser calls (the
 * campaign view in phase one, the app in phase two), so it is deliberately NOT
 * on this list. Now 55 patterns covering 59 route templates; see the U052 lock
 * test for the live census.
 *
 * 2026-12-23 (F117 + F120 Funnel Studio routes): +1 pattern for POST
 * /api/funnel-studio/door — the box's local door forwarder, which requires the
 * MC_API_TOKEN bearer in-handler and is never called by the browser interface.
 * F117's POST /api/funnel-studio/pair and POST /api/funnel-studio/pass are
 * interface-called browser routes (Settings connect panel and frame page) and
 * are deliberately NOT listed. MOVEIN adds POST /api/funnel-studio/move, the
 * engine's move file, the same way. Now 57 patterns covering 61 route templates; see
 * the U052 lock test for the live census.
 *
 * U052: This is the single source of truth, imported by both src/middleware.ts
 * and the anti-rot lock test. One array, one source.
 */
export const BEARER_REQUIRED_WRITE_ROUTES: RegExp[] = [
  /^\/api\/auth\/interview-invitation$/,
  /^\/api\/ad-campaigns(\/[^/]+)?$/,
  // Skill 69 (archify) producer surfaces: POST /api/archify-runs and
  // PATCH /api/archify-runs/{id}. Service-to-service (an external diagram
  // assembly line driving the board); the browser interface never calls them,
  // so there is no legitimate tokenless caller. Collection-or-item, like
  // ad-campaigns above.
  /^\/api\/archify-runs(\/[^/]+)?$/,
  /^\/api\/agents$/,
  // 2026-11-12 (owner approvals inbox): POST /api/approval-requests — the agent
  // registers a request for the owner's yes; the handler also refuses any caller
  // that is not the operator/agent bearer. GET (list/status) stays open to the
  // same-origin owner page and is read-only.
  /^\/api\/approval-requests$/,
  // 2026-11-12 (chat approvals): POST /api/approval-requests/<id>/chat-decision — the agent
  // relays the owner's chat reply; Command Center re-verifies the owner's message from the
  // gateway's own inbound record before minting anything.
  /^\/api\/approval-requests\/[^/]+\/chat-decision$/,
  // 2026-11-17 (owner questions): POST /api/owner-questions/<id>/chat-answer — the agent relays the
  // client's chat reply; Command Center re-verifies the message from the gateway record first.
  /^\/api\/owner-questions\/[^/]+\/chat-answer$/,
  /^\/api\/agents\/[^/]+\/memory-logs$/,
  /^\/api\/agents\/[^/]+\/openclaw$/,
  /^\/api\/anthology\/gate$/,
  /^\/api\/bugs(\/[^/]+)?$/,
  /^\/api\/campaigns\/[^/]+$/,
  /^\/api\/clients$/,
  /^\/api\/companies$/,
  /^\/api\/cron\/sop-learning$/,
  /^\/api\/da-challenges$/,
  // Ask-at-capacity: the owner's answer to a provider question, and the lane
  // corrections the intake reports. Both are service-to-service — the answer
  // arrives from the agent that delivered the question, the corrections from
  // the intake itself — and the browser interface calls neither, so there is no
  // legitimate tokenless caller.
  /^\/api\/routing-corrections$/,
  /^\/api\/departments\/[^/]+\/config$/,
  /^\/api\/execution-queue(\/[^/]+)?$/,
  /^\/api\/files\/upload$/,
  // F52 (Ultimate Funnel AI): POST /api/funnel-runs (the engine's run-event
  // registration) and POST /api/funnel-runs/{id}/events (its stored events) are
  // service-to-service producer surfaces; the browser interface never calls
  // them. POST /api/funnel-runs/{id}/actions is the browser route (the signed-in
  // owner or the bearer) and is deliberately NOT listed here.
  /^\/api\/funnel-runs$/,
  /^\/api\/funnel-runs\/[^/]+\/events$/,
  // F120 (door forwarder): POST /api/funnel-studio/door — the local Skill 86 and
  // claude-nine forwarder; only the box's own token (MC_API_TOKEN bearer) may
  // call it and the browser interface never does.
  /^\/api\/funnel-studio\/door$/,
  // MOVEIN: POST /api/funnel-studio/move — the box's engine hands its move file here; box token only.
  /^\/api\/funnel-studio\/move$/,
  /^\/api\/harvest-cards\/[^/]+\/approve$/,
  // 2026-10-05 (HQ activity producer ingest): POST /api/hq/activity — signed
  // producer ingest (SPEC S5 line 182, S7 lines 287/291/295) enforcing its own
  // dual-auth (MC_API_TOKEN bearer + webhook HMAC over exact raw bytes) in the
  // handler. Service-to-service; the browser interface only ever GETs the
  // activity feed (/api/hq/activity?before=…, src/app/hq/page.tsx:576), so the
  // POST has no legitimate tokenless caller. Middleware's /api/hq direct-host
  // refusal (src/middleware.ts) still runs FIRST for client-kind hosts; this
  // pattern adds the bearer layer on the passthrough path without touching
  // GET (READ_ONLY_METHODS short-circuits in requiresBearerForWrite).
  /^\/api\/hq\/activity$/,
  /^\/api\/interview\/send-link$/,
  /^\/api\/logo$/,
  /^\/api\/openclaw\/sessions$/,
  /^\/api\/operator\/journal\/[^/]+$/,
  /^\/api\/operator\/memory\/search$/,
  /^\/api\/operator\/notebook\/[^/]+$/,
  /^\/api\/operator\/tts$/,
  /^\/api\/recommendations$/,
  /^\/api\/recommendations\/[^/]+\/outcome$/,
  // 2026-10-14 (Skill 71 run-events ingest): POST /api/skill-runs/ingest —
  // the Skill 71 run-events producer ingest (stream S6), enforcing its own
  // per-client Bearer token in the handler (hash-only token records;
  // verifySkill71IngestToken). Service-to-service; an external shipper CLI
  // posts run events, and the browser interface only ever GETs
  // /api/skill-runs (the SkillRunsPanel feed), so the POST has no legitimate
  // tokenless caller.
  /^\/api\/skill-runs\/ingest$/,
  // 2026-10-22 (launch producer ingest; audit lane L12/UL-022 commit 81142289
  // + U052 census repair): POST /api/launch-runs/ingest — the launch producer
  // ingest, mounted by 81142289, enforcing its own per-client Bearer token in
  // the handler (verifySkill71IngestToken against the same hash-only
  // skill71_ingest_tokens store the Skill 71 transport uses; handleLaunchIngest).
  // Service-to-service; the route exports POST only and the browser interface
  // only ever GETs /api/launch-runs, so the POST has no legitimate tokenless
  // caller. Until this pattern existed the route was UNCLASSIFIED in this
  // census and reachable tokenless through the same-origin passthrough with a
  // forged Origin/Referer — and every producer was refused by middleware before
  // reaching the handler. The route's own TODO/docblock named this update.
  // Middleware's LAUNCH_INGEST_ROUTE self-auth branch lets the handler's token
  // be the gate (a per-client token is not MC_API_TOKEN and must never be
  // compared against it).
  /^\/api\/launch-runs\/ingest$/,
  /^\/api\/social\/media\/[^/]+$/,
  /^\/api\/social\/performance$/,
  /^\/api\/social-theme\/invitations$/,
  /^\/api\/social-theme\/renew$/,
  /^\/api\/sops\/(?!feedback$|proposals$)[^/]+$/,
  /^\/api\/sops\/import-role-library$/,
  /^\/api\/tasks\/[^/]+\/activities$/,
  /^\/api\/tasks\/[^/]+\/deliverables$/,
  // PRES-010 — presentation run registration is a PRODUCER-ONLY surface (the
  // presentation engine stamps its run root; the board UI never calls it). An
  // unlisted write route would fall through the same-origin passthrough on a
  // forged Origin/Referer (U052 residual); gating it here keeps registration
  // reachable ONLY with the MC_API_TOKEN bearer, like ingest.
  /^\/api\/presentations\/runs$/,
  /^\/api\/tasks\/[^/]+\/messages$/,
  /^\/api\/tasks\/[^/]+\/planning\/approve$/,
  /^\/api\/tasks\/[^/]+\/rating$/,
  /^\/api\/tasks\/[^/]+\/return-to-orchestrator$/,
  /^\/api\/tasks\/[^/]+\/subagent$/,
  /^\/api\/tasks\/[^/]+\/test$/,
  // FIX 35 (spec REV 3): audit-backfill is a hygiene-job-only surface (the
  // browser interface never calls it). Bearer-gated so the destructive-
  // confirmation backfill is reachable ONLY with MC_API_TOKEN + HMAC.
  /^\/api\/tasks\/[^/]+\/audit-backfill$/,
  /^\/api\/tasks\/[^/]+\/provider-choice$/,
  /^\/api\/tasks\/[^/]+\/operator-preengine-recovery$/,
  /^\/api\/weight-profiles$/,
  /^\/api\/workspaces\/[^/]+$/,
];

export const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function requiresBearerForWrite(pathname: string, method: string): boolean {
  if (READ_ONLY_METHODS.has(method.toUpperCase())) return false;
  return BEARER_REQUIRED_WRITE_ROUTES.some((r) => r.test(pathname));
}
