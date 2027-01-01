import {serviceRole,serviceCookieAllowed} from '@/lib/ad-to-text/service-actions';
import { resolveLaunchAccess, resolveTenantContext, tenantRegistration, requestHost } from '@/lib/auth/tenant-context';
import { NextRequest, NextResponse } from 'next/server';
import { recordCfAccessSeen } from '@/lib/probes/cloudflare-access-probe';
import {
  AUTH_REJECTED_PATH,
  AUTH_REJECT_HEADERS,
  AuthRejectionSignal,
  REWRITABLE_METHODS,
  Unauthorized401Event,
  isCredentialFailure,
  logUnauthorized401,
  sanitizeHeaderValue,
} from '@/lib/probes/unauthorized-401-contract';
import { INTERVIEW_COOKIE_NAME, INTERVIEW_BYPASS_COOKIE_NAME, LATCH_COOKIE_NAME, verifyInterviewToken, verifyInterviewBypassToken, verifyInterviewBypassCookieToken, signInterviewToken } from '@/lib/interview/gate-cookie';
import { checkInterviewCompleteViaFallback, checkInterviewGateStatus } from '@/lib/interview/gate-fallback';
import { BEARER_REQUIRED_WRITE_ROUTES, requiresBearerForWrite } from '@/lib/bearer-required-routes';
import {
  CSRF_COOKIE_NAME,
  CSRF_COOKIE_TTL_SECONDS,
  CSRF_COOKIE_ATTRIBUTES,
  signCsrfToken,
  verifyCsrfToken,
  isExpiredAuthenticCsrfToken,
  isReadOnlyMethod,
} from '@/lib/csrf-protection';

/**
 * Layered authentication middleware per PRD Section 3.1 (Fix #1).
 *
 * Two independent auth layers protect this deployment:
 *
 *   1. Cloudflare Access (page + API). Cloudflare sits in front of the
 *      subdomain and gates ALL traffic. Authenticated requests arrive with
 *      `Cf-Access-Jwt-Assertion` populated. The app cryptographically verifies
 *      that JWT itself (RS256/JWKS, issuer, audience, expiry, exact subjects —
 *      see lib/auth/tenant-context.ts); the unsigned email header is never
 *      trusted and is never forwarded as identity. The verified subject (and,
 *      when present, the signed email claim) is what downstream code reads via
 *      the tenant context — the `x-operator-email` mirror below carries ONLY
 *      that verified value, never the raw header.
 *
 *   2. MC_API_TOKEN (API only). A long-lived bearer token used by external
 *      integrations (CLIs, scripts, OpenClaw, SSE consumers) that cannot go
 *      through the Cloudflare Access browser flow. Same-origin browser
 *      requests do NOT need the bearer token: the board is served through the
 *      same origin and is trusted by the same-origin passthrough (Layer 2), so
 *      it renders on plain-tunnel boxes as well as CF-Access-fronted ones.
 *
 * Bypass routes:
 *   - `/api/health` (Cloudflare health checks) bypasses both layers.
 *   - `/participant` (the Anthology participant token page, SPEC 11.3) bypasses
 *     both layers exactly the way `/api/health` does. External co-author
 *     participants have NO Cloudflare Access login and NO MC_API_TOKEN; the page
 *     authenticates each visitor entirely on its own via a single-purpose scoped
 *     token/PIN the engine mints (HMAC over participant_key + gate id + expiry
 *     under ANTHOLOGY_GATE_TOKEN_SECRET). An unauthenticated or foreign/expired/
 *     replayed visitor is refused by the page, never by the middleware.
 *
 * Fail-closed posture (G15-AUTH-HARDEN):
 *   - When MC_API_TOKEN is unset, EXTERNAL (non-same-origin) /api/* callers
 *     are REJECTED with a 503 misconfiguration error instead of being let
 *     through. Same-origin browser requests still work via the same-origin
 *     passthrough below (the board reading its own data).
 *   - The webhook routes in WEBHOOK_SECRET_ROUTES (ingest, agent-completion,
 *     and the Skill-6 per-task status consumer /api/tasks/[id]/status) are
 *     REJECTED with a 503 when WEBHOOK_SECRET is unset, because their
 *     route-level HMAC check authenticates nothing without the secret.
 *   - An operator may set ALLOW_INSECURE_OPEN_API=true to restore the legacy
 *     open behavior on a not-yet-provisioned box. This is logged loudly and
 *     is a temporary bridge, not a supported production mode.
 *
 * Production misconfiguration (Cloudflare Access not enabled on the
 * subdomain) returns 401 with a clear error message so the operator knows
 * exactly what to fix.
 */

const MC_API_TOKEN = process.env.MC_API_TOKEN;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
/**
 * Cloudflare Access enforcement (DATA-10) — OPT-IN (default OFF on ALL boxes).
 *
 * v4.72.0 (board-blank fix). v4.71.0 made this DEFAULT-ON in production so the
 * same-origin passthrough below could trust a VERIFIED CF-Access assertion. But
 * default-ON hard-401s EVERY non-health route — the board page shell AND every
 * /api read it makes — on any box the operator did NOT front with Cloudflare
 * Access, i.e. a plain Cloudflare Tunnel box where the CF edge never injects
 * `cf-access-jwt-assertion`. The fleet does not guarantee CF Access on every one
 * of the ~32 client subdomains (§7 #2: the app cannot verify the edge from
 * inside), so default-ON blanked the Command Center board on those boxes.
 *
 * We restore v4.69.1's opt-in default: enforcement is ON only when an operator
 * who genuinely runs CF Access sets REQUIRE_CF_ACCESS=true (which also closes the
 * same-origin READ residual at the edge for every route). This does NOT weaken
 * external-API security: EXTERNAL /api/* access is always gated by the
 * MC_API_TOKEN bearer (Gate B) and the WEBHOOK_SECRET HMAC (Gate A) below,
 * regardless of REQUIRE_CF_ACCESS. The board renders via the same-origin
 * passthrough, which never needed the CF assertion to serve the board's OWN data.
 */
const REQUIRE_CF_ACCESS = process.env.REQUIRE_CF_ACCESS === 'true';
const DEMO_MODE = process.env.DEMO_MODE === 'true';

/**
 * Escape hatch for fail-closed auth (G15-AUTH-HARDEN).
 *
 * The legacy behavior silently allowed ALL external /api/* traffic when
 * MC_API_TOKEN was unset, and skipped webhook HMAC when WEBHOOK_SECRET was
 * unset. A client box missing both env vars plus any Cloudflare Access
 * misconfiguration = a fully open ingest/completion surface. We now fail
 * CLOSED by default: missing secrets reject external callers with a clear
 * 503 misconfiguration error.
 *
 * To avoid locking out a box that genuinely still relies on the old open
 * default, an operator may set ALLOW_INSECURE_OPEN_API=true to restore the
 * legacy open behavior. This is logged loudly at startup and is NOT
 * recommended — it exists only as a documented, reversible bridge.
 *
 * INGEST-05 — NEUTERED IN PRODUCTION. The escape hatch was previously honored
 * regardless of NODE_ENV: the documented posture was "production never sets
 * it," but nothing in code enforced that, so a stray/inherited/mis-scoped
 * ALLOW_INSECURE_OPEN_API=true reaching a production box (bad env template,
 * copy-pasted CI/test env, compromised env store) would silently disable both
 * the MC_API_TOKEN bearer gate and the WEBHOOK_SECRET HMAC gate in prod — the
 * exact open-ingest/open-completion hole DATA-09/DATA-10 close. The flag is
 * now hard-gated on NODE_ENV !== 'production' at this single source of truth,
 * so every downstream check below (which already reads this constant) is
 * neutered in prod even if the operator/deploy env sets the var. Test/dev
 * runs are unaffected: the e2e (tests/e2e/duck-test.ts) and smoke-test
 * (scripts/smoke-test-converge-and-dept.ts) harnesses that rely on this
 * bridge run with NODE_ENV 'test' / unset, never 'production'.
 */
const ALLOW_INSECURE_OPEN_API =
  process.env.NODE_ENV !== 'production' && process.env.ALLOW_INSECURE_OPEN_API === 'true';

/**
 * Routes that accept EXTERNAL (non-Cloudflare-Access) webhook callers and
 * authenticate purely via HMAC-SHA256 over WEBHOOK_SECRET. If the secret is
 * absent the route-level HMAC check authenticates nothing, so these routes
 * must be refused at the gate unless the operator has opted into open mode.
 */
const WEBHOOK_SECRET_ROUTES = [
  '/api/tasks/ingest',
  '/api/webhooks/agent-completion',
  // DATA-09: auto-route + task-created mutate routing/dispatch and previously
  // had NO route-level auth. They now self-authenticate with the same Bearer
  // (middleware) + HMAC-over-WEBHOOK_SECRET (route) scheme as agent-completion,
  // so they join the fail-closed family: a box without WEBHOOK_SECRET refuses
  // them at the gate (503) instead of leaving an open write surface.
  '/api/webhooks/auto-route',
  '/api/webhooks/task-created',
  // FIX 5 (presentation rev2 phase A): stage-timings ingest writes engine
  // telemetry rows into the CC DB — same authenticated-write family, so a box
  // without WEBHOOK_SECRET refuses it at the gate (503) instead of leaving an
  // open write surface. The route re-checks HMAC redundantly, like ingest.
  '/api/presentations/stage-timings',
];

/**
 * Same family as WEBHOOK_SECRET_ROUTES, but for routes with a dynamic `[id]`
 * segment in the middle of the path (e.g. `/api/tasks/{id}/status`, the
 * Skill-6 status-transition consumer route). `matchesRoute`'s prefix match
 * can't express "one dynamic segment then a fixed suffix", so those routes
 * get a regex matcher instead. Keep in sync with the route's own auth
 * comment (src/app/api/tasks/[id]/status/route.ts) — it self-authenticates
 * with the identical Bearer + HMAC scheme, so it belongs in the same
 * fail-closed family as the static WEBHOOK_SECRET_ROUTES entries.
 */
const WEBHOOK_SECRET_DYNAMIC_ROUTES: RegExp[] = [
  /^\/api\/tasks\/[^/]+\/status$/, // /api/tasks/{id}/status
  /^\/api\/tasks\/[^/]+\/operator-preengine-recovery$/,
];

/**
 * The Anthology participant token page (SPEC 11.3). This is the ONLY public,
 * unauthenticated page surface in the deployment: external co-author
 * participants who have no Cloudflare Access account approve their own gate
 * (title selection, outline approval, chapter approve-or-rewrite) via a scoped
 * token/PIN. It is a SUBTREE match so `/participant`, `/participant/`, and
 * `/participant/<token>` all bypass. Registered in BOTH the early-return bypass
 * below AND `isInterviewGateExempt` so the interview shell-lock 302 can never
 * swallow it (belt-and-suspenders: the early return alone already exempts it,
 * but the shell-lock exemption is kept explicit so a future re-order of the
 * middleware body cannot silently trap participants behind /interview).
 */
const PARTICIPANT_PUBLIC_ROUTE = '/participant';

/**
 * Podcast guest mini app (F24). A guest arrives on a private invitation link
 * and has no Command Center login, so the guest pages and their JSON routes
 * open the same way /participant does. Each page and route proves its own
 * visitor from the scoped /guest session cookie (src/lib/guest/session.ts).
 */
const GUEST_PUBLIC_ROUTE = '/guest';
const GUEST_API_PUBLIC_ROUTE = '/api/guest';

function matchesRoute(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

function isWebhookSecretRoute(pathname: string): boolean {
  return (
    WEBHOOK_SECRET_ROUTES.some((r) => matchesRoute(pathname, r)) ||
    WEBHOOK_SECRET_DYNAMIC_ROUTES.some((r) => r.test(pathname))
  );
}

/**
 * LINK-D (LINK-10 / LINK-2): ONE friendly page for every refusal a BROWSER
 * NAVIGATION can hit, with the three cases a client can actually be in.
 *
 *   1. not finished, no session — re-open / open the link in their message.
 *   2. finished, no session — the interview is done, so the interview link is
 *      useless now; they are told to message their assistant: "send my
 *      dashboard link". This is the case the old page got wrong: it told a
 *      finished client to re-open an interview link the system refuses.
 *   3. signed in with an email this Command Center refused (LINK-2: the
 *      Cloudflare list and the app list drift) — the page names that email and
 *      offers one sign-out button, because that is the only action that fixes it.
 *
 * NO DEAD ENDS: the page never links to `/`, `/interview` or `/owner-login` —
 * each of those refuses the very client reading this page and loops them right
 * back here. The only link it may emit is Cloudflare's own logout, which
 * always works because Cloudflare serves it, not this app.
 *
 * Everything else — anything under /api/, fetches, curl, requests with no
 * Accept header — keeps the machine-readable `{"error": ...}` JSON so clients
 * and the InterviewClient exchange logic never have to parse HTML. Same
 * status, same error code, different envelope; the refusal itself is never
 * weakened (still 403, still fail-closed).
 */
type SignInCase = 'not-finished' | 'finished' | 'signed-in-refused';

const SIGN_OUT_HREF = '/cdn-cgi/access/logout';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The email the BROWSER CLAIMS to be signed in as. Display only — it is never
 * identity: it is honoured only alongside an edge assertion header, must match
 * a strict email shape before it is echoed, and is HTML-escaped. Identity is
 * still decided by resolveTenantContext() alone.
 */
function claimedSignedInEmail(request: NextRequest): string | null {
  if (!request.headers.get('cf-access-jwt-assertion')) return null;
  const raw = (request.headers.get('cf-access-authenticated-user-email') || '').trim();
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(raw) && raw.length <= 254 ? raw : null;
}

async function refusalPageHtml(request: NextRequest, message: string): Promise<string> {
  const email = claimedSignedInEmail(request);
  let kind: SignInCase = 'not-finished';
  if (email) {
    kind = 'signed-in-refused';
  } else {
    // Only a host that HAS a tenant can be "finished": on an unregistered host
    // no completion signal is meaningful, so that keeps the plain case 1.
    let registered = false;
    try { tenantRegistration(requestHost(request)); registered = true; } catch { /* unregistered host */ }
    if (registered && await checkInterviewCompleteViaFallback(request.headers.get('host'))) kind = 'finished';
  }

  const paragraphs: string[] = [];
  let title = 'Let us get you back in';
  if (kind === 'finished') {
    title = 'Your interview is finished';
    paragraphs.push('Your interview is finished. To open your dashboard, message your assistant: send my dashboard link.');
  } else if (kind === 'signed-in-refused') {
    title = 'That sign-in was not recognised';
    paragraphs.push(`You are signed in as <strong>${escapeHtml(email!)}</strong>, but this Command Center does not recognise that email, so it cannot open your dashboard.`);
    paragraphs.push('Sign out below, then sign in with the email address you were invited with. Your interview answers are safe.');
  } else {
    paragraphs.push(message ? escapeHtml(message) : '');
    paragraphs.push('Re-open your private interview link to sign in again and continue where you left off — the same link is in the message we sent you, and it works until your interview is complete, on any device. If that link no longer opens, reply to the message that sent it and ask for a new one.');
  }

  const signOut = kind === 'signed-in-refused'
    ? `<p><a href="${SIGN_OUT_HREF}" style="display:inline-block;padding:.75rem 1.25rem;background:#111;color:#fff;border-radius:.5rem;text-decoration:none">Sign out</a></p>`
    : '';
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${title}</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">` +
    `<h1>${title}</h1>` +
    paragraphs.filter((p) => p.length > 0).map((p) => `<p>${p}</p>`).join('') +
    signOut +
    `</body></html>`
  );
}

async function tenantRefusalResponse(
  request: NextRequest,
  body: { error: string; message: string },
  status = 403,
): Promise<NextResponse> {
  const headers = { 'cache-control': 'private, no-store' };
  if (!isDocumentNavigation(request)) return NextResponse.json(body, { status, headers });
  return new NextResponse(await refusalPageHtml(request, body.message), {
    status,
    headers: { ...headers, 'content-type': 'text/html; charset=utf-8' },
  });
}

/* ── L11 / UL-001 — launch read surface ────────────────────────────────────
 *
 * The launch pages and the two launch read APIs serve plan/progress material
 * addressed by a CLIENT-SUPPLIED launch id. The readers are not tenant-scoped
 * yet (see the tenant-scoped reader contract in lib/auth/tenant-context.ts),
 * so the only safe posture today is:
 *
 *   1. a VERIFIED tenant identity is required for every launch page and API
 *      read — resolved here, before any route handler or page component runs;
 *   2. on a SHARED installation (more than one registered tenant identity, or
 *      a client-kind proxy host) launch rendering is DISABLED until the
 *      reader proves per-record ownership. A guessed id then cannot expose
 *      another tenant's list, detail page, server-component payload or API
 *      body, because the request is refused before the read.
 *
 * A single-tenant installation keeps working unchanged: there is exactly one
 * tenant, so an unattributed launch record is the box's own.
 */
const LAUNCH_PAGE_ROUTE = '/launch';
const LAUNCH_API_ROUTES = ['/api/launch-runs', '/api/launch-abilities'];

/**
 * POST /api/launch-runs/ingest — the launch PRODUCER WRITE, not a launch read.
 *
 * The launch gate below is a READ gate: it proves a tenant identity with
 * resolveLaunchAccess() and refuses launch RENDERING on a shared installation.
 * The producer ingest has no read material at all (the route exports POST only)
 * and authenticates itself with a per-client Bearer token in the handler. When
 * the READ gate matched it as a launch surface it answered 403
 * `launch_tenant_required` to every legitimate producer, so the documented
 * ingest auth (src/app/api/launch-runs/ingest/route.ts, src/lib/
 * launch-transport.ts) was unreachable — measured 2026-10-22 across all caller
 * classes. Same shape as the self-authenticating exemptions at
 * /api/auth/interview-session and /api/social-theme/*.
 *
 * This is a path decision, not a grant: it never weakens the read gate
 * (reads under /api/launch-runs and /api/launch-abilities still resolve a
 * verified tenant identity), and demo mode below still refuses the write.
 */
export const LAUNCH_INGEST_ROUTE = '/api/launch-runs/ingest';

function isLaunchSurface(pathname: string): boolean {
  if (pathname === LAUNCH_INGEST_ROUTE) return false;
  return (
    matchesRoute(pathname, LAUNCH_PAGE_ROUTE) ||
    LAUNCH_API_ROUTES.some((route) => matchesRoute(pathname, route))
  );
}

/**
 * Launch refusal: 403 + no-store, machine-readable JSON for API/fetch callers,
 * a plain HTML page for browser navigations. Neither envelope echoes the
 * requested launch id, a launch name, a tenant id or any record material —
 * the refusal must not become the leak it prevents.
 */
function launchRefusal(request: NextRequest, code: string, message: string): NextResponse {
  const headers = { 'cache-control': 'private, no-store' };
  if (!isDocumentNavigation(request)) return NextResponse.json({ error: code }, { status: 403, headers });
  const safe = message.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return new NextResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Launch data unavailable</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">` +
    `<h1>Launch data unavailable</h1><p>${safe}</p></body></html>`,
    { status: 403, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } },
  );
}

/** True only for a real document navigation: non-API path + client asks for HTML. */
function isDocumentNavigation(request: NextRequest): boolean {
  if (request.nextUrl.pathname.startsWith('/api/')) return false;
  const accept = request.headers.get('accept') || '';
  return accept.includes('text/html');
}

/**
 * Routes exempt from the interview-mode shell lock (P0-5 / WG-9). While the
 * interview is incomplete the middleware 302s every OTHER page route to
 * /interview, so the client only ever sees the interview until closeout.
 * Exempt:
 *   • /interview(/*)            — the lock target itself (no redirect loop)
 *   • /onboarding(/*)           — resume redirect (P0-7) + /onboarding/building
 *   • /settings(/*)             — MR-17: admin rescue surface (env, build state)
 *   • /api/*                    — never lock an API route (also returned earlier)
 *   • /_next/*                  — framework internals + RSC/data payloads
 *   • asset-like requests       — anything whose last path segment has a dot
 *                                 (favicon.ico, robots.txt, *.svg, manifest.json…)
 */
function isInterviewGateExempt(pathname: string): boolean {
  if (pathname === '/interview' || pathname.startsWith('/interview/')) return true;
  if (pathname === '/onboarding' || pathname.startsWith('/onboarding/')) return true;
  // AI Workforce standard-first (Option L1): the READ-ONLY company preview —
  // the day-one surface showing the prebuilt standard foundation while the
  // interview is still incomplete. This is ADDITIVE: the lock itself is not
  // loosened (WG-9 / OQ-1 ratified), /preview just joins the exemption list
  // alongside /interview + /onboarding. The route is a pure server-rendered
  // read of departments.json + workspaces rows with zero mutation affordances.
  if (pathname === '/preview' || pathname.startsWith('/preview/')) return true;
  // MR-17: /settings must always be reachable — a corrupted build-state file or
  // rotated signing key that traps the dashboard behind /interview would also
  // lock the operator out of /settings, which is the one place they could fix
  // configuration (env vars, build state, provisioning).
  if (pathname === '/settings' || pathname.startsWith('/settings/')) return true;
  // R-28: /readiness is the CLIENT's own setup checklist — the same missing[]
  // the operator handshake derives, over the caller's own tenant (its API route
  // self-authenticates via resolveTenantContext and /api/* is already exempt).
  // Read-only with zero mutation affordances: the interview lock itself is not
  // loosened, /readiness only joins the exemption list.
  if (pathname === '/readiness' || pathname.startsWith('/readiness/')) return true;
  // F27 social-theme mini app: the client's weekly planner surface is
  // reachable on its own invitation/session terms (purpose-bound cookie),
  // exactly like /interview — the operator's AI-Workforce completion state
  // must not gate a CLIENT's private mini app.
  if (pathname === '/social-theme' || pathname.startsWith('/social-theme/')) return true;
  // The Anthology participant token page is a public, self-authenticating
  // surface for external co-authors (SPEC 11.3) — it must never be redirected
  // to the operator interview shell.
  if (matchesRoute(pathname, PARTICIPANT_PUBLIC_ROUTE)) return true;
  // Podcast guest mini app: private-link pages for guests with no Command
  // Center login; the shell lock must never swallow a guest page.
  if (matchesRoute(pathname, GUEST_PUBLIC_ROUTE)) return true;
  if (matchesRoute(pathname, GUEST_API_PUBLIC_ROUTE)) return true;
  if (pathname.startsWith('/api/')) return true;
  if (pathname.startsWith('/_next/')) return true;
  const last = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (last.includes('.')) return true;
  return false;
}

if (DEMO_MODE) {
  console.log('[DEMO] Running in demo mode, all write operations are blocked');
} else {
  // INGEST-05: flag it loudly when the raw env var is set but NODE_ENV=production
  // neutered it, so an operator debugging "why is ALLOW_INSECURE_OPEN_API=true not
  // working" gets a direct answer instead of silently-still-fail-closed confusion.
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_INSECURE_OPEN_API === 'true') {
    console.error('[SECURITY] ALLOW_INSECURE_OPEN_API=true is set but NEUTERED in production (INGEST-05) — this escape hatch only works outside production. Fail-closed auth (MC_API_TOKEN / WEBHOOK_SECRET) remains fully enforced. Remove this var from the production env; it is a test/dev-only bridge.');
  }
  // MC_API_TOKEN — external /api/* bearer auth.
  if (!MC_API_TOKEN) {
    if (ALLOW_INSECURE_OPEN_API) {
      console.warn('[SECURITY WARNING] MC_API_TOKEN not set AND ALLOW_INSECURE_OPEN_API=true — external /api/* auth is DISABLED. Provision MC_API_TOKEN and remove ALLOW_INSECURE_OPEN_API.');
    } else {
      console.error('[SECURITY ERROR] MC_API_TOKEN not set — external /api/* callers will be REJECTED (fail-closed). Set MC_API_TOKEN in production, or set ALLOW_INSECURE_OPEN_API=true to restore the legacy open behavior (NOT recommended).');
    }
  }
  // WEBHOOK_SECRET — ingest + agent-completion HMAC.
  if (!WEBHOOK_SECRET) {
    if (ALLOW_INSECURE_OPEN_API) {
      console.warn('[SECURITY WARNING] WEBHOOK_SECRET not set AND ALLOW_INSECURE_OPEN_API=true — ingest/agent-completion webhook HMAC is DISABLED.');
    } else {
      console.error('[SECURITY ERROR] WEBHOOK_SECRET not set — ingest + agent-completion webhooks will be REJECTED (fail-closed). Set WEBHOOK_SECRET in production, or set ALLOW_INSECURE_OPEN_API=true to restore the legacy open behavior (NOT recommended).');
    }
  }
  if (!REQUIRE_CF_ACCESS) {
    // v4.72.0: OFF is the documented default (opt-in). The board renders via the
    // same-origin passthrough; EXTERNAL /api/* still requires the MC_API_TOKEN
    // bearer and ingest still requires the WEBHOOK_SECRET HMAC. Set
    // REQUIRE_CF_ACCESS=true only on boxes actually fronted by Cloudflare Access.
    console.warn('[SECURITY] Cloudflare Access enforcement is OFF (opt-in default). External /api/* remains bearer-gated (MC_API_TOKEN) and ingest remains HMAC-gated (WEBHOOK_SECRET). Set REQUIRE_CF_ACCESS=true only on a box actually fronted by Cloudflare Access.');
  }
}

function isSameOriginRequest(request: NextRequest): boolean {
  const host = request.headers.get('host');
  if (!host) return false;

  const origin = request.headers.get('origin');
  const referer = request.headers.get('referer');

  if (!origin && !referer) return false;

  if (origin) {
    try {
      if (new URL(origin).host === host) return true;
    } catch {
      // ignore invalid origin
    }
  }

  if (referer) {
    try {
      if (new URL(referer).host === host) return true;
    } catch {
      // ignore invalid referer
    }
  }

  return false;
}

/**
 * Every rejection this middleware emits, telemetry included (FLEET-FIX 2.3 /
 * AUD-71).
 *
 * `signal` — NOT the status code — decides whether a rejection counts as a
 * credential failure. That distinction is load-bearing: the Cloudflare-Access-
 * not-active response below is a MISCONFIGURATION that happens to carry the
 * default 401 status, so a guard written as `if (status === 401)` folds an
 * operator's config fault into the "callers rejected for bad credentials"
 * counter and makes the number lie. Only `missing-header` and `token-mismatch`
 * are credential failures (`isCredentialFailure()`).
 *
 * Delivery: this file runs in the EDGE runtime. It cannot hold a counter the
 * Node health route can read — module state does not cross that boundary. So a
 * credential failure is REWRITTEN to the Node-runtime sink route
 * (`AUTH_REJECTED_PATH`), which increments the authoritative counter, emits the
 * structured log line, and returns the identical `401 {"error":"Unauthorized"}`.
 * A middleware-initiated rewrite is dispatched in-process and does not re-enter
 * middleware. `unauthorized-401-contract.ts` documents the whole boundary.
 *
 * Fallback: Next dispatches a rewrite only for methods the sink route exports
 * (REWRITABLE_METHODS). An exotic verb is answered here directly — same 401,
 * same body, still logged — but with `count: null`, because no counter is
 * reachable from this runtime. Uncounted, never mis-counted.
 */
async function unauthorized(
  request: NextRequest,
  message: string,
  signal: AuthRejectionSignal,
  status = 401
): Promise<NextResponse> {
  if (!isCredentialFailure(signal)) {
    // Misconfiguration (cf-access-misconfigured / mc-api-token-unset /
    // webhook-secret-unset). Never counted, never rewritten. A browser
    // navigation to a PAGE still gets the one friendly LINK-D page (same
    // status) instead of a bare JSON blob the client cannot act on; an /api/
    // caller keeps the machine-readable body unchanged.
    return tenantRefusalResponse(request, { error: message, message }, status);
  }

  const event: Unauthorized401Event = {
    pathname: request.nextUrl.pathname,
    method: request.method,
    reason: signal,
    ua: sanitizeHeaderValue(request.headers.get('user-agent')),
    ts: new Date().toISOString(),
  };

  if (REWRITABLE_METHODS.includes(request.method.toUpperCase())) {
    const url = request.nextUrl.clone();
    url.pathname = AUTH_REJECTED_PATH;
    url.search = '';

    // Build the destination's request headers from the caller's, then OVERWRITE
    // every internal field — a client cannot smuggle its own x-cc-auth-reject-*
    // values through (it also cannot reach the route directly; see the 404 guard
    // in middleware()).
    const headers = new Headers(request.headers);
    headers.set(AUTH_REJECT_HEADERS.reason, event.reason);
    headers.set(AUTH_REJECT_HEADERS.pathname, event.pathname);
    headers.set(AUTH_REJECT_HEADERS.method, event.method);
    if (event.ua) headers.set(AUTH_REJECT_HEADERS.ua, event.ua);
    else headers.delete(AUTH_REJECT_HEADERS.ua);

    return NextResponse.rewrite(url, { request: { headers } });
  }

  logUnauthorized401(event, null, 'middleware-direct');
  return NextResponse.json({ error: message }, { status });
}

/**
 * CSF-002: re-mint CSRF ONLY for authentic-but-expired tokens.
 *
 * WHY: re-minting requires presenting a genuinely signed token that lapsed, so
 * an attacker gains nothing they did not already get from an unauthenticated
 * page-load mint. Re-minting for forged/absent tokens would hand a free token
 * to any direct-to-origin caller. FORGED, ABSENT, or WRONG-ROLE tokens return
 * the plain 401 with NO cookie — narrow mint surface.
 */
async function unauthorizedWithCsrfSelfHeal(
  request: NextRequest,
  csrfToken: string | undefined,
): Promise<NextResponse> {
  const rejection = await unauthorized(request, 'Unauthorized', 'missing-csrf-token');
  if (await isExpiredAuthenticCsrfToken(csrfToken)) {
    try {
      const { value, maxAge } = await signCsrfToken();
      rejection.cookies.set(CSRF_COOKIE_NAME, value, {
        ...CSRF_COOKIE_ATTRIBUTES,
        maxAge,
      });
    } catch {
      // Dev-secret hard-lock: keep the plain 401 (fail-safe).
    }
  }
  return rejection;
}

/**
 * Constant-time string comparison (DATA-11).
 *
 * `===` on a secret short-circuits on the first differing byte, leaking
 * length/prefix information through response timing. Used for every comparison
 * against MC_API_TOKEN — including the `/api/events/stream` query-param token,
 * which is the highest-exposure surface because the token travels in the URL
 * (and thus into access logs / Referer). This runs in the Edge runtime, where
 * node:crypto's timingSafeEqual is unavailable, so we fold over the max length
 * (never early-returning on a length mismatch) using the Web-standard
 * TextEncoder.
 */
function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  // The dedicated pilot has no shared dashboard, interview or other service endpoints.
  if (process.env.AD_TO_TEXT_ISOLATED_HOST === '1') {
    const closed = () => new NextResponse(null, {status: 404, headers: {'cache-control': 'private, no-store'}});
    const read = request.method === 'GET' || request.method === 'HEAD';
    const host = request.headers.get('host');
    // Pre-activation staging is the one owner-session write allowed before AD_TO_TEXT_ENABLED=1.
    // Exact path + POST stage / DELETE audited abandon only; the route handler itself requires a verified owner session + CSRF.
    const preactivationStage = (request.method === 'POST' || request.method === 'DELETE') && pathname === '/api/ad-to-text/stage';
    if (read && pathname === '/api/health' && host === '127.0.0.1:' + process.env.PORT) return NextResponse.next();
    if (process.env.AD_TO_TEXT_PILOT_ONLY !== '1' || (process.env.AD_TO_TEXT_ENABLED !== '1' && !preactivationStage) ||
        !host || 'https://' + host !== process.env.CC_PUBLIC_URL) return closed();
    if (request.headers.has('authorization')) {
      // The isolated folder operator may request a decision and read a single
      // receipt. There is no bearer route for a decision or a general API.
      const register = request.method === 'POST' && pathname === '/api/approval-requests';
      const receipt = request.method === 'GET' && /^\/api\/(?:approval-requests|launch-approvals)\/[a-f0-9-]{36}$/.test(pathname);
      if ((!register && !receipt) || request.headers.has('origin') || request.headers.has('cookie') ||
          request.headers.has('cf-connecting-ip') || request.headers.has('x-forwarded-for') &&
          !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(request.headers.get('x-forwarded-for') || '')) return closed();
      try {
        const op = await resolveTenantContext(request);
        if (op.kind !== 'self' || op.subject !== 'operator:api' || op.installationId !== process.env.MC_INSTALLATION_ID ||
            op.tenantId !== process.env.MC_TENANT_ID || op.companyId !== process.env.MC_COMPANY_ID) return closed();
        return NextResponse.next();
      } catch { return closed(); }
    }
    const inbox = /^\/approvals(?:\/[a-f0-9-]{36})?$/.test(pathname);
    const decision = inbox && request.method === 'POST' && request.headers.has('next-action') &&
      request.headers.get('origin') === process.env.CC_PUBLIC_URL &&
      await verifyCsrfToken(request.cookies.get(CSRF_COOKIE_NAME)?.value);
    const page = (read && (inbox || ['/', '/tasks/all', '/ad-to-text', '/ad-to-text/board'].includes(pathname))) || decision;
    const probe = request.method === 'GET' && pathname === '/api/ad-to-text/session' && request.nextUrl.searchParams.get('probe') === '1';
    const start = request.method === 'POST' && pathname === '/api/ad-to-text/portal-start';
    const service = request.method === 'POST' && pathname.startsWith('/api/ad-to-text/') &&
      serviceRole(pathname.slice('/api/ad-to-text/'.length));
    if (!(page || probe || start || service || preactivationStage)) return closed();
    if (!service) {
      try {
        const who = await resolveTenantContext(request);
        const allowed = tenantRegistration(who.host).allowedEmails;
        if (who.kind !== 'self' || who.installationId !== process.env.MC_INSTALLATION_ID ||
            who.tenantId !== process.env.MC_TENANT_ID || who.companyId !== process.env.MC_COMPANY_ID ||
            !who.email || allowed?.length !== 1 || allowed[0].toLowerCase() !== who.email.toLowerCase()) return closed();
      } catch { return closed(); }
      if (page) {
        const response = (pathname === '/' || pathname === '/tasks/all') ? NextResponse.redirect(new URL('/ad-to-text/board', process.env.CC_PUBLIC_URL)) : NextResponse.next();
        response.headers.set('Cache-Control', 'private, no-store');
        response.headers.set('Referrer-Policy', 'no-referrer');
        await setCsrfCookieIfMissing(response, request);
        return response;
      }
      if (preactivationStage) return NextResponse.next();
    }
    // API requests still pass through the standard service signature or owner CSRF gates.
  }

  // Cloudflare health checks + liveness/deep probes must bypass everything.
  // NOTE: this is a SUBTREE match (`/api/health`, `/api/health/`,
  // `/api/health/deep`, …) — the CI thin-probe and CF health checks hit
  // `/api/health/deep`, which must stay reachable with no MC_API_TOKEN set.
  if (matchesRoute(pathname, '/api/health')) {
    return NextResponse.next();
  }

  // U010: the middleware's own fallback fetch to /api/interview/gate-status must
  // bypass every auth layer — it is internal-only, reads only two booleans from
  // the canonical build-state, and must never be gated by MC_API_TOKEN or CF
  // Access (the fetch originates from the same-process Edge middleware, which
  // sets no Origin/Referer, so the same-origin passthrough would miss it).
  // Matched BEFORE the API auth layer so the fallback always reaches its target.
  if (matchesRoute(pathname, '/api/interview/gate-status')) {
    return NextResponse.next();
  }

  // AUD-71: /api/internal/auth-rejected is this middleware's OWN rewrite target
  // — the Node-runtime sink that owns the 401 counter. It is INTERNAL-ONLY. A
  // direct inbound request must never reach the handler, or an outside caller
  // could inflate the counter and forge the per-reason breakdown by hand-setting
  // the x-cc-auth-reject-* headers. Next does NOT re-run middleware on a
  // middleware-initiated rewrite, so this 404 cannot swallow the internal
  // dispatch (proved end-to-end by tests/e2e/prove-401-telemetry.e2e.mjs, which
  // asserts a rejected caller still receives 401 — not 404 — from a real build).
  if (pathname === AUTH_REJECTED_PATH) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }

  // Anthology participant token page (SPEC 11.3) — the ONE public,
  // self-authenticating page surface. Bypasses every auth layer exactly the
  // way `/api/health` does: the page verifies the visitor's scoped token/PIN
  // itself (engine gate_engine.py, HMAC under ANTHOLOGY_GATE_TOKEN_SECRET) and
  // refuses foreign/expired/replayed access, so no CF Access / MC_API_TOKEN /
  // interview-shell gate applies. SUBTREE match (see PARTICIPANT_PUBLIC_ROUTE).
  if (matchesRoute(pathname, PARTICIPANT_PUBLIC_ROUTE)) {
    return NextResponse.next();
  }

  // Podcast guest mini app (F24) — the private invitation pages and their JSON
  // routes, treated the same way as /participant above: the guest has no CF
  // Access login and no MC_API_TOKEN, and every guest page and route verifies
  // its own scoped /guest session cookie (src/lib/guest/session.ts). Guest
  // pages send no referrer to anywhere (F24 step 4).
  if (matchesRoute(pathname, GUEST_PUBLIC_ROUTE) || matchesRoute(pathname, GUEST_API_PUBLIC_ROUTE)) {
    const guestResponse = NextResponse.next();
    guestResponse.headers.set('Referrer-Policy', 'no-referrer');
    return guestResponse;
  }

  // L11 / UL-001 — launch reads are tenant-bound BEFORE any handler or page
  // component runs. resolveLaunchAccess() proves identity cryptographically
  // (signed session cookie / verified Access JWT / operator bearer) and never
  // trusts a client-supplied id. A shared installation refuses launch
  // rendering outright until its readers enforce per-record ownership; a
  // single-tenant installation proceeds to the normal gates below. This block
  // runs BEFORE demo mode on purpose: demo mode must not become a public
  // launch-data surface.
  if (isLaunchSurface(pathname)) {
    let launchScope: Awaited<ReturnType<typeof resolveLaunchAccess>> | null = null;
    try {
      launchScope = await resolveLaunchAccess(request);
    } catch {
      return launchRefusal(
        request,
        'launch_tenant_required',
        'Please sign in with the email address you were invited with to see this page. If it still does not work, let your support contact know.',
      );
    }
    if (launchScope.sharedHost) {
      return launchRefusal(
        request,
        'launch_tenant_unscoped',
        'Launch data is not tenant-scoped on this shared installation yet, so it is not shown here. Open the installation that owns the launch.',
      );
    }
  }

  // Demo mode, read-only public deployment.
  if (DEMO_MODE) {
    if (pathname.startsWith('/api/')) {
      const method = request.method.toUpperCase();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        return NextResponse.json(
          { error: 'Demo mode, this is a read-only instance.' },
          { status: 403 }
        );
      }
    }
    const response = NextResponse.next();
    response.headers.set('X-Demo-Mode', 'true');
    return response;
  }

  // The invitation bootstrap shell has no tenant data; its APIs authenticate separately.
  // This permits first-party enrollment even when Access enforcement is enabled.
  if (pathname === '/interview' && (request.method === 'GET' || request.method === 'HEAD')) {
    try { tenantRegistration(requestHost(request)); }
    catch { return tenantRefusalResponse(request, { error: 'unregistered_hostname', message: 'This link is not valid for this address. Re-open the private interview link you were sent.' }); }
    const response=NextResponse.next();
    await setCsrfCookieIfMissing(response,request);
    return response;
  }

  // These routes verify narrow signed, expiry-bound capabilities themselves.
  // Item 11 precision: this exemption means NO Cloudflare Access identity is
  // re-proven in-route for enrollment redemption — the route authenticates the
  // signed enrollment grant (bearer capability) produced at issuance. The host's
  // registered Access triple is the PROVISIONING PREREQUISITE that anchors that
  // grant, and the full-host edge application supplies the owner login where one
  // is enforced; neither is an in-route check here.
  if (pathname === '/api/auth/interview-session' || pathname === '/api/interview/remote') return NextResponse.next();

  // A04 (SPEC S7 line 277): the completed-company owner entry. The data-free
  // /owner-login landing (GET/HEAD only — no company data before auth, so no
  // read or write method may ride this exemption) and the self-authenticating
  // redemption POST /api/auth/owner-session reach their own handlers BEFORE
  // generic Access/session/bearer enforcement and the tenant-board rewrite
  // below. Both still require a registered direct self-kind installation —
  // the route refuses foreign/expired/replayed tickets itself — and no other
  // owner-session verb is exempt: GET/PATCH/DELETE still require a verified
  // existing browser identity at the handler (checked here by the apiTenant
  // passthrough logic rather than by exemption), no wildcard auth bypass, no
  // anonymous HQ data, no change to the configured edge Access policy. The
  // landing mints the signed anti-forgery (mc_csrf_token) cookie the POST
  // presents; the POST itself is read by the route, not this cookie mint.
  // Matches the narrowly self-authenticating interview-session pattern above,
  // never the tenant passthrough at :575. Node-only owner-login module is
  // never imported here — the exemption is a path decision, not a grant check.
  if (pathname === '/owner-login' || pathname === '/api/auth/owner-session') {
    // Method scope is the exemption: ONLY the data-free landing read and the
    // self-authenticating redemption ride it. Non-exempt owner-session verbs
    // (GET/PATCH/DELETE) fall through to the standard Access/session gate and
    // then to the route's own identity check (owner_session_missing).
    const ownerLoginExempt =
      (pathname === '/owner-login' && (request.method === 'GET' || request.method === 'HEAD')) ||
      (pathname === '/api/auth/owner-session' && request.method === 'POST');
    if (!ownerLoginExempt && pathname === '/owner-login') {
      return NextResponse.json({ error: 'owner_login_method_refused' }, { status: 403, headers: { 'cache-control': 'private, no-store' } });
    }
    if (ownerLoginExempt) {
      try {
        const registration = tenantRegistration(requestHost(request));
        if (registration.kind !== 'self') {
          return NextResponse.json({ error: 'hq_direct_origin_required' }, { status: 403, headers: { 'cache-control': 'private, no-store' } });
        }
      } catch {
        return tenantRefusalResponse(request, { error: 'unregistered_hostname', message: 'This sign-in link is not valid for this address. Ask your support contact for a new private link.' });
      }
      const response = NextResponse.next();
      if (pathname === '/owner-login') await setCsrfCookieIfMissing(response, request);
      return response;
    }
    // /api/auth/owner-session GET/PATCH/DELETE: continue below (CF Access +
    // tenant identity), so the route's own handler can return owner_session_missing
    // or the authenticated 200 response.
  }
  // F27 social-theme mini app: every route under /api/social-theme/* verifies
  // its own narrow, expiry-bound capability itself — the social-theme session
  // cookie (HMAC grant bound to session+company+cycle, purpose
  // 'social-theme-session') or operator/service bearer on the two operator
  // surfaces. The tenant passthrough below cannot resolve these callers (a
  // mini-app browser deliberately holds NO mc_tenant_session), so exempting
  // them here is the same shape as the interview-session line above — the
  // route-level authz is the only gate. Mutating routes additionally enforce
  // same-origin + the signed CSRF cookie in their own handlers.
  if (pathname === '/api/social-theme' || pathname.startsWith('/api/social-theme/')) return NextResponse.next();

  // Only the exact service POSTs have a separate credential. The handler
  // verifies role, signed envelope, current installation and nonce before DB work.
  const prefix = '/api/ad-to-text/';
  if (request.method === 'POST' && pathname.startsWith(prefix) && serviceRole(pathname.slice(prefix.length))) {
    // Cloudflare Access attaches CF_Authorization to service-token requests; it is not an auth credential here.
    // Allow only that exact cookie name; the HMAC signature below remains mandatory.
    if (process.env.AD_TO_TEXT_ENABLED !== '1' || !request.headers.has('x-ats-signature') ||
        !serviceCookieAllowed(request.headers.get('cookie')) || request.headers.has('authorization') || request.headers.has('origin')) {
      return NextResponse.json({error:'service_identity_required'}, {status:403});
    }
    try {
      const registration = tenantRegistration(requestHost(request));
      if (registration.kind === 'self' && registration.installationId === process.env.MC_INSTALLATION_ID)
        return NextResponse.next();
    } catch { /* refuse unregistered hosts */ }
    return NextResponse.json({error:'installation_mismatch'}, {status:403});
  }

  // Layer 1: Cloudflare Access.
  // When REQUIRE_CF_ACCESS is on, every non-health route must carry the CF
  // Access headers. Cloudflare populates these on its edge. Absence means
  // either the request bypassed Cloudflare or Access is not configured on
  // the subdomain.
  const cfJwt = request.headers.get('cf-access-jwt-assertion');
  const cfEmail = request.headers.get('cf-access-authenticated-user-email');
  // Only a request that SHOULD have come through the Access edge counts as
  // evidence of a bypass: not a bearer-authenticated agent call and not a
  // loopback probe (both legitimately arrive with no Access header).
  if (cfJwt) {
    recordCfAccessSeen(cfEmail, true);
  } else if (!request.headers.get('authorization') && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(request.headers.get('host') || '')) {
    recordCfAccessSeen(null, false);
  }

  if (REQUIRE_CF_ACCESS) {
    try { await resolveTenantContext(request); }
    catch { return await unauthorized(request, 'A verified tenant identity is required', 'cf-access-misconfigured', 403); }
  }

  // Layer 2: MC_API_TOKEN for /api/* external callers.
  if (pathname.startsWith('/api/')) {
    // Gate A — webhook routes require WEBHOOK_SECRET to exist at all. Without
    // it the route-level HMAC check authenticates nothing, so the route is an
    // open write surface. Fail closed (503) unless explicitly overridden.
    if (
      !WEBHOOK_SECRET &&
      !ALLOW_INSECURE_OPEN_API &&
      isWebhookSecretRoute(pathname)
    ) {
      return await unauthorized(
        request,
        'This deployment is misconfigured: WEBHOOK_SECRET is not set, so webhook authentication is disabled. Set WEBHOOK_SECRET (or ALLOW_INSECURE_OPEN_API=true to override). Contact the operator.',
        'webhook-secret-unset',
        503
      );
    }

    // All browser identities are tenant-bound, even when Origin/Referer is absent.
    let apiTenant: Awaited<ReturnType<typeof resolveTenantContext>> | null = null;
    try { apiTenant = await resolveTenantContext(request); } catch { /* legacy signed producer gates below still apply */ }
    // A04 (SPEC S7 line 269): direct-host HQ refusal BEFORE generic resolution.
    // A shared client-kind host must never fall through to the tenant-board
    // rewrite below: /api/hq/* and the owner entry require a direct `kind:'self'`
    // registration with a matching installation — a shared client-host request
    // gets 403 hq_direct_origin_required here, before any rewrite, before the
    // producer dual-auth gate below, with no private data attached. The
    // producer POST /api/hq/activity keeps its own dual-auth (bearer + HMAC)
    // at the route + gate B below; this block only refuses client-kind hosts,
    // never waives auth. `matchesRoute` subtree, not exact: /api/hq alone and
    // every descendant.
    if (matchesRoute(pathname, '/api/hq') || pathname === '/api/auth/owner-session') {
      try {
        const reg = tenantRegistration(apiTenant?.host ?? requestHost(request));
        if (reg.kind === 'client') {
          return NextResponse.json({ error: 'hq_direct_origin_required' }, { status: 403, headers: { 'cache-control': 'private, no-store' } });
        }
      } catch {
        return tenantRefusalResponse(request, { error: 'unregistered_hostname', message: 'This sign-in link is not valid for this address. Ask your support contact for a new private link.' });
      }
    }
    if (apiTenant?.kind === 'client' && !pathname.startsWith('/api/interview/') && !pathname.startsWith('/api/auth/') && !pathname.startsWith('/api/tenant-board/')) {
      if (!isReadOnlyMethod(request.method) && apiTenant.subject !== 'operator:api' && !await verifyCsrfToken(request.cookies.get(CSRF_COOKIE_NAME)?.value)) {
        return unauthorizedWithCsrfSelfHeal(request, request.cookies.get(CSRF_COOKIE_NAME)?.value);
      }
      const remote = request.nextUrl.clone();
      remote.pathname = '/api/tenant-board/' + pathname.slice('/api/'.length);
      return NextResponse.rewrite(remote);
    }
    const expectedInstallation = request.headers.get('x-expected-installation-id');
    if (expectedInstallation && (!apiTenant || apiTenant.kind !== 'self' || expectedInstallation !== apiTenant.installationId || expectedInstallation !== process.env.MC_INSTALLATION_ID)) {
      return NextResponse.json({error:'installation_mismatch'}, {status:403});
    }
    const authenticatedNext = () => {
      const response = NextResponse.next();
      if (apiTenant && process.env.MC_INSTALLATION_ID === apiTenant.installationId) response.headers.set('x-installation-id', apiTenant.installationId);
      return response;
    };

    // Same-origin passthrough — the board rendering its OWN data (v4.72.0).
    //
    // The Command Center page and every /api read it makes (src/app/page.tsx, the
    // ceo-board, WorkspaceDashboard, …) are served through the SAME tunnel/origin
    // and carry NO bearer token — MC_API_TOKEN is a server-only secret, never
    // exposed to the browser. So a same-origin browser request to a NON-webhook
    // /api/* route is trusted WITHOUT the bearer (restores v4.69.1 behavior). This
    // is what makes the board load its data on EVERY box — a plain Cloudflare
    // Tunnel as well as a CF-Access-fronted subdomain — instead of 401-ing every
    // read. v4.71.0 additionally required a VERIFIED CF-Access assertion here
    // (`cfJwt && cfEmail && …`), which no plain-tunnel box has, so the board
    // blanked (0 tasks / "HTTP 401"). We drop that extra requirement.
    //
    // Scope — do NOT re-open what the train closed. Webhook/ingest routes are
    // EXCLUDED from this passthrough: /api/tasks/ingest, /api/webhooks/*, and
    // /api/tasks/{id}/status are the EXTERNAL write/ingest surface (DATA-09/10/11)
    // and must ALWAYS present the MC_API_TOKEN bearer here (plus their route-level
    // HMAC over WEBHOOK_SECRET), even from a same-origin caller — so a forged
    // same-origin Origin/Referer can never reach them without auth.
    //
    // U052: RESIDUAL (measured 2026-07-26; counts re-derived 2026-09-08: 114
    // mutating routes, 6 webhook-protected, 108 non-webhook). Origin/Referer are
    // client-settable, so a non-browser caller reaching the origin directly can
    // forge a same-origin header to reach ANY /api/* route not in
    // isWebhookSecretRoute — 108 mutating routes plus every read route. The 42
    // routes in BEARER_REQUIRED_WRITE_ROUTES (39 patterns; routes the interface
    // never calls) are now gated below; the 66 routes the interface DOES call
    // cannot be closed here and are documented in docs/SECURITY-RESIDUALS.md.
    // An operator who fronts the box with Cloudflare Access
    // (REQUIRE_CF_ACCESS=true) closes even this residual at the edge for
    // every route.
    //
    // U052: the passthrough trusts client-settable Origin/Referer (see
    // isSameOriginRequest). A forged header therefore reaches any /api/* route not
    // in isWebhookSecretRoute — 108 mutating routes (measured 2026-07-26, counts
    // re-derived 2026-09-08). Routes the interface itself never calls have no
    // legitimate tokenless caller, so they fall through to the bearer check below
    // instead of being waved past. The 66 routes the interface DOES call cannot
    // be closed here; see docs/SECURITY-RESIDUALS.md.
    //
    // MR-23: ALL mutating same-origin API calls now require a signed CSRF cookie
    // (mc_csrf_token, httpOnly + SameSite=Strict). Read-only methods (GET/HEAD/
    // OPTIONS) are exempt — the board must still render its data on every box.
    if (
      !isWebhookSecretRoute(pathname) &&
      !requiresBearerForWrite(pathname, request.method) &&
      (isSameOriginRequest(request) || (apiTenant !== null && apiTenant.subject !== 'operator:api'))
    ) {
      if (!apiTenant) return await unauthorized(request, 'A verified tenant identity is required', 'token-mismatch', 403);
      // MR-23: mutating methods require the signed CSRF cookie. This closes the
      // CROSS-SITE forgery vector (SameSite=Strict means a foreign site's request
      // never carries the cookie) and the unsigned-double-submit forgery vector
      // (the value is HMAC-signed, so a third party cannot mint one). It does NOT
      // close the DIRECT-to-origin forgery vector on its own: the cookie is minted
      // on unauthenticated public page loads, so a non-browser caller reaching the
      // origin directly can harvest a valid token and replay it with a forged
      // same-origin header. That residual is closed only by REQUIRE_CF_ACCESS=true
      // (Layer 1 rejects any request lacking the CF-Access edge assertion BEFORE
      // this block runs). See docs/SECURITY-RESIDUALS.md (MR-23).
      if (!isReadOnlyMethod(request.method)) {
        const csrfToken = request.cookies.get(CSRF_COOKIE_NAME)?.value;
        const csrfValid = await verifyCsrfToken(csrfToken);
        if (!csrfValid) {
          return unauthorizedWithCsrfSelfHeal(request, csrfToken);
        }
      }
      const passthrough = authenticatedNext();
      // Identity mirror (ISR-001): carry ONLY the cryptographically verified
      // tenant subject/email from resolveTenantContext — never the raw
      // Cf-Access-Authenticated-User-Email header, which is attacker-controlled
      // when the edge assertion is absent or unverified.
      if (apiTenant?.email) passthrough.headers.set('x-operator-email', apiTenant.email);
      // CSF-002 EDIT A: mint CSRF on same-origin API passthrough. Token minted
      // only on page responses, so sitting longer than CSRF_COOKIE_TTL_SECONDS
      // (3600s) keeps sending stale token 401s on next answer.
      // setCsrfCookieIfMissing no-ops when presented token verifies, so this
      // costs one HMAC verify per call.
      await setCsrfCookieIfMissing(passthrough, request);
      return passthrough;
    }

    // SELF-AUTHENTICATING PRODUCER — POST /api/launch-runs/ingest.
    //
    // The handler authenticates itself with a per-client Bearer token
    // (skill71_ingest_tokens, hash only; verifySkill71IngestToken) and binds the
    // token's client_slug + host_shape + this installation before it writes a
    // row. That credential is a CLIENT credential, never MC_API_TOKEN, so
    // comparing it against the master token below rejected every legitimate
    // producer with 401 token-mismatch. Measured 2026-10-22 at head, after the
    // launch read gate was corrected: the only credential that reached the
    // handler was the operator's master token, which the handler then refused —
    // i.e. no client could ever ingest.
    //
    // This is a path decision, not a grant: it mirrors the /api/auth/
    // interview-session and /api/social-theme/* exemptions above, and the
    // handler remains the ONLY gate. No-token and wrong-token callers still get
    // 401 from it (proved in tests/unit/launch-transport.test.ts and the
    // regression added with this change). Demo mode still refuses the write
    // above, and the route exports POST only, so no read rides this path.
    // Fail CLOSED on a missing credential (missing-header, same reason a
    // bearer-listed route emits) and hand any PRESENTED bearer to the handler,
    // which is the only component that can verify a per-client token. The
    // master-token comparison below is deliberately skipped for this path: a
    // client credential is never MC_API_TOKEN, so comparing it 401'd every
    // legitimate producer. Nothing is granted here that the handler does not
    // itself re-decide against the hash-only token store.
    if (pathname === LAUNCH_INGEST_ROUTE) {
      const ingestAuth = request.headers.get('authorization');
      if (!ingestAuth || !ingestAuth.startsWith('Bearer ')) {
        return await unauthorized(request, 'Unauthorized', 'missing-header');
      }
      return authenticatedNext();
    }

    // Gate B — MC_API_TOKEN must exist to authenticate EXTERNAL /api/* callers.
    // Legacy behavior silently passed everything through when the token was
    // unset; that is the open-default vulnerability (G15-AUTH-HARDEN). Fail
    // closed (503) unless the operator explicitly opted into the open mode.
    if (!MC_API_TOKEN) {
      if (ALLOW_INSECURE_OPEN_API) {
        const passthrough = authenticatedNext();
        // Verified-only mirror (ISR-001): the raw CF email header is never
        // forwarded. apiTenant here resolved pre-bearer (same-origin/session
        // or verified Access JWT), so its email is already verified-or-absent.
        if (apiTenant?.email) passthrough.headers.set('x-operator-email', apiTenant.email);
        return passthrough;
      }
      return await unauthorized(
        request,
        'This deployment is misconfigured: MC_API_TOKEN is not set, so external API authentication is disabled. Set MC_API_TOKEN (or ALLOW_INSECURE_OPEN_API=true to override). Contact the operator.',
        'mc-api-token-unset',
        503
      );
    }

    // Special case: /api/events/stream (SSE) accepts the token as a query
    // param because EventSource cannot set custom headers. Compared in constant
    // time (DATA-11). RESIDUAL (cross-lane / operator): passing the long-lived
    // MASTER token in a URL still lands it in access logs and Referer headers.
    // The full fix is to mint a short-lived, single-purpose stream token (like
    // the interview cookie HMAC) — that spans the stream route + useSSE client
    // (Wave-2 L12), so it is deferred here; and the master token must be on a
    // mandatory rotation (§7 secret-rotation). This gate is constant-time-hardened
    // in the interim.
    if (pathname === '/api/events/stream') {
      const queryToken = request.nextUrl.searchParams.get('token');
      if (queryToken && timingSafeEqualStr(queryToken, MC_API_TOKEN)) {
        // Legacy operator streaming remains confined to an explicitly registered
        // self installation. A query token must not bypass client proxy routing.
        const authenticatedHeaders = new Headers(request.headers);
        authenticatedHeaders.set('authorization', `Bearer ${queryToken}`);
        try { apiTenant = await resolveTenantContext({headers: authenticatedHeaders}); }
        catch { return NextResponse.json({error:'unverified_tenant_registration'}, {status:403}); }
        if (apiTenant.kind !== 'self') return NextResponse.json({error:'client_stream_requires_tenant_session'}, {status:403});
        return authenticatedNext();
      }
    }

    // AUD-71: the two branches below are the CREDENTIAL FAILURES, and they are
    // reported as DISTINCT reasons. Both used to emit the bare literal
    // 'Unauthorized', so an operator staring at a rejected dept-agent write-back
    // could not tell "the caller sent no Authorization header at all" (the agent
    // was never given the token) from "the caller sent the WRONG bearer" (the box
    // has a stale/mismatched MC_API_TOKEN) — two different faults with two
    // different fixes. The discriminated reason rides the telemetry event and the
    // structured log line; the RESPONSE BODY stays the bare 'Unauthorized' on
    // purpose, so the reject reason is never disclosed to the caller.
    const authHeader = request.headers.get('authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return await unauthorized(request, 'Unauthorized', 'missing-header');
    }
    const token = authHeader.substring(7);
    if (!timingSafeEqualStr(token, MC_API_TOKEN)) {
      return await unauthorized(request, 'Unauthorized', 'token-mismatch');
    }
    if (!apiTenant) return NextResponse.json({error:'unverified_tenant_registration'}, {status:403});

    const passthrough = authenticatedNext();
    // Verified-only mirror (ISR-001) — see the passthrough block above.
    if (apiTenant.email) passthrough.headers.set('x-operator-email', apiTenant.email);
    return passthrough;
  }

  // ── Interview-mode shell lock (P0-5 / WG-9) ─────────────────────────────
  // RATIFIED re-scope of "No CC = interview not done, BY DESIGN": the dashboard
  // stays locked behind /interview until the AI Workforce interview is complete
  // (or the build has finished / closeout), so the client never lands on an
  // empty dashboard — the full CC is the closeout reveal.
  //
  // Edge can't read the DB/state, so a Node setter (the refreshInterviewGate
  // server action mounted by the root layout) maintains a short-TTL signed
  // `mc_interview_complete` cookie; here we only READ + verify it. Only GET/HEAD
  // page navigations are gated (never server-action POSTs). Completion is
  // terminal: a signature-valid "complete" token unlocks even if it has expired
  // (it never reverts; the setter just refreshes it). Every other signal —
  // valid-incomplete, expired-incomplete, absent, or forged — fails CLOSED to
  // /interview (the documented mitigation).
  if (
    (request.method === 'GET' || request.method === 'HEAD') &&
    !isInterviewGateExempt(pathname)
  ) {
    const token = request.cookies.get(INTERVIEW_COOKIE_NAME)?.value;
    let scope='unverified';
    let gateEmail: string | null = null;
    try { const tenant=await resolveTenantContext(request); scope=`${tenant.tenantId}:${tenant.installationId}:${tenant.host}`; gateEmail=tenant.email ?? null; }
    catch { return tenantRefusalResponse(request, { error: 'tenant_access_required', message: 'Please sign in with the email address you were invited with. If it still does not work, let your support contact know. Your interview answers are safe.' }); }
    const verdict = await verifyInterviewToken(token,scope);
    if (verdict.complete === true && verdict.valid && await checkInterviewGateStatus(request.headers.get('host')) !== false) {
      // A failed CHECK (timeout/busy/5xx) never revokes a valid complete cookie;
      // only a definitive "incomplete" answer does.
      // Primary cookie is valid-complete — admit immediately.
    } else {
      // MR-17: admin escape hatches BEFORE the fallback chain. A corrupted
      // build-state file or rotated signing key can trap the operator out of
      // the entire dashboard (the completion cookie never becomes "complete").
      // Two escape routes:
      //   1. Bypass cookie (U057 "Skip for now") — set by the interview page's
      //      "Skip" button via skipInterviewForNow(). Short-ttl, HMAC-signed.
      //      Already minted by gate-actions.ts; wired from the middleware here.
      //   2. `?bypass_interview=<HMAC>` query parameter — same HMAC format as
      //      the bypass cookie, usable when the operator can't even reach the
      //      interview page to click "Skip". The operator constructs the token
      //      with the same HMAC key (MC_INTERVIEW_COOKIE_SECRET / MC_API_TOKEN).
      // MR-17 fix2: each bypass token carries a nonce (see lib/interview/
      // bypass-replay.ts), and the two surfaces get DIFFERENT nonce semantics:
      //   • the `?bypass_interview=` URL escape hatch is SINGLE-USE —
      //     verifyInterviewBypassToken CONSUMES the nonce on first valid
      //     presentation, so a captured URL (browser history / proxy log /
      //     Referer — the surface Haiku flagged) cannot be replayed within the
      //     1h TTL. The signature alone no longer grants a reusable URL pass.
      //   • the bypass COOKIE is a NON-consuming TTL session grant —
      //     verifyInterviewBypassCookieToken validates the nonce WITHOUT
      //     consuming it, because the browser resends the same httpOnly cookie
      //     on every navigation of a "Skip for now" session; consuming it would
      //     bounce the operator to /interview on the second page load. The
      //     cookie never rides in a URL/log/Referer, so it is not the capture
      //     surface the finding targets; its exposure is bounded by the 1h TTL.
      // U010: fall back to the latch cookie first, then the gate-status endpoint.
      let admitted = false;
      let needCookie = false;

      // MR-17 escape hatch 1: bypass cookie (U057 — "Skip for now"). NON-consuming
      // so the session survives repeated page loads for the whole 1h TTL.
      const bypassCookie = request.cookies.get(INTERVIEW_BYPASS_COOKIE_NAME)?.value;
      if (bypassCookie && await verifyInterviewBypassCookieToken(bypassCookie)) {
        admitted = true;
      }

      // MR-17 escape hatch 2: query-parameter admin escape hatch. SINGLE-USE —
      // consumes its nonce so a captured URL cannot be replayed.
      if (!admitted) {
        const bypassParam = request.nextUrl.searchParams.get('bypass_interview');
        if (bypassParam && await verifyInterviewBypassToken(bypassParam)) {
          admitted = true;
        }
      }
      const latchToken = request.cookies.get(LATCH_COOKIE_NAME)?.value;
      if (latchToken) {
        const latchVerdict = await verifyInterviewToken(latchToken,scope);
        if (latchVerdict.complete === true && latchVerdict.valid && await checkInterviewGateStatus(request.headers.get('host')) !== false) {
          admitted = true;
        }
      }
      if (!admitted) {
        const fallbackComplete = await checkInterviewCompleteViaFallback(
          request.headers.get('host')
        );
        if (fallbackComplete) {
          admitted = true;
          needCookie = true; // mint cookie so next requests skip the fallback
        }
      }
      if (!admitted) {
        const redirect = NextResponse.redirect(new URL('/interview', request.url), 302);
        // Verified-only mirror (ISR-001) — never the raw CF email header.
        if (gateEmail) redirect.headers.set('x-operator-email', gateEmail);
        return redirect;
      }
      if (needCookie) {
        // U010: fallback admitted the request — mint a signed complete cookie on
        // the response so subsequent requests skip the HTTP fallback round-trip.
        // signInterviewToken is Edge-safe (WebCrypto only, no Node imports).
        const { value, maxAge } = await signInterviewToken(true,scope);
        const response = NextResponse.next();
        response.cookies.set(INTERVIEW_COOKIE_NAME, value, {
          httpOnly: true,
          sameSite: 'lax',
          path: '/',
          maxAge,
          secure: process.env.NODE_ENV === 'production',
        });
        // MR-23: set signed CSRF cookie on page responses so mutating API calls
        // from the browser carry the token.
        await setCsrfCookieIfMissing(response, request);
        // Verified-only mirror (ISR-001) — never the raw CF email header.
        if (gateEmail) response.headers.set('x-operator-email', gateEmail);
        return response;
      }
    }
  }

  // Non-API path. CF Access already enforced above (or not required).
  const response = NextResponse.next();
  // MR-23: set signed CSRF cookie on page responses so mutating API calls
  // from the browser carry the token.
  await setCsrfCookieIfMissing(response, request);
  // Verified-only identity mirror (ISR-001): the shell-lock block resolved the
  // tenant above only for gated paths; page paths resolve here so the mirror
  // still carries ONLY a verified subject/email, never the raw header.
  try {
    const pageTenant = await resolveTenantContext(request);
    if (pageTenant.email) response.headers.set('x-operator-email', pageTenant.email);
  } catch {
    // Unverified page visitor — no identity mirror (fail-closed downstream).
  }
  return response;
}

/**
 * MR-23: Set a signed CSRF cookie on page (non-API) responses.
 *
 * The cookie is set on EVERY non-API page response so the browser always has a
 * fresh token. When the browser subsequently makes a mutating /api/* request,
 * the cookie travels automatically (same-origin) and the same-origin passthrough
 * block verifies it. The HMAC signature stops a THIRD PARTY from minting a token
 * (unsigned double-submit forgery) and SameSite=Strict stops a foreign site from
 * sending one (cross-site CSRF).
 *
 * SECURITY SCOPE (read before trusting this): the token is minted on
 * UNAUTHENTICATED page loads, so a caller who can reach the origin directly can
 * harvest a valid token and replay it with a forged Origin/Referer. The signature
 * does NOT defend against that harvest-and-replay — it only proves the server
 * minted the token, not that the presenter is the operator. The direct-to-origin
 * residual named by MR-23 is closed only by REQUIRE_CF_ACCESS=true (Layer 1).
 *
 * The cookie is ONLY set when a valid CSRF token is NOT already present in the
 * request — this avoids re-signing on every request and keeps the HMAC overhead
 * per fresh-visit rather than per-navigation.
 */
async function setCsrfCookieIfMissing(
  response: NextResponse,
  request: NextRequest,
): Promise<void> {
  const existing = request.cookies.get(CSRF_COOKIE_NAME)?.value;
  // Verify the existing cookie first — if valid, no need to re-sign.
  if (existing) {
    const valid = await verifyCsrfToken(existing);
    if (valid) return;
  }
  try {
    const { value, maxAge } = await signCsrfToken();
    response.cookies.set(CSRF_COOKIE_NAME, value, {
      ...CSRF_COOKIE_ATTRIBUTES,
      maxAge,
    });
  } catch {
    // Dev-secret-in-production hard-lock — fail silently so the page still
    // renders. Mutating API calls will be rejected by the CSRF check, which
    // is the correct fail-safe (DATA-13 pattern).
  }
}

/**
 * RUNTIME: Node.js — load-bearing, do NOT remove (see below).
 *
 * Next 16 (v7.1.0 migrated 14.2.21 -> 16.3.4) does NOT hand arbitrary
 * non-`NEXT_PUBLIC_` env vars to the EDGE runtime. Only variables Next inlines
 * at build time reach an edge bundle; everything else is `undefined` there.
 * Under Next 14 this middleware got them, so the regression is invisible in
 * source review and only appears the first time a box REBUILDS.
 *
 * That silently broke the interview gate on every rebuilt box:
 *   cookieSecret() / internalSecret() resolve
 *     MC_INTERVIEW_COOKIE_SECRET -> MC_API_TOKEN -> WEBHOOK_SECRET -> dev fallback.
 *   All three are undefined on edge  ->  the PUBLIC dev fallback wins
 *     ->  devSecretInProduction() === true  ->  DATA-13 hard-lock
 *     ->  verifyInterviewToken() fails EVERY token (no cookie can ever unlock)
 *     ->  mintInternalGateToken() throws, so checkInterviewCompleteViaFallback()
 *         catches and returns false
 *     ->  every GET/HEAD page 302s to /interview, permanently, for a client
 *         whose interview was long since complete.
 *
 * Node middleware runtime is stable since Next 15.5.0 and is the DEFAULT for
 * Proxy in 16.x; declaring it here gives this file a normal `process.env` at
 * request time. Every module it imports is already Edge-safe (WebCrypto +
 * Web-standard globals only), and Edge-safe is a strict subset of Node, so
 * nothing else has to change.
 *
 * Deliberately NOT fixed via next.config `env:` — that inlines the signing
 * secrets as literals into build artifacts on disk. Reading them at runtime
 * keeps secrets out of the bundle.
 */
export const runtime = 'nodejs';

/**
 * Matcher: every route except Next.js internals, static assets, and
 * favicon. `/api/health` is bypassed inside the middleware body so it stays
 * matched (we want this code to run, just to early-return for it).
 */
export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|public/).*)',
  ],
};
