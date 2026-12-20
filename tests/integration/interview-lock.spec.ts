/**
 * Interview-mode shell-lock E2E (WG-6 / WG-10c — command-center half).
 *
 * Proves the P0-5 / WG-9 lock end-to-end against the REAL Edge middleware
 * (src/middleware.ts) and the sanctioned Node cookie-setter (refreshInterviewGate
 * → signInterviewToken), driven through a live Next server this suite stands up
 * (see playwright.interview-lock.config.ts):
 *
 *   1. LOCK HOLDS  — while the interview is INCOMPLETE, any non-exempt page GET is
 *      302-redirected to /interview. No valid completion cookie can exist, so the
 *      middleware fails CLOSED.
 *   2. EXEMPT OPEN — /interview, /onboarding/*, and /api/* stay reachable (never
 *      redirected to /interview) even while locked.
 *   3. UNLOCK      — after interview completion is signalled the SANCTIONED way
 *      (interviewComplete in the fixture build-state → the client shim's
 *      refreshInterviewGate mints the signed `mc_interview_complete` cookie), the
 *      dashboard unlocks: /operator resolves 200 and renders.
 *
 * STANDARD-FIRST ADDITION (AI Workforce standard-first redesign, PHASE 6b):
 *   4. STANDARD_READY ≠ UNLOCK — the NEW third state "standard prebuild done +
 *      interview INCOMPLETE" (build-state standardPrebuild.status="done",
 *      interviewComplete absent) must leave the shell-lock EXACTLY as locked as
 *      the bare-incomplete state: every non-exempt page still 302s to
 *      /interview; only the exemptions stay open — /interview, /onboarding/*,
 *      and the new READ-ONLY /preview company view (Option L1: the lock gains a
 *      read-only preview exemption, it is NEVER loosened). gate-status reports
 *      standardReady=true alongside interviewComplete=false, and /preview
 *      renders the fixture's chosen-departments artifact with zero mutation
 *      affordances.
 *
 * DETERMINISM + SAFETY: state is seeded into a throwaway fixture workspace under
 * test-results/ (interview-lock.fixture.ts), pointed at by the server's
 * OPENCLAW_WORKSPACE_ROOT — never the operator's canonical files, never
 * ~/.openclaw. The signed cookie is only ever MINTED by the app's own setter and
 * VERIFIED by the app's own middleware; this spec only observes it (read-only) —
 * it never forges a token, so no gate is weakened.
 */

import { test, expect, request, type APIRequestContext } from 'playwright/test';
import fs from 'fs';
import path from 'path';
import {
  BASE_URL,
  PRODUCTION_MODE,
  BUILD_STATE_PATH,
  WORKSPACE_DIR,
  INTERVIEW_COOKIE_NAME,
  LATCH_COOKIE_NAME,
  STANDARD_READY_DEPTS,
  writeBuildState,
  writeStandardPrebuildState,
  writeDepartmentsJson,
  forgeCompleteCookie,
  forgeExpiredCompleteCookie,
  forgeForgedCookie,
  signFixtureTenantGrant,
} from './interview-lock.fixture';

/** Non-exempt page routes that MUST be locked to /interview while incomplete. */
const GATED_PAGES = ['/', '/operator', '/tasks/all'];

/** A 3xx whose Location targets /interview (the lock redirect). */
function isRedirectToInterview(status: number, location: string | undefined): boolean {
  return (
    status >= 300 &&
    status < 400 &&
    !!location &&
    /\/interview(?:$|[/?#])/.test(location)
  );
}

/**
 * READ-ONLY decode of the signed gate cookie's `complete` bit. We never sign or
 * forge — the server's sanctioned setter mints the token; here we only confirm
 * the app flipped it to "complete". Mirrors the base64url payload layout in
 * src/lib/interview/gate-cookie.ts (payloadB64.signature).
 */
function cookieSaysComplete(value: string | undefined): boolean {
  if (!value) return false;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return false;
  try {
    const b64 = value.slice(0, dot).replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const json = Buffer.from(b64 + pad, 'base64').toString('utf-8');
    return (JSON.parse(json) as { complete?: unknown }).complete === true;
  } catch {
    return false;
  }
}

// Fail LOUDLY (not skip) if the server the config stood up is unreachable — this
// suite is meant to actually execute the lock in CI, never silently no-op.
test.beforeAll(async () => {
  const probe = await request.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: PRODUCTION_MODE });
  try {
    const res = await probe.get('/api/health', { timeout: 10_000 });
    expect(res.ok(), `dev server not reachable at ${BASE_URL}/api/health`).toBeTruthy();
  } finally {
    await probe.dispose();
  }
});

test.describe.configure({ mode: 'serial' });

async function authenticatedContext(context:import('playwright/test').BrowserContext) {
  await context.addCookies([{name:'mc_tenant_session',value:signFixtureTenantGrant(),url:BASE_URL,httpOnly:true,sameSite:'Strict'}]);
}
async function clearGateCookies(context:import('playwright/test').BrowserContext) {
  await context.clearCookies();
  await authenticatedContext(context);
}
test.beforeEach(async({context})=>authenticatedContext(context));

test('registered invitation authenticates browser interview access and re-opens on a fresh browser',async({context,page})=>{
  writeBuildState(false);
  await context.clearCookies();
  const denied=await page.request.get('/api/interview/answers');
  expect([401,403]).toContain(denied.status());
  const ticket=signFixtureTenantGrant('enrollment');
  const enrolled=await page.request.post('/api/auth/interview-session',{data:{ticket}});
  expect(enrolled.status()).toBe(200);
  expect((await context.cookies()).some(c=>c.name==='mc_tenant_session'&&c.httpOnly)).toBeTruthy();
  expect((await page.request.post('/api/auth/interview-session',{data:{ticket}})).status()).toBe(200);
  // A second device with no cookie is the case a burned nonce used to lock
  // out. While the interview is unfinished the same link signs the owner in.
  const freshBrowser = await request.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: PRODUCTION_MODE });
  try {
    expect((await freshBrowser.post('/api/auth/interview-session', { data: { ticket } })).status()).toBe(200);
    // Completion starts a fixed 24-hour grace, including on a fresh device.
    writeBuildState(true);
    const afterCompletion = await request.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: PRODUCTION_MODE });
    try {
      expect((await afterCompletion.post('/api/auth/interview-session', { data: { ticket } })).status()).toBe(200);
      const completed = JSON.parse(fs.readFileSync(BUILD_STATE_PATH, 'utf8'));
      completed.interviewCompletedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      fs.writeFileSync(BUILD_STATE_PATH, JSON.stringify(completed));
      // A live cookie cannot renew access through the expired invitation.
      const refused = await afterCompletion.post('/api/auth/interview-session', { data: { ticket } });
      expect(refused.status()).toBe(403);
      expect((await refused.json()).error).toBe('interview_already_complete');
      const afterDeadline = await request.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: PRODUCTION_MODE });
      try {
        const expired = await afterDeadline.post('/api/auth/interview-session', { data: { ticket } });
        expect(expired.status()).toBe(403);
        expect((await expired.json()).error).toBe('interview_already_complete');
      } finally { await afterDeadline.dispose(); }
    } finally { await afterCompletion.dispose(); }
    writeBuildState(false);
  } finally { await freshBrowser.dispose(); }
  expect((await page.request.get('/api/interview/gate-status')).status()).toBe(200);
});

test('minted operator invitation opens its fragment and loads own authenticated state', async ({ context, page }) => {
  page.on('pageerror', error => console.error('[interview browser error]', error.stack || error.message));
  page.on('requestfailed', failed => console.error('[interview browser request failed]', new URL(failed.url()).pathname, failed.failure()?.errorText));
  writeDepartmentsJson();
  writeStandardPrebuildState(false);
  const state = JSON.parse(fs.readFileSync(BUILD_STATE_PATH, 'utf8'));
  Object.assign(state, { tenantId: 'interview-lock-tenant', installationId: 'interview-lock-install' });
  fs.writeFileSync(BUILD_STATE_PATH, JSON.stringify(state));
  await context.clearCookies();
  expect([401, 403]).toContain((await page.request.get('/api/interview/state')).status());
  const launchReady = await page.request.get('/api/auth/interview-ready', { headers: { authorization: 'Bearer interview-lock-machine-token' } });
  expect(launchReady.status(), await launchReady.text()).toBe(200);
  const minted = await page.request.post('/api/auth/interview-invitation', {
    headers: { authorization: 'Bearer interview-lock-machine-token' },
    data: { recipientHash: 'a'.repeat(64) },
  });
  expect(minted.status(), await minted.text()).toBe(200);
  const invitation = await minted.json();
  expect(invitation).toMatchObject({ protocol: 'interview-invitation.v1', companyId: 'default', tenantId: 'interview-lock-tenant', installationId: 'interview-lock-install', validUntil: 'interview-complete', redeemable: 'until-interview-complete', oneUse: true });
  // Cold Next compilation and hydration share this test's bounded 60-second budget.
  let redemptions = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/auth/interview-session')) redemptions += 1;
  });
  const loaded = page.waitForResponse(response => response.url().endsWith('/api/interview/state') && response.status() === 200, { timeout: 60000 });
  await page.goto(invitation.url);
  const ownState = await (await loaded).json();
  expect(ownState.session).toBeTruthy();
  expect(ownState.structured).toBeTruthy();
  await expect(page).toHaveURL(`${BASE_URL}/interview`);
  expect((await context.cookies()).some(cookie => cookie.name === 'mc_tenant_session' && cookie.httpOnly)).toBeTruthy();
  // The incomplete-interview banner is expected; enrollment/state errors are not.
  await expect(page.getByRole('alert').filter({ hasText: /invitation.*(?:expired|already used)|sign[ -]in|progress.*unavailable/i })).toHaveCount(0);
  // BU-14 (06-QUESTION-SET-FINAL.md Part 1): one welcome heading, one "Start"
  // button, no consent radios. The heading is the gate-driven welcome copy.
  await expect(page.getByRole('heading', { name: "Let's set up your company" })).toBeVisible();
  const start = page.getByRole('button', { name: 'Start', exact: true });
  await expect(start).toBeEnabled();
  await expect(page.getByRole('radio')).toHaveCount(0);
  // A fresh browser gets the real first-run walkthrough. Dismiss it as a user
  // would; do not force clicks through its modal.
  const closeWalkthrough = page.getByRole('button', { name: 'Close walkthrough', exact: true });
  await expect(closeWalkthrough).toBeVisible();
  await closeWalkthrough.click();
  await expect(closeWalkthrough).toBeHidden();
  expect(redemptions).toBe(1);
  const resumed = page.waitForResponse(response => response.url().endsWith('/api/interview/state') && response.status() === 200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const resumedState = await (await resumed).json();
  expect(resumedState.session.interviewSessionId).toBe(ownState.session.interviewSessionId);
  await expect(page).toHaveURL(`${BASE_URL}/interview`);
  await expect(page.getByRole('heading', { name: "Let's set up your company" })).toBeVisible();
  expect(redemptions).toBe(1); // Reload must not re-POST the ticket, whether or not a second open would be accepted.
  const invitationUrl = new URL(invitation.url);
  // Sender emits canonical ?enroll=; legacy issuers emit #enroll= — accept either.
  const ticket = invitationUrl.searchParams.get('enroll') ?? invitationUrl.hash.slice('#enroll='.length);
  expect((await page.request.post('/api/auth/interview-session', { data: { ticket } })).status()).toBe(200);
  await page.goto(invitation.url);
  await expect(page).toHaveURL(`${BASE_URL}/interview`);
  await expect(page.getByRole('heading', { name: "Let's set up your company" })).toBeVisible();
  expect(redemptions).toBe(1); // APIRequestContext calls are outside page events; reopening the URL must not redeem again from the browser.
  expect(JSON.parse(fs.readFileSync(BUILD_STATE_PATH, 'utf8')).interviewComplete).toBe(false);
  writeBuildState(false);
});

test('temporary state outage retains the unused invitation for an in-page retry', async ({ context, page }) => {
  writeDepartmentsJson();
  writeStandardPrebuildState(false);
  const state = JSON.parse(fs.readFileSync(BUILD_STATE_PATH, 'utf8'));
  Object.assign(state, { tenantId: 'interview-lock-tenant', installationId: 'interview-lock-install' });
  fs.writeFileSync(BUILD_STATE_PATH, JSON.stringify(state));
  await context.clearCookies();
  const minted = await page.request.post('/api/auth/interview-invitation', {
    headers: { authorization: 'Bearer interview-lock-machine-token' },
    data: { recipientHash: 'b'.repeat(64) },
  });
  expect(minted.status(), await minted.text()).toBe(200);
  const invitation = await minted.json();
  let outage = true;
  let redemptions = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/auth/interview-session')) redemptions += 1;
  });
  await page.route('**/api/interview/state', route => outage
    ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture_temporary_outage"}' })
    : route.continue());
  try {
    await page.goto(invitation.url);
    await expect(page.getByRole('alert').filter({ hasText: 'temporarily unavailable' })).toBeVisible();
    // ?enroll= is stripped only after a successful exchange, so the unused
    // invitation is still in the address bar while the outage lasts.
    await expect(page).toHaveURL(invitation.url);
    expect(redemptions).toBe(0);
    const closeWalkthrough = page.getByRole('button', { name: 'Close walkthrough', exact: true });
    await expect(closeWalkthrough).toBeVisible();
    await closeWalkthrough.click();
    outage = false;
    await page.getByRole('button', { name: 'Check sign-in and retry', exact: true }).click();
    await expect(page.getByRole('heading', { name: "Let's set up your company", exact: true })).toBeVisible();
    await expect(page).toHaveURL(`${BASE_URL}/interview`);
    expect(redemptions).toBe(1);
    expect((await context.cookies()).some(cookie => cookie.name === 'mc_tenant_session' && cookie.httpOnly)).toBe(true);
    expect((await page.request.get('/api/interview/state')).status()).toBe(200);
  } finally {
    await page.unroute('**/api/interview/state');
    writeBuildState(false);
  }
});

test('browser restores an unsent draft and resumes after a real submitted answer', async ({ page }) => {
  const draftCompany = `Fixture Resume Company ${Date.now()}`;
  writeDepartmentsJson();
  writeStandardPrebuildState(false);
  // gate-state.json too: the answer below marks company_name answered there, and
  // leaving it behind boots the next spec's fresh /interview into "Welcome back".
  const transcriptFiles = ['workforce-interview-answers.md', 'workforce-interview-answers.md.enc', 'interview-handoff.md', 'gate-state.json']
    .map(name => path.join(WORKSPACE_DIR, 'company-discovery', name));
  const originals = transcriptFiles.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  for (const file of transcriptFiles) fs.rmSync(file, { force: true });
  try {
    await page.goto('/interview');
    const closeWalkthrough = page.getByRole('button', { name: 'Close walkthrough', exact: true });
    await expect(closeWalkthrough).toBeVisible();
    await closeWalkthrough.click();
    const begin = async () => {
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await expect(page.getByRole('textbox', { name: 'What name should we put on everything we build for you?', exact: true })).toBeVisible();
    };
    await begin();
    await page.getByRole('textbox').fill(draftCompany);
    expect((await (await page.request.get('/api/interview/state')).json()).structured.answeredIds).not.toContain('company_name');
    await page.reload();
    await begin();
    await expect(page.getByRole('textbox')).toHaveValue(draftCompany);
    const saved = page.waitForResponse(response => response.url().endsWith('/api/interview/answer') && response.request().method() === 'POST');
    await page.getByRole('button', { name: /^(Continue|Confirm & continue)$/ }).click();
    const receipt = await saved;
    expect(receipt.status(), await receipt.text()).toBe(200);
    expect((await receipt.json()).appended).toBe(true);
    await expect(page.getByRole('heading', { name: 'What kind of business is it?', exact: true })).toBeVisible();
    await page.getByRole('textbox').fill('Fixture unsent industry');
    await page.reload();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'What kind of business is it?', exact: true })).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveValue('Fixture unsent industry');
    const progress = await (await page.request.get('/api/interview/state')).json();
    expect(progress.structured.answeredIds).toContain('company_name');
    expect(progress.structured.answeredIds).not.toContain('industry');
    expect(progress.interviewComplete).toBe(false);
    expect(progress.companyId).toBe('default');
    expect(progress.installationId).toBe('interview-lock-install');
  } finally {
    transcriptFiles.forEach((file, index) => {
      if (originals[index]) fs.writeFileSync(file, originals[index]!);
      else fs.rmSync(file, { force: true });
    });
    writeBuildState(false);
  }
});

test.describe('Interview-mode shell lock (WG-9)', () => {
  // Keep the fixture in the LOCKED state for the lock/exempt tests. The unlock
  // test flips it and restores it in an afterEach below.
  test.beforeAll(() => writeBuildState(false));

  test('LOCK: every non-exempt page is 302-redirected to /interview while incomplete', async ({
    page,
  }) => {
    for (const path of GATED_PAGES) {
      const resp = await page.request.get(path, { maxRedirects: 0 });
      const status = resp.status();
      const location = resp.headers()['location'];
      expect(
        isRedirectToInterview(status, location),
        `expected ${path} to redirect to /interview (got ${status} → ${location ?? 'no Location'})`,
      ).toBeTruthy();
    }
  });

  test('LOCK holds even after a page load warms the (incomplete) cookie', async ({
    page,
    context,
  }) => {
    // Visiting the exempt /interview fires the client shim (refreshInterviewGate),
    // which — with the fixture still incomplete — mints an INCOMPLETE cookie.
    await page.goto('/interview', { waitUntil: 'domcontentloaded' });

    // The cookie may now exist, but it must NOT read as complete...
    const cookie = (await context.cookies()).find((c) => c.name === INTERVIEW_COOKIE_NAME);
    expect(cookieSaysComplete(cookie?.value)).toBeFalsy();

    // ...and the dashboard is still locked.
    const resp = await page.request.get('/operator', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(resp.status(), resp.headers()['location']),
      'dashboard must stay locked while the interview is incomplete',
    ).toBeTruthy();
  });

  test('EXEMPT: /interview, /onboarding/*, and /api/* stay reachable while locked', async ({
    page,
  }) => {
    // /interview — the lock target itself renders (no redirect loop).
    const interview = await page.request.get('/interview', { maxRedirects: 0 });
    expect(interview.status(), '/interview must render').toBe(200);

    // /onboarding/* — exempt; must NOT be redirected to /interview by the lock.
    const onboarding = await page.request.get('/onboarding/building', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(onboarding.status(), onboarding.headers()['location']),
      '/onboarding/* must be exempt from the interview lock',
    ).toBeFalsy();
    expect(onboarding.status(), '/onboarding/building must not server-error').toBeLessThan(500);

    // /preview — the standard-first READ-ONLY company view (Option L1). While the
    // interview lock holds it must never 302 to /interview (the day-one link
    // surface) and must never 500 — when no company build exists yet it renders
    // its "not ready" placeholder.
    const preview = await page.request.get('/preview', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(preview.status(), preview.headers()['location']),
      '/preview must be exempt from the interview lock (standard-first day-one surface)',
    ).toBeFalsy();
    expect(preview.status(), '/preview must not server-error').toBeLessThan(500);

    // /api/* — never interview-locked. /api/health is the documented bypass.
    const health = await page.request.get('/api/health', { maxRedirects: 0 });
    expect(health.status(), '/api/health must be reachable').toBe(200);

    // A non-bypass API route is likewise never redirected to /interview (its own
    // auth may 401/503 without a token, but the interview lock must not touch it).
    const api = await page.request.get('/api/models', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(api.status(), api.headers()['location']),
      '/api/* must be exempt from the interview lock',
    ).toBeFalsy();
  });

  test('UNLOCK: signalling completion (sanctioned path) unlocks the dashboard', async ({
    page,
    context,
  }) => {
    // 1) Signal completion the sanctioned way: set interviewComplete in the
    //    fixture build-state. refreshInterviewGate derives completion from this
    //    exact field (never a hand-forged cookie).
    writeBuildState(true);

    // 2) Load the exempt page once to mount InterviewGateSync, then observe its
    //    asynchronous signed cookie. Completion can redirect into a polling
    //    dashboard, so network-idle/repeated navigation is not a readiness signal.
    await page.goto('/interview', { waitUntil: 'domcontentloaded' });
    await expect
      .poll(
        async () => {
          const cookie = (await context.cookies()).find(
            (c) => c.name === INTERVIEW_COOKIE_NAME,
          );
          return cookieSaysComplete(cookie?.value);
        },
        {
          timeout: 30_000,
          intervals: [500, 1_000, 2_000, 3_000],
          message: 'app never minted a complete gate cookie after completion was signalled',
        },
      )
      .toBeTruthy();

    // 3) Edge check: /operator now resolves without a redirect to /interview.
    const resp = await page.request.get('/operator', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(resp.status(), resp.headers()['location']),
      `dashboard should be unlocked (got ${resp.status()} → ${resp.headers()['location'] ?? 'no Location'})`,
    ).toBeFalsy();
    expect(resp.status(), '/operator should resolve 200 once unlocked').toBe(200);

    // 4) Browser check: the operator console actually renders (no client redirect).
    await page.goto('/operator', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    expect(new URL(page.url()).pathname, 'must land on /operator, not /interview').toBe(
      '/operator',
    );
    const bodyText = await page.locator('body').innerText();
    expect(bodyText, 'Operator Console must render once unlocked').toMatch(/Operator Console/i);
  });

  // Restore the locked default so a rerun (or a shared server via
  // reuseExistingServer) starts from the same incomplete baseline.
  test.afterEach(() => writeBuildState(false));
});

test.describe('Interview-mode shell lock — U010 fallback + latch', () => {
  test.beforeAll(() => writeBuildState(false));

  test('U010-A: absent cookie + complete build-state → admitted (fallback path)', async ({
    page,
    context,
  }) => {
    // Prime the build-state as complete but clear ALL gate cookies so the
    // middleware must fall back to /api/interview/gate-status.
    writeBuildState(true);
    await clearGateCookies(context);

    // Navigating to a gated page should resolve 200 (not 302 → /interview)
    // because the middleware's fallback fetch sees build-state says complete.
    const resp = await page.request.get('/operator', { maxRedirects: 0 });
    expect(resp.status(), 'fallback path must admit when build-state is complete').toBe(200);
  });

  test('U010-B: latch-only cookie requires current canonical completion', async ({ page, context }) => {
    // A valid latch alone cannot override current incomplete canonical state.
    // Once canonical completion is verified, this authenticated session admits.
    writeBuildState(false);
    await clearGateCookies(context);
    await context.addCookies([
      {
        name: LATCH_COOKIE_NAME,
        value: forgeCompleteCookie(),
        domain: '127.0.0.1',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    const resp = await page.request.get('/operator', { maxRedirects: 0 });
    expect(isRedirectToInterview(resp.status(),resp.headers()['location']), 'stale latch cannot override incomplete canonical state').toBeTruthy();
    writeBuildState(true);
    expect((await page.request.get('/operator',{maxRedirects:0})).status()).toBe(200);
  });

  test('U010-C: forged cookie → 302', async ({ page, context }) => {
    // A cookie claiming complete=true but signed with the wrong HMAC must be
    // rejected — the middleware fails CLOSED to /interview.
    writeBuildState(false);
    await clearGateCookies(context);
    await context.addCookies([
      {
        name: INTERVIEW_COOKIE_NAME,
        value: forgeForgedCookie(),
        domain: '127.0.0.1',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    const resp = await page.request.get('/operator', { maxRedirects: 0 });
    const location = resp.headers()['location'];
    expect(
      isRedirectToInterview(resp.status(), location),
      `forged cookie must 302 to /interview (got ${resp.status()} → ${location ?? 'no Location'})`,
    ).toBeTruthy();
  });

  test('U010-D: expired completion does not override incomplete canonical state', async ({ page, context }) => {
    // Historical signed completion is insufficient: an expired grant must not
    // override the fixture's current incomplete canonical state.
    writeBuildState(false);
    await clearGateCookies(context);
    await context.addCookies([
      {
        name: INTERVIEW_COOKIE_NAME,
        value: forgeExpiredCompleteCookie(),
        domain: '127.0.0.1',
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);

    const resp = await page.request.get('/operator', { maxRedirects: 0 });
    expect(isRedirectToInterview(resp.status(),resp.headers()['location']), 'expired completion alone must not unlock').toBeTruthy();
  });

  test('U010-E: gate-status returns the two booleans', async ({ page }) => {
    // The /api/interview/gate-status endpoint (internal fallback target) must
    // return the two canonical completion signals as JSON booleans.
    // When locked (incomplete): both should be false.
    writeBuildState(false);
    let resp = await page.request.get('/api/interview/gate-status', { maxRedirects: 0 });
    expect(resp.status(), 'gate-status must return 200').toBe(200);
    let body = await resp.json();
    expect(body, 'gate-status must return object').toEqual(
      expect.objectContaining({
        interviewComplete: false,
        buildCompleted: false,
      }),
    );

    // When complete: interviewComplete must be true.
    writeBuildState(true);
    resp = await page.request.get('/api/interview/gate-status', { maxRedirects: 0 });
    expect(resp.status()).toBe(200);
    body = await resp.json();
    expect(body).toEqual(
      expect.objectContaining({
        interviewComplete: true,
        buildCompleted: false,
      }),
    );
  });

  test.beforeEach(() => writeBuildState(false));
  test.afterEach(() => writeBuildState(false));
});

test.describe('Interview-mode shell lock — standard-first (standardReady + incomplete = still LOCKED)', () => {
  // The standard-first third state: the prebuild driver finished (chosen
  // artifact written, board seeded) but the owner has NOT completed the
  // interview. The ratified shell-lock doctrine says the dashboard stays the
  // closeout reveal — a standardPrebuild block must NEVER unlock the shell.
  test.beforeAll(() => writeDepartmentsJson());
  test.beforeEach(() => {
    writeDepartmentsJson();
    writeStandardPrebuildState(false);
  });
  test.afterEach(() => writeBuildState(false)); // restore the locked baseline

  test('SF-1: standardReady=true + interviewComplete=false → every non-exempt page still 302s to /interview', async ({
    page,
    context,
  }) => {
    // No completion cookie can exist in this state; clear any leftover so the
    // middleware runs its full fail-closed chain.
    await clearGateCookies(context);

    for (const path of GATED_PAGES) {
      const resp = await page.request.get(path, { maxRedirects: 0 });
      const status = resp.status();
      const location = resp.headers()['location'];
      expect(
        isRedirectToInterview(status, location),
        `standard-prebuilt box: ${path} must still redirect to /interview (got ${status} → ${location ?? 'no Location'})`,
      ).toBeTruthy();
    }
  });

  test('SF-2: standardReady=true → only /interview, /onboarding/*, and /preview stay reachable', async ({
    page,
    context,
  }) => {
    await clearGateCookies(context);

    // /interview renders.
    const interview = await page.request.get('/interview', { maxRedirects: 0 });
    expect(interview.status(), '/interview must render on a standard-prebuilt box').toBe(200);

    // /onboarding/* stays exempt.
    const onboarding = await page.request.get('/onboarding/building', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(onboarding.status(), onboarding.headers()['location']),
      '/onboarding/* must stay exempt on a standard-prebuilt box',
    ).toBeFalsy();
    expect(onboarding.status()).toBeLessThan(500);

    // /preview — the new read-only company view — resolves and renders the
    // fixture's chosen-departments artifact.
    const preview = await page.request.get('/preview', { maxRedirects: 0 });
    expect(
      isRedirectToInterview(preview.status(), preview.headers()['location']),
      '/preview must be exempt while a standard-prebuilt box is locked',
    ).toBeFalsy();
    expect(preview.status(), '/preview must resolve 200 once the standard set is ready').toBe(200);
    const html = await preview.text();
    for (const dept of STANDARD_READY_DEPTS) {
      expect(
        html,
        `/preview must list the fixture department ${dept.id}`,
      ).toContain(dept.id);
    }
  });

  test('SF-3: gate-status reports standardReady=true alongside interviewComplete=false', async ({
    page,
  }) => {
    const resp = await page.request.get('/api/interview/gate-status', { maxRedirects: 0 });
    expect(resp.status(), 'gate-status must return 200').toBe(200);
    const body = await resp.json();
    expect(body, 'standard-prebuilt + incomplete gate-status').toEqual(
      expect.objectContaining({
        interviewComplete: false,
        buildCompleted: false,
        standardReady: true,
      }),
    );

    // The legacy bare-incomplete state still reports standardReady=false — a box
    // that never prebuilt is NOT standard-ready.
    writeBuildState(false);
    const legacy = await page.request.get('/api/interview/gate-status', { maxRedirects: 0 });
    expect(legacy.status()).toBe(200);
    expect(await legacy.json()).toEqual(
      expect.objectContaining({
        interviewComplete: false,
        buildCompleted: false,
        standardReady: false,
      }),
    );

    // Completion flips interviewComplete WITHOUT flipping standardReady off.
    writeStandardPrebuildState(true);
    const done = await page.request.get('/api/interview/gate-status', { maxRedirects: 0 });
    expect(done.status()).toBe(200);
    expect(await done.json()).toEqual(
      expect.objectContaining({
        interviewComplete: true,
        standardReady: true,
      }),
    );
  });

  test('SF-4: /preview stays reachable AFTER interview completion (the exempt surface survives unlock)', async ({
    page,
    context,
  }) => {
    await clearGateCookies(context);
    writeStandardPrebuildState(true);

    const resp = await page.request.get('/preview', { maxRedirects: 0 });
    expect(resp.status(), '/preview must resolve 200 after completion').toBe(200);
    expect(
      isRedirectToInterview(resp.status(), resp.headers()['location']),
      '/preview must never be swallowed by the lock redirect',
    ).toBeFalsy();
  });

  test('SF-5: the /preview surface is READ-ONLY — zero mutation affordances in the rendered HTML', async ({
    page,
  }) => {
    await page.goto('/preview', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    expect(new URL(page.url()).pathname, 'must land on /preview, not /interview').toBe('/preview');

    // The preview PAGE itself ships NO forms, NO buttons, NO links — it is a
    // pure server-rendered read of departments.json + workspaces rows (Option
    // L1's read-only guarantee: no mutation route reachable from this surface).
    // Scoped to <main>: the app-wide root-layout chrome (walkthrough helper
    // etc.) is shared infrastructure every page renders and is NOT part of the
    // preview surface's affordances.
    expect(await page.locator('main form').count(), '/preview page must render zero forms').toBe(0);
    expect(await page.locator('main button').count(), '/preview page must render zero buttons').toBe(0);
    expect(await page.locator('main a').count(), '/preview page must render zero links').toBe(0);

    // The fixture's departments render in the browser (not just in the raw
    // server response), proving the chosen artifact drove the view.
    const bodyText = await page.locator('body').innerText();
    for (const dept of STANDARD_READY_DEPTS) {
      expect(bodyText, `/preview must render ${dept.id} in the browser`).toContain(dept.id);
    }
  });
});

// Re-export for a future depth that wants to extend the gated-route list without
// re-discovering the redirect conventions.
export { GATED_PAGES };
export type { APIRequestContext };
